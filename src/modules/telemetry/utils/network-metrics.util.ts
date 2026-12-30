import { LRUCache } from '../../device-monitoring/os-detection/lru-cache';
import { execCommand as execCommandUtil } from '../../../shared/utils/exec-command.util';
import { NETWORK_CONSTANTS } from './network-info-constants';
import type { TrafficData, PingData } from './network-info.util';

// External IP response cache
interface ExternalIpCache {
  ip: string;
  timestamp: number;
}

// HTTP request interface with promise and abort controllers
interface HttpRequest {
  promise: Promise<any>;
  controller: AbortController;
}

/**
 * Network metrics (G1d extraction from NetworkInfoUtil): ping latency,
 * per-interface traffic stats, external IP with cache and a guarded HTTP
 * GET with dedup + abort support.
 */
export class NetworkMetricsUtil {
  private static pingCache = new LRUCache<string, PingData>(20);
  private static readonly PING_CACHE_TTL = 60000; // 1 minute (live pool latency)

  private static trafficCache = new LRUCache<string, TrafficData>(10);
  private static readonly TRAFFIC_CACHE_TTL = 30000;

  private static interfaceDataMap = new Map<
    string,
    {
      rxBytes: number;
      txBytes: number;
      timestamp: number;
    }
  >();

  private static externalIpCache: ExternalIpCache | null = null;
  private static readonly EXTERNAL_IP_CACHE_TTL = 300000;

  private static readonly HTTP_TIMEOUT = 3000;

  private static readonly MAX_INTERFACES = 10;

  private static activeRequests: { [key: string]: HttpRequest } = {};

  private static execCommand(
    command: string,
    timeout?: number,
  ): Promise<string> {
    return execCommandUtil(command, { timeout });
  }

  private static delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  static async getPingLatency(host: string): Promise<number> {
    const now = Date.now();

    // Check if we can use cached value
    const cachedData = this.pingCache.get(host);
    if (cachedData && now - cachedData.timestamp < this.PING_CACHE_TTL) {
      return cachedData.value;
    }

    try {
      if (process.platform === 'win32') {
        try {
          const pingOutput = (
            await this.execCommand(`ping -n 3 ${host}`, 5000)
          ).trim();

          const match = pingOutput.match(/Average = (\d+)ms/i);
          if (match && match[1]) {
            const pingValue = parseFloat(match[1]);
            this.pingCache.set(host, { value: pingValue, timestamp: now });
            return pingValue;
          }
        } catch {
          // Windows ping failed, return -1
        }

        this.pingCache.set(host, { value: -1, timestamp: now });
        return -1;
      }

      // First try the standard ping command
      try {
        const pingOutput = (
          await this.execCommand(
            `ping -c 3 -W 2 ${host} 2>/dev/null | grep "avg"`,
            5000,
          )
        ).trim();

        // Extract the avg ping time
        const match = pingOutput.match(/[0-9.]+\/([0-9.]+)\//);

        if (match && match[1]) {
          const pingValue = parseFloat(match[1]);

          // Update cache with timestamp
          this.pingCache.set(host, { value: pingValue, timestamp: now });

          return pingValue;
        }
      } catch (standardPingError) {
        // Standard ping failed, continue to fallback
      }

      // Fallback: Try to resolve hostname to IP first, then ping the IP
      try {
        // Try to resolve hostname first
        const nslookupCommand = `nslookup ${host} | grep -i address | tail -n 1 | awk '{print $2}'`;
        const ip = (await this.execCommand(nslookupCommand, 3000)).trim();

        if (ip && ip.match(/^\d+\.\d+\.\d+\.\d+$/)) {
          const altPingOutput = (
            await this.execCommand(
              `ping -c 3 -W 2 ${ip} 2>/dev/null | grep "avg"`,
              5000,
            )
          ).trim();

          // Extract ping time from alternative output
          const altMatch = altPingOutput.match(/[0-9.]+\/([0-9.]+)\//);
          if (altMatch && altMatch[1]) {
            const altPingValue = parseFloat(altMatch[1]);

            // Update cache with timestamp
            this.pingCache.set(host, { value: altPingValue, timestamp: now });
            return altPingValue;
          }
        }
      } catch (fallbackError) {
        // Fallback also failed, return -1
      }

      // Cache the failure to prevent repeated attempts
      this.pingCache.set(host, { value: -1, timestamp: now });
      return -1; // Indicates failure to measure
    } catch (error) {
      // Cache the failure to prevent repeated attempts
      this.pingCache.set(host, { value: -1, timestamp: now });
      return -1; // Indicates failure to measure
    }
  }

  /** ✅ Get network traffic stats for an interface with improved caching */
  static async getNetworkTraffic(interfaceName: string): Promise<TrafficData> {
    const now = Date.now();

    // Return cached value if recent enough (within TRAFFIC_CACHE_TTL)
    const cachedStats = this.trafficCache.get(interfaceName);
    if (cachedStats && now - cachedStats.timestamp < this.TRAFFIC_CACHE_TTL) {
      return cachedStats;
    }

    // Default result with all zeros
    const result: TrafficData = {
      rxBytes: 0,
      txBytes: 0,
      rxSpeed: 0,
      txSpeed: 0,
      timestamp: now,
    };

    try {
      if (process.platform === 'win32') {
        const safeName = interfaceName.replace(/'/g, "''");
        const output = (
          await this.execCommand(
            `powershell -Command "Get-NetAdapterStatistics -Name '${safeName}' | Select-Object -First 1 | ConvertTo-Json -Compress"`,
            5000,
          )
        ).trim();

        if (output) {
          const stats = JSON.parse(output);
          const rxBytes = parseInt(stats.ReceivedBytes || '0', 10) || 0;
          const txBytes = parseInt(stats.SentBytes || '0', 10) || 0;

          const lastData = this.interfaceDataMap.get(interfaceName);
          if (lastData && now > lastData.timestamp) {
            const timeDiffSeconds = (now - lastData.timestamp) / 1000;
            result.rxSpeed = Math.max(
              0,
              (rxBytes - lastData.rxBytes) / timeDiffSeconds,
            );
            result.txSpeed = Math.max(
              0,
              (txBytes - lastData.txBytes) / timeDiffSeconds,
            );
          }

          result.rxBytes = rxBytes;
          result.txBytes = txBytes;
          result.timestamp = now;

          this.interfaceDataMap.set(interfaceName, {
            rxBytes,
            txBytes,
            timestamp: now,
          });

          this.trafficCache.set(interfaceName, result);
          return result;
        }
      }

      let rxBytes = 0;
      let txBytes = 0;
      let success = false;

      // Try multiple methods to get network stats
      if (interfaceName !== 'Unknown') {
        // Check if we can use su (root)
        const hasSu = await NetworkMetricsUtil.isSuAvailable();

        // Method 1: Try reading from /proc/net/dev with su if available
        try {
          // Use su -c if available, otherwise try direct access
          const command = hasSu
            ? 'su -c "cat /proc/net/dev" 2>/dev/null'
            : 'cat /proc/net/dev 2>/dev/null';

          const netDevContent = await this.execCommand(command, 2000);
          const lines = netDevContent.split('\n');

          for (const line of lines) {
            if (line.includes(interfaceName)) {
              // Format: Interface: rx_bytes rx_packets ... tx_bytes tx_packets ...
              const parts = line.trim().split(/\s+/);
              if (parts.length >= 10) {
                rxBytes = parseInt(parts[1], 10);
                txBytes = parseInt(parts[9], 10);
                success = true;
                break;
              }
            }
          }
        } catch {
          // Silently fail and try next method
        }

        // Method 2: Try ifconfig for systems that support it (with su if available)
        if (!success) {
          try {
            const command = hasSu
              ? `su -c "ifconfig ${interfaceName}" 2>/dev/null`
              : `ifconfig ${interfaceName} 2>/dev/null`;

            const ifconfigOutput = await this.execCommand(command, 3000);

            // Different formats for different ifconfig implementations
            let rxMatch = ifconfigOutput.match(/RX packets \d+\s+bytes (\d+)/);
            let txMatch = ifconfigOutput.match(/TX packets \d+\s+bytes (\d+)/);

            // Alternative format used on some systems
            if (!rxMatch) rxMatch = ifconfigOutput.match(/RX bytes:(\d+)/);
            if (!txMatch) txMatch = ifconfigOutput.match(/TX bytes:(\d+)/);

            if (rxMatch && rxMatch[1]) rxBytes = parseInt(rxMatch[1], 10);
            if (txMatch && txMatch[1]) txBytes = parseInt(txMatch[1], 10);

            if (rxBytes > 0 || txBytes > 0) success = true;
          } catch {
            // Silently fail
          }
        }

        // Method 3: For Android/Termux with root, try dumpsys
        if (!success && hasSu && interfaceName === 'wlan0') {
          try {
            const rxBytesStr = (
              await this.execCommand(
                'su -c "dumpsys netstats | grep -E \\"iface=wlan.*NetworkStatsHistory\\" | head -1"',
                3000,
              )
            ).trim();

            const rxBytesMatch = rxBytesStr.match(/rxBytes=(\d+)/);
            const txBytesMatch = rxBytesStr.match(/txBytes=(\d+)/);

            if (rxBytesMatch && rxBytesMatch[1])
              rxBytes = parseInt(rxBytesMatch[1], 10);
            if (txBytesMatch && txBytesMatch[1])
              txBytes = parseInt(txBytesMatch[1], 10);

            if (rxBytes > 0 || txBytes > 0) success = true;
          } catch {
            // Silently fail
          }
        }
      }

      // Calculate speeds if we have previous values for this interface
      let rxSpeed = 0;
      let txSpeed = 0;

      const prevData = this.interfaceDataMap.get(interfaceName);
      if (prevData && prevData.timestamp > 0 && now - prevData.timestamp > 0) {
        const timeDiffSecs = (now - prevData.timestamp) / 1000;
        rxSpeed = Math.max(0, rxBytes - prevData.rxBytes) / timeDiffSecs;
        txSpeed = Math.max(0, txBytes - prevData.txBytes) / timeDiffSecs;
      }

      // Update previous values for next calculation
      this.interfaceDataMap.set(interfaceName, {
        rxBytes,
        txBytes,
        timestamp: now,
      });

      // Limit the size of interfaceDataMap to prevent memory growth
      if (this.interfaceDataMap.size > this.MAX_INTERFACES) {
        // Find oldest entry
        let oldestKey = interfaceName;
        let oldestTimestamp = now;

        this.interfaceDataMap.forEach((data, key) => {
          if (data.timestamp < oldestTimestamp) {
            oldestTimestamp = data.timestamp;
            oldestKey = key;
          }
        });

        // Delete oldest entry
        if (oldestKey !== interfaceName) {
          this.interfaceDataMap.delete(oldestKey);
        }
      }

      // Update result
      result.rxBytes = rxBytes;
      result.txBytes = txBytes;
      result.rxSpeed = Math.round(rxSpeed);
      result.txSpeed = Math.round(txSpeed);

      // Cache the result
      this.trafficCache.set(interfaceName, result);

      return result;
    } catch {
      // Return default values on any error
      return result;
    }
  }

  /** ✅ Check if we can use su (root) */
  static async isSuAvailable(): Promise<boolean> {
    try {
      const result = await this.execCommand(
        'su -c "echo test" 2>/dev/null',
        1000,
      );
      return result.includes('test');
    } catch {
      return false;
    }
  }

  /**
   * Get external IP with caching to prevent frequent API calls
   * Uses a 5-minute cache to reduce external requests
   * Implements error handling and retry mechanism
   */
  static async getCachedExternalIp(): Promise<string> {
    const now = Date.now();

    // Check if cache is valid
    if (
      this.externalIpCache &&
      this.externalIpCache.ip !== 'Unknown' &&
      now - this.externalIpCache.timestamp < this.EXTERNAL_IP_CACHE_TTL
    ) {
      return this.externalIpCache.ip;
    }

    // Get fresh external IP
    try {
      const urls = [
        'https://api.ipify.org',
        'https://ifconfig.me',
        'https://icanhazip.com',
      ];

      // Try each URL with retries
      for (const url of urls) {
        try {
          // Use timeout to prevent hanging
          let retries = 0;
          let lastError: Error | null = null;

          while (retries < NETWORK_CONSTANTS.MAX_RETRIES) {
            try {
              // Use timeout to prevent hanging
              const result = (
                await NetworkMetricsUtil.safeHttpGet(url, 5000)
              ).trim();

              if (result && result.match(/^\d+\.\d+\.\d+\.\d+$/)) {
                // Update cache
                this.externalIpCache = {
                  ip: result,
                  timestamp: now,
                };
                return result;
              }

              // If result doesn't match IP format, try next attempt
              break;
            } catch (err) {
              lastError = err as Error;
              retries++;

              // Wait before retry (except on last attempt)
              if (retries < NETWORK_CONSTANTS.MAX_RETRIES) {
                // Sleep using a setTimeout-like approach that works synchronously
                await NetworkMetricsUtil.delay(NETWORK_CONSTANTS.RETRY_DELAY);
              }
            }
          }
          // Log the error if we failed after all retries
          if (lastError) {
            // Failed to get IP after all retries
          }
        } catch {
          continue;
        }
      }
    } catch {
      // External IP detection failed
    }

    // Default to previous cached value or Unknown
    const fallbackIp = this.externalIpCache?.ip || 'Unknown';

    // Update cache timestamp to prevent immediate retry
    this.externalIpCache = {
      ip: fallbackIp,
      timestamp: now,
    };

    return fallbackIp;
  }

  /**
   * Makes an HTTP GET request with proper error handling, timeout, and cancellation
   * @param url The URL to fetch
   * @param timeoutMs Timeout in milliseconds
   * @param requestId Optional ID for tracking/cancelling requests
   * @returns Promise that resolves to the response text
   */
  static safeHttpGet(
    url: string,
    timeoutMs: number = 5000,
    requestId?: string,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const reqId =
        requestId ||
        `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

      // Set timeout to abort the request
      const timeoutHandle = setTimeout(() => {
        controller.abort();
        reject(new Error(`Request timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      // Keep track of the request to allow cleanup
      const requestPromise = fetch(url, {
        signal: controller.signal,
        method: 'GET',
      })
        .then(async (response) => {
          clearTimeout(timeoutHandle);
          if (!response.ok) {
            throw new Error(
              `HTTP error: ${response.status} ${response.statusText}`,
            );
          }
          return response.text();
        })
        .catch((error) => {
          clearTimeout(timeoutHandle);
          throw error;
        })
        .finally(() => {
          // Clean up the request entry
          if (this.activeRequests[reqId]) {
            delete this.activeRequests[reqId];
          }
        });

      // Store the request for potential cancellation
      this.activeRequests[reqId] = {
        promise: requestPromise,
        controller,
      };

      // Return the result
      requestPromise.then(resolve).catch(reject);
    });
  }

  /**
   * Reset all caches and abort pending requests (called on app shutdown).
   */
  static clearCaches(): void {
    this.pingCache = new LRUCache<string, PingData>(20);
    this.trafficCache = new LRUCache<string, TrafficData>(10);
    this.interfaceDataMap.clear();
    this.externalIpCache = null;

    Object.values(this.activeRequests).forEach((request) => {
      request.controller.abort();
    });
    this.activeRequests = {};
  }
}
