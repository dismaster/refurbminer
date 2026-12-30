import { execCommand as execCommandUtil } from '../../../shared/utils/exec-command.util';
import { NETWORK_CONSTANTS } from './network-info-constants';
import { NetworkInterfacesUtil } from './network-interfaces.util';
import { NetworkMetricsUtil } from './network-metrics.util';

// Define NetworkInfo interface outside of class
export interface NetworkInfo {
  primaryIp: string;
  externalIp: string;
  gateway: string;
  interfaces: string[];
  macAddress?: string; // Primary interface MAC address
  interfaceDetails?: InterfaceDetail[]; // Detailed info per interface
  dns?: string[]; // DNS servers
  timestamp?: number; // When this info was collected
  ping?: {
    refurbminer: number;
  };
  traffic?: {
    rxBytes: number;
    txBytes: number;
    rxSpeed: number;
    txSpeed: number;
    timestamp: number;
  };
}

// Interface details with MAC addresses
export interface InterfaceDetail {
  name: string;
  macAddress: string;
  ipAddress?: string;
  state: 'up' | 'down' | 'unknown';
  type: 'ethernet' | 'wifi' | 'loopback' | 'unknown';
}

// Export other interfaces that might be needed
export interface TrafficData {
  rxBytes: number;
  txBytes: number;
  rxSpeed: number;
  txSpeed: number;
  timestamp: number;
}

export interface PingData {
  value: number;
  timestamp: number;
}

// Define comprehensive telemetry interface
export interface TelemetryData {
  status: string;
  appVersion?: string;
  minerSoftware: {
    name: string;
    version: string;
    algorithm: string;
    hashrate: number;
    acceptedShares: number;
    rejectedShares: number;
    uptime: number;
    solvedBlocks: number;
    difficulty?: number;
    miningStatus?: string;
  };
  pool: {
    name: string;
    url?: string;
    user?: string;
    acceptedShares: number;
    rejectedShares: number;
    staleShares?: number;
    ping: number;
    uptime: number;
  };
  deviceInfo: any;
  network: NetworkInfo;
  battery: any;
  schedules?: any;
  historicalHashrate?: any[];
}

export class NetworkInfoUtil {
  private static networkInfoCache: {
    data: NetworkInfo;
    timestamp: number;
  } | null = null;
  private static readonly NETWORK_INFO_TTL = 300000; // 5 minutes
  private static execCommand(
    command: string,
    timeout?: number,
  ): Promise<string> {
    return execCommandUtil(command, { timeout });
  }

  /** ✅ Get network details based on system type */
  static async getNetworkInfo(systemType: string): Promise<NetworkInfo> {
    if (process.platform === 'win32') {
      const baseInfo = await this.getWindowsNetworkInfo();

      baseInfo.ping = {
        refurbminer: await NetworkMetricsUtil.getPingLatency('refurbminer.de'),
      };

      if (!baseInfo.interfaceDetails) {
        baseInfo.interfaceDetails =
          await NetworkInterfacesUtil.getInterfaceDetails('windows');
      }

      if (
        !baseInfo.traffic &&
        baseInfo.interfaces[0] &&
        baseInfo.interfaces[0] !== 'Unknown'
      ) {
        baseInfo.traffic = await NetworkMetricsUtil.getNetworkTraffic(
          baseInfo.interfaces[0],
        );
      }

      baseInfo.timestamp = Date.now();
      this.networkInfoCache = { data: baseInfo, timestamp: Date.now() };
      return baseInfo;
    }

    const now = Date.now();
    if (
      this.networkInfoCache &&
      now - this.networkInfoCache.timestamp < this.NETWORK_INFO_TTL
    ) {
      return this.networkInfoCache.data;
    }

    // Get base network info
    const baseInfo = await (async () => {
      switch (systemType) {
        case 'termux':
          return this.getTermuxNetworkInfo();
        case 'raspberry-pi':
        case 'linux':
          return this.getLinuxNetworkInfo();
        default:
          return this.getDefaultNetworkInfo();
      }
    })();

    // Add ping metrics
    baseInfo.ping = {
      refurbminer: await NetworkMetricsUtil.getPingLatency('refurbminer.de'),
    };

    // Add MAC address information
    const interfaceDetails =
      await NetworkInterfacesUtil.getInterfaceDetails(systemType);
    baseInfo.interfaceDetails =
      NetworkInterfacesUtil.filterRelevantInterfaces(interfaceDetails);

    // Set primary MAC address (from primary interface) - only if not already set by system-specific function
    const primaryInterface =
      baseInfo.interfaces[0] !== 'Unknown' ? baseInfo.interfaces[0] : null;
    if (!baseInfo.macAddress || baseInfo.macAddress === 'Unknown') {
      if (primaryInterface && interfaceDetails.length > 0) {
        const primaryDetail = interfaceDetails.find(
          (detail) => detail.name === primaryInterface,
        );
        baseInfo.macAddress = primaryDetail?.macAddress || 'Unknown';
      } else {
        baseInfo.macAddress = 'Unknown';
      }
    }

    // Add traffic metrics for the primary interface
    if (primaryInterface) {
      baseInfo.traffic =
        await NetworkMetricsUtil.getNetworkTraffic(primaryInterface);
    } else {
      baseInfo.traffic = {
        rxBytes: 0,
        txBytes: 0,
        rxSpeed: 0,
        txSpeed: 0,
        timestamp: Date.now(),
      };
    }

    baseInfo.timestamp = Date.now();
    this.networkInfoCache = { data: baseInfo, timestamp: Date.now() };
    return baseInfo;
  }

  /** ✅ Filter out irrelevant network interfaces to reduce payload size */

  /** ✅ Get network info on Linux / Raspberry Pi */
  private static async getLinuxNetworkInfo(): Promise<NetworkInfo> {
    try {
      // Get all IPv4 addresses excluding loopback
      const ipOutput = (
        await this.execCommand(
          "ip -4 addr show | grep inet | grep -v '127.0.0.1' | awk '{print $2}'",
          NETWORK_CONSTANTS.HTTP_TIMEOUT,
        )
      )
        .split('\n')
        .filter(Boolean);

      const gateway = (
        await this.execCommand("ip route | awk '/default/ {print $3}'", 2000)
      ).trim();

      const interfaces = (await this.execCommand('ls /sys/class/net', 2000))
        .trim()
        .split('\n');

      // Get external IP (cached or fresh)
      const externalIp = await NetworkMetricsUtil.getCachedExternalIp();

      // Get interface details with MAC addresses
      const interfaceDetails =
        await NetworkInterfacesUtil.getInterfaceDetails('linux');
      const primaryIp =
        ipOutput.length > 0 ? ipOutput[0].split('/')[0] : 'Unknown';

      return {
        primaryIp,
        macAddress: NetworkInterfacesUtil.getPrimaryMacAddress(
          interfaceDetails,
          primaryIp,
        ),
        gateway: gateway || 'Unknown',
        interfaces:
          interfaces.length > 0
            ? interfaces.slice(0, NetworkInterfacesUtil.MAX_INTERFACES)
            : ['Unknown'],
        interfaceDetails: interfaceDetails.slice(
          0,
          NetworkInterfacesUtil.MAX_INTERFACES,
        ),
        dns: await NetworkInterfacesUtil.getDnsServers(),
        externalIp: externalIp || 'Unknown',
        timestamp: Date.now(),
      };
    } catch {
      return this.getDefaultNetworkInfo();
    }
  }

  /** ✅ Get network info on Windows */
  private static async getWindowsNetworkInfo(): Promise<NetworkInfo> {
    try {
      const output = (
        await this.execCommand(
          'powershell -Command "Get-NetIPConfiguration | ConvertTo-Json -Compress"',
          NETWORK_CONSTANTS.HTTP_TIMEOUT,
        )
      ).trim();

      if (!output) {
        return this.getDefaultNetworkInfo();
      }

      const data = JSON.parse(output);
      const entries = Array.isArray(data) ? data : [data];

      const primary =
        entries.find((item: any) => item?.IPv4DefaultGateway) || entries[0];
      const primaryIp = primary?.IPv4Address?.[0]?.IPAddress || 'Unknown';
      const gateway = primary?.IPv4DefaultGateway?.NextHop || 'Unknown';
      const interfaces = entries
        .map((item: any) => item?.InterfaceAlias)
        .filter(Boolean)
        .slice(0, NetworkInterfacesUtil.MAX_INTERFACES);

      const dnsServers = primary?.DNSServer?.ServerAddresses || [];
      const externalIp = await NetworkMetricsUtil.getCachedExternalIp();

      const interfaceDetails =
        await NetworkInterfacesUtil.getWindowsInterfaceDetails();

      return {
        primaryIp,
        macAddress: NetworkInterfacesUtil.getPrimaryMacAddress(
          interfaceDetails,
          primaryIp,
        ),
        gateway,
        interfaces: interfaces.length > 0 ? interfaces : ['Unknown'],
        interfaceDetails: interfaceDetails.slice(
          0,
          NetworkInterfacesUtil.MAX_INTERFACES,
        ),
        dns: dnsServers.length > 0 ? dnsServers : ['Unknown'],
        externalIp: externalIp || 'Unknown',
        timestamp: Date.now(),
      };
    } catch {
      return this.getDefaultNetworkInfo();
    }
  }

  /** ✅ Get network info on Termux (Android) */
  private static async getTermuxNetworkInfo(): Promise<NetworkInfo> {
    try {
      let primaryIp = 'Unknown';
      let gateway = 'Unknown';
      let externalIp = 'Unknown';
      const interfaces: string[] = [];

      // Primary method: Get gateway from routing table using multiple ip route methods
      try {
        // Method 1: Try 'ip route get' to a reliable external IP (most accurate)
        try {
          const routeGetOutput = await this.execCommand(
            'ip route get 8.8.8.8',
            2000,
          );

          // Parse output like: "8.8.8.8 via 10.0.10.1 dev eth0 table 1021 src 10.0.10.187"
          const getViaMatch = routeGetOutput.match(/via\s+([0-9.]+)/);
          if (getViaMatch) {
            gateway = getViaMatch[1];
          }

          // Extract the primary interface from dev field
          const getDevMatch = routeGetOutput.match(/dev\s+([a-zA-Z0-9]+)/);
          if (getDevMatch) {
            const primaryInterface = getDevMatch[1];
            if (!interfaces.includes(primaryInterface)) {
              interfaces.push(primaryInterface);
            }
          }

          // Extract the primary IP from src field
          const getSrcMatch = routeGetOutput.match(/src\s+([0-9.]+)/);
          if (getSrcMatch) {
            primaryIp = getSrcMatch[1];
          }
        } catch (routeGetError) {
          // ip route get failed, trying ip route show
        }

        // Method 2: If route get failed, try standard ip route commands
        if (gateway === 'Unknown') {
          const routeOutput = await this.execCommand('ip route', 3000);

          // Look for default route first (most common)
          const defaultRouteMatch = routeOutput.match(
            /default\s+via\s+([0-9.]+)/,
          );
          if (defaultRouteMatch) {
            gateway = defaultRouteMatch[1];
          } else {
            // If no default route, try to extract gateway from network routes
            // Look for patterns like "10.0.10.0/24 via 10.0.10.1 dev eth0"
            const viaRouteMatch = routeOutput.match(
              /([0-9.]+\/\d+)\s+via\s+([0-9.]+)/,
            );
            if (viaRouteMatch) {
              gateway = viaRouteMatch[2];
            } else {
              // For directly connected networks, infer gateway from network
              // Example: "10.0.10.0/24 dev eth0 proto kernel scope link src 10.0.10.187"
              const directRouteMatch = routeOutput.match(
                /([0-9.]+)\.0\/24\s+dev\s+\w+.*src\s+([0-9.]+)/,
              );
              if (directRouteMatch) {
                const networkBase = directRouteMatch[1];
                // Commonly gateway is .1 in the network
                gateway = `${networkBase}.1`;
              }
            }
          }
        }
      } catch (routeError) {
        // ip route failed, trying alternative methods
      }

      // Try to get additional interfaces from ifconfig (only if we need more info)
      try {
        const ifconfigOutput = await this.execCommand(
          'ifconfig 2>/dev/null',
          3000,
        );
        const sections = ifconfigOutput.split(/\n\n+/);

        for (const section of sections) {
          if (section.includes('lo:')) continue; // Skip loopback

          // Extract interface name
          const interfaceMatch = section.match(/^([a-zA-Z0-9]+):/);
          const ifaceName = interfaceMatch ? interfaceMatch[1] : null;

          if (ifaceName && !interfaces.includes(ifaceName)) {
            // Only add additional interfaces (primary interface should already be from ip route get)
            interfaces.push(ifaceName);
          }

          // Only look for IP if we haven't found it yet from ip route get
          if (primaryIp === 'Unknown') {
            const ipMatch = section.match(/inet\s+(\d+\.\d+\.\d+\.\d+)/);
            if (ipMatch && ipMatch[1]) {
              primaryIp = ipMatch[1];
            }
          }
        }
      } catch (ifconfigError) {
        // ifconfig failed
      }

      // If ifconfig didn't give us an IP, try termux-wifi-connectioninfo
      if (primaryIp === 'Unknown') {
        try {
          const wifiInfo = JSON.parse(
            await this.execCommand('termux-wifi-connectioninfo', 3000),
          ) as { ip?: string; gateway?: string };

          if (wifiInfo?.ip) {
            primaryIp = wifiInfo.ip;
            // Only use termux API gateway if we couldn't get it from ip route
            if (gateway === 'Unknown' && wifiInfo.gateway) {
              gateway = wifiInfo.gateway;
            }
            if (!interfaces.includes('wlan0')) interfaces.push('wlan0');
          }
        } catch (wifiError) {
          // Termux API not available
        }
      }

      // Get interface details with MAC addresses
      const interfaceDetails =
        await NetworkInterfacesUtil.getInterfaceDetails('termux');

      // If we have primary IP and primary interface from ip route get, assign the IP to the correct interface
      if (primaryIp !== 'Unknown' && interfaces.length > 0) {
        const primaryInterfaceName = interfaces[0]; // First interface is the primary one from ip route get
        const primaryInterfaceDetail = interfaceDetails.find(
          (detail) => detail.name === primaryInterfaceName,
        );
        if (primaryInterfaceDetail) {
          primaryInterfaceDetail.ipAddress = primaryIp;
        }
      }

      const filteredInterfaceDetails =
        NetworkInterfacesUtil.filterRelevantInterfaces(interfaceDetails);

      // Get external IP
      externalIp =
        (await NetworkMetricsUtil.getCachedExternalIp()) || 'Unknown';

      // Final network info object

      return {
        primaryIp,
        macAddress: NetworkInterfacesUtil.getPrimaryMacAddress(
          interfaceDetails,
          primaryIp,
        ),
        gateway,
        interfaces,
        interfaceDetails: filteredInterfaceDetails,
        dns: await NetworkInterfacesUtil.getDnsServers(),
        externalIp,
        timestamp: Date.now(),
      };
    } catch {
      return this.getDefaultNetworkInfo();
    }
  }

  /** ✅ Default fallback network info */
  private static getDefaultNetworkInfo(): NetworkInfo {
    return {
      primaryIp: 'Unknown',
      macAddress: 'Unknown',
      gateway: 'Unknown',
      interfaces: ['Unknown'],
      interfaceDetails: [
        {
          name: 'Unknown',
          macAddress: 'Unknown',
          state: 'unknown',
          type: 'unknown',
        },
      ],
      dns: ['Unknown'],
      externalIp: 'Unknown',
      timestamp: Date.now(),
    };
  }

  /** ✅ Get gateway using traceroute */
  private static async getGatewayFromTraceroute(): Promise<string> {
    try {
      // Run traceroute and get first hop directly
      const tracerouteOutput = (
        await this.execCommand(
          'traceroute -n -w 1 -q 1 -m 1 8.8.8.8 | grep -v traceroute | head -n 1',
          3000,
        )
      ).trim();

      // Extract first hop IP address more reliably
      const match = tracerouteOutput.match(/^\s*1\s+([0-9.]+)/);
      if (match && match[1]) {
        // Validate IP address format
        const ip = match[1];
        if (ip.match(/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/)) {
          return ip;
        }
      }

      // If first attempt fails, try alternative method
      const pingOutput = (
        await this.execCommand(
          'ping -c 1 8.8.8.8 | grep "^From .* Time to live exceeded"',
          3000,
        )
      ).trim();

      const pingMatch = pingOutput.match(/From ([0-9.]+)/);
      if (pingMatch && pingMatch[1]) {
        return pingMatch[1];
      }
    } catch (error) {
      // Gateway detection failed

      // Last resort: try to derive gateway from IP
      try {
        const ip = (
          await this.execCommand('getprop dhcp.wlan0.ipaddress', 1000)
        ).trim();
        if (ip) {
          const parts = ip.split('.');
          if (parts.length === 4) {
            parts[3] = '1';
            return parts.join('.');
          }
        }
      } catch {
        // Ignore errors in last resort attempt
      }
    }
    return 'Unknown';
  }

  /**
   * Drop the cached network snapshot so the next read probes for real.
   * Called by network monitoring on connectivity transitions (down/up).
   */
  public static invalidateCache(): void {
    this.networkInfoCache = null;
  }

  /**
   * Cleanup method to be called when app is shutting down
   * Clears all caches and cancels any pending requests
   */
  public static cleanup(): void {
    NetworkMetricsUtil.clearCaches();
  }
}
