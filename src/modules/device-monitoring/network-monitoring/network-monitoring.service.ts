import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { execCommand as execCommandUtil } from '../../../shared/utils/exec-command.util';
import { withTimeout } from '../../../shared/utils/async-timeout.util';
import { OsDetectionService } from '../os-detection/os-detection.service';
import { NetworkInfoUtil } from '../../telemetry/utils/network-info.util';
import { ApiCommunicationService } from '../../api-communication/api-communication.service';
import { LoggingService } from '../../logging/logging.service';
import * as fs from 'fs';

@Injectable()
export class NetworkMonitoringService implements OnModuleInit, OnModuleDestroy {
  private readonly pingTargets = [
    'google.com',
    '8.8.8.8',
    'cloudflare.com',
    '1.1.1.1',
    'bing.com',
    '208.67.222.222',
  ];
  private wasDisconnected = false;
  private networkMonitoringInterval?: NodeJS.Timeout;
  private retryCount = 0;
  private consecutiveSuccesses = 0;
  private readonly MAX_RETRIES = 10; // Increased from 5
  private readonly MIN_CONSECUTIVE_SUCCESSES = 3;
  private readonly BASE_RETRY_DELAY = 5000; // 5 seconds
  private recoveryInProgress = false;
  private monitoringInFlight = false;
  private lastRecoveryTime = 0;
  private readonly MIN_RECOVERY_INTERVAL = 120000; // 2 minutes
  private connectionStabilityTimeout?: NodeJS.Timeout; // New property for delayed reset
  private isShuttingDown = false;

  // New properties for better retry management
  private dynamicRetryDelay = 5000; // Starting with 5 seconds
  private readonly MAX_RETRY_DELAY = 300000; // 5 minutes max delay
  private readonly RETRY_BACKOFF_FACTOR = 1.5; // Exponential backoff factor

  // New properties for tracking retry patterns
  private disconnectionHistory: { timestamp: number; duration?: number }[] = [];
  private readonly MAX_HISTORY_SIZE = 10;
  private lastConnectedTime = Date.now();

  // New property to track network stability
  private stableConnectionCounter = 0;
  private readonly STABILITY_THRESHOLD = 5;

  constructor(
    private readonly osDetectionService: OsDetectionService,
    private readonly apiService: ApiCommunicationService,
    private readonly loggingService: LoggingService,
  ) {}

  private execCommand(command: string, timeout?: number): Promise<string> {
    return execCommandUtil(command, { timeout });
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 📝 Initialize network monitoring */
  async onModuleInit() {
    this.loggingService.log(
      '🌐 Initializing network monitoring service...',
      'INFO',
      'network-monitoring',
    );
    try {
      const isConnected = await this.checkNetworkConnectivity();
      this.loggingService.log(
        `📡 Initial network status: ${isConnected ? 'Connected' : 'Disconnected'}`,
        'INFO',
        'network-monitoring',
      );
      this.startNetworkMonitoring();
      this.loggingService.log(
        '✅ Network monitoring started successfully',
        'INFO',
        'network-monitoring',
      );
    } catch (error) {
      this.loggingService.log(
        `❌ Failed to initialize network monitoring: ${error.message}`,
        'ERROR',
        'network-monitoring',
      );
    }
  }

  onModuleDestroy() {
    if (this.isShuttingDown) {
      return;
    }
    this.isShuttingDown = true;

    if (this.networkMonitoringInterval) {
      clearInterval(this.networkMonitoringInterval);
      this.networkMonitoringInterval = undefined;
    }
    if (this.connectionStabilityTimeout) {
      clearTimeout(this.connectionStabilityTimeout);
      this.connectionStabilityTimeout = undefined;
    }

    this.loggingService.log(
      '🛑 Network monitoring service stopped',
      'INFO',
      'network-monitoring',
    );
  }

  /**
   * Public method to check if network is currently down
   * @returns true if network is disconnected, false if connected
   */
  public isNetworkDown(): boolean {
    return this.wasDisconnected;
  }

  /** 📝 Check network connectivity */
  private async checkNetworkConnectivity(): Promise<boolean> {
    const osType = this.osDetectionService.detectOS();
    const pingCommand =
      osType === 'termux' ? 'ping -c 1 -W 2' : 'ping -c 1 -w 2';

    for (const target of this.pingTargets) {
      try {
        const result = await this.execCommand(`${pingCommand} ${target}`);
        if (result.includes('1 received')) {
          // Do not reset retry counter here,
          // let checkAndHandleConnectivity handle the reset logic
          return true;
        }
      } catch {
        continue;
      }
    }
    return false;
  }

  /** 📝 Check basic IP connectivity (without DNS) */
  private async checkBasicIPConnectivity(): Promise<boolean> {
    const osType = this.osDetectionService.detectOS();
    const pingCommand =
      osType === 'termux' ? 'ping -c 1 -W 2' : 'ping -c 1 -w 2';

    // Test well-known IP addresses that should always be reachable
    const ipTargets = [
      '8.8.8.8', // Google DNS
      '1.1.1.1', // Cloudflare DNS
      '208.67.222.222', // OpenDNS
      '9.9.9.9', // Quad9 DNS
    ];

    for (const ip of ipTargets) {
      try {
        const result = await this.execCommand(`${pingCommand} ${ip}`);
        if (
          result.includes('1 received') ||
          result.includes('1 packets received')
        ) {
          this.loggingService.log(
            `✅ Basic IP connectivity confirmed (${ip})`,
            'DEBUG',
            'network-monitoring',
          );
          return true;
        }
      } catch {
        continue;
      }
    }

    this.loggingService.log(
      '❌ No basic IP connectivity found',
      'DEBUG',
      'network-monitoring',
    );
    return false;
  }

  /** 📝 Check DNS resolution with fallback methods */
  private async checkDNSResolution(): Promise<boolean> {
    const dnsTests = [
      async () => {
        const result = await this.execCommand('nslookup google.com');
        return result.includes('Address');
      },
      async () => {
        const result = await this.execCommand('nslookup 8.8.8.8');
        return result.includes('name =') || result.includes('Address');
      },
      async () => {
        // Test if we can resolve a simple hostname
        const result = await this.execCommand('getent hosts google.com');
        return result.includes('google.com');
      },
    ];

    for (const test of dnsTests) {
      try {
        if (await test()) {
          this.loggingService.log(
            '✅ DNS resolution working',
            'DEBUG',
            'network-monitoring',
          );
          return true;
        }
      } catch {
        continue;
      }
    }

    this.loggingService.log(
      '⚠️ DNS resolution failed with all methods',
      'DEBUG',
      'network-monitoring',
    );
    return false;
  }

  /** 📝 Check WiFi signal strength (Termux only) */
  private async checkWiFiSignalStrength(): Promise<string> {
    try {
      const result = await this.execCommand('termux-wifi-connectioninfo');
      const info = JSON.parse(result);
      return `📶 WiFi Signal: ${info.rssi} dBm`;
    } catch {
      return 'WiFi info unavailable';
    }
  }

  /** 📝 Monitor network connectivity */
  private async checkAndHandleConnectivity(): Promise<void> {
    const osType = this.osDetectionService.detectOS();
    let connectivityLost = false;
    let dnsResolutionFailed = false;

    // Check for WiFi connected but no SSID issue on Termux
    if (osType === 'termux' && (await this.isWiFiEnabledButNotConnected())) {
      this.loggingService.log(
        '⚠️ WiFi enabled but not connected to any network',
        'WARN',
        'network-monitoring',
      );
      await this.reconnectToConfiguredNetworks();

      // Wait a bit for reconnection to complete before continuing with other checks
      await new Promise((resolve) => setTimeout(resolve, 8000));
    }

    // Continue with existing connectivity checks
    // First check basic IP connectivity
    const hasIPConnectivity = await this.checkBasicIPConnectivity();

    if (!hasIPConnectivity) {
      connectivityLost = true;

      // Increment retry counter and apply exponential backoff
      this.retryCount++;
      const backoffDelay = Math.min(
        this.BASE_RETRY_DELAY *
          Math.pow(this.RETRY_BACKOFF_FACTOR, this.retryCount - 1),
        this.MAX_RETRY_DELAY,
      );

      this.loggingService.log(
        `⚠️ Network connectivity lost (Attempt ${this.retryCount}/${this.MAX_RETRIES}, next retry in ${Math.round(backoffDelay / 1000)}s)`,
        'WARN',
        'network-monitoring',
      );

      // Reset consecutive successes counter
      this.consecutiveSuccesses = 0;

      // If we've reached max retries, perform recovery actions
      if (this.retryCount >= this.MAX_RETRIES) {
        // Reset retry counter to avoid continuous recovery attempts
        this.retryCount = Math.floor(this.MAX_RETRIES / 2);
        try {
          await withTimeout(
            this.performRecoveryActions(osType),
            60000,
            'Network recovery actions timeout after 60 seconds',
          );
        } catch (error) {
          this.loggingService.log(
            `⚠️ Network recovery timeout or failed: ${error instanceof Error ? error.message : String(error)}`,
            'WARN',
            'network-monitoring',
          );
          // Don't crash the app - just log and continue monitoring
        }
      }
    } else {
      // Connection successful, increment consecutive successes
      this.consecutiveSuccesses++;

      // If we had retry issues but now have consecutive successes, gradually reset retry counter
      if (
        this.retryCount > 0 &&
        this.consecutiveSuccesses >= this.MIN_CONSECUTIVE_SUCCESSES
      ) {
        this.retryCount = Math.max(0, this.retryCount - 1);
        this.loggingService.log(
          `✅ Network stable, reducing retry counter to ${this.retryCount}`,
          'INFO',
          'network-monitoring',
        );
      }
    }

    // Only check DNS if we have basic IP connectivity but suspect DNS issues
    // For Termux, we're less strict - if IP works, DNS issues are less critical
    if (hasIPConnectivity && !(await this.checkDNSResolution())) {
      if (osType !== 'termux') {
        // On regular systems, DNS failure is more concerning
        dnsResolutionFailed = true;
        this.loggingService.log(
          '⚠️ DNS resolution failed on non-Termux system',
          'WARN',
          'network-monitoring',
        );
      } else {
        // On Termux, just log it but don't trigger recovery
        this.loggingService.log(
          'ℹ️ DNS resolution failed on Termux (IP connectivity working)',
          'INFO',
          'network-monitoring',
        );
      }
    }

    if (osType === 'termux') {
      const wifiSignal = await this.checkWiFiSignalStrength();
      this.loggingService.log(wifiSignal, 'INFO', 'network-monitoring');
    }

    if (connectivityLost || dnsResolutionFailed) {
      if (!this.wasDisconnected) {
        // Interface/DHCP likely changed: drop stale network snapshot.
        NetworkInfoUtil.invalidateCache();
      }
      this.wasDisconnected = true;
    } else if (this.wasDisconnected) {
      // Recovery: fresh interface data may exist now (new IP, etc.).
      NetworkInfoUtil.invalidateCache();
      this.loggingService.log(
        '✅ Network connectivity restored',
        'INFO',
        'network-monitoring',
      );
      this.wasDisconnected = false;
      this.retryCount = 0;
      try {
        await withTimeout(
          this.logNetworkRestored(),
          10000,
          'Network restoration logging timeout after 10 seconds',
        );
      } catch (error) {
        this.loggingService.log(
          `⚠️ Failed to log network restoration: ${error instanceof Error ? error.message : String(error)}`,
          'WARN',
          'network-monitoring',
        );
        // Continue - logging failure shouldn't stop monitoring
      }
    }

    this.manageRetryPatterns(connectivityLost);
  }

  /** 📝 Start network monitoring */
  private startNetworkMonitoring(): void {
    if (this.networkMonitoringInterval) {
      clearInterval(this.networkMonitoringInterval);
    }
    this.networkMonitoringInterval = setInterval(() => {
      // Overlap guard: checkAndHandleConnectivity can exceed the 30s tick
      // (recovery paths include multi-second delays) — skip instead of stacking.
      if (this.monitoringInFlight) {
        return;
      }
      this.monitoringInFlight = true;
      this.checkAndHandleConnectivity()
        .catch((error) => {
          this.loggingService.log(
            `❌ Network monitoring error: ${error instanceof Error ? error.message : String(error)}`,
            'ERROR',
            'network-monitoring',
          );
          // Continue monitoring despite errors - don't crash the app
        })
        .finally(() => {
          this.monitoringInFlight = false;
        });
    }, 30000); // Check every 30 seconds
  }

  /** 📝 Perform recovery actions */
  private async performRecoveryActions(osType: string): Promise<void> {
    // Check if recovery was recently attempted to avoid too frequent recoveries
    const now = Date.now();
    if (
      this.recoveryInProgress ||
      now - this.lastRecoveryTime < this.MIN_RECOVERY_INTERVAL
    ) {
      this.loggingService.log(
        '⏳ Recovery already in progress or too soon after last attempt, skipping...',
        'INFO',
        'network-monitoring',
      );
      return;
    }

    this.recoveryInProgress = true;
    this.lastRecoveryTime = now;

    try {
      this.loggingService.log(
        '🔄 Starting network recovery process...',
        'INFO',
        'network-monitoring',
      );

      await this.enableDisplay();

      // First try simple interface restart
      await this.restartNetworkInterface();

      // Wait and check if that worked
      await new Promise((resolve) => setTimeout(resolve, 5000));

      // If we still can't connect, try more advanced recovery
      if (!(await this.checkNetworkConnectivity())) {
        this.loggingService.log(
          "🔍 Basic recovery didn't work, trying advanced methods...",
          'INFO',
          'network-monitoring',
        );

        if (osType === 'termux') {
          // Try to scan for available networks
          try {
            await this.execCommand('termux-wifi-scaninfo', 10000);
            await this.delay(3000);

            // If still not connected, try reconnection
            if (!(await this.checkNetworkConnectivity())) {
              await this.reconnectToConfiguredNetworks();
            }
          } catch (scanError) {
            this.loggingService.log(
              `⚠️ WiFi scan failed, trying alternative methods: ${scanError}`,
              'WARN',
              'network-monitoring',
            );
            await this.reconnectToConfiguredNetworks();
          }
        }
      }

      this.loggingService.log(
        '✅ Recovery actions completed',
        'INFO',
        'network-monitoring',
      );
    } catch (error) {
      this.loggingService.log(
        `❌ Failed to perform recovery actions: ${error.message}`,
        'ERROR',
        'network-monitoring',
      );
    } finally {
      this.recoveryInProgress = false;
    }
  }

  /** 📝 Enable display and wake locks */
  private async enableDisplay(): Promise<void> {
    const osType = this.osDetectionService.detectOS();
    try {
      if (osType === 'termux') {
        // First try Termux API approach
        try {
          await this.execCommand('termux-wake-lock');
          await this.execCommand('termux-brightness 255'); // Set max brightness
        } catch (termuxError) {
          this.loggingService.log(
            `ℹ️ Termux API wake lock failed: ${termuxError.message}`,
            'INFO',
            'network-monitoring',
          );
        }

        // Check if ADB is available and try ADB approach
        try {
          const adbAvailable = await this.checkAdbAvailability();
          if (adbAvailable) {
            await this.execCommand('adb shell input keyevent KEYCODE_POWER');
            await this.execCommand('adb shell svc power stayon true');
            this.loggingService.log(
              '✅ Display enabled via ADB',
              'INFO',
              'network-monitoring',
            );
          }
        } catch (adbError) {
          this.loggingService.log(
            `ℹ️ ADB wake lock failed: ${adbError.message}`,
            'INFO',
            'network-monitoring',
          );
        }

        // Fallback to basic power management
        try {
          await this.execCommand('dumpsys deviceidle disable');
          await this.execCommand('dumpsys battery reset');
          await this.execCommand('dumpsys battery set status 2'); // Simulate charging
          this.loggingService.log(
            '✅ Basic power management applied',
            'INFO',
            'network-monitoring',
          );
        } catch (basicError) {
          this.loggingService.log(
            `ℹ️ Basic power management failed: ${basicError.message}`,
            'INFO',
            'network-monitoring',
          );
        }
      } else if (osType === 'raspberry-pi' || osType === 'linux') {
        await this.execCommand('xset dpms force on');
      }

      this.loggingService.log(
        '✅ Display and wake locks enabled',
        'INFO',
        'network-monitoring',
      );
    } catch (error) {
      this.loggingService.log(
        `❌ Failed to enable display/wake locks: ${error.message}`,
        'ERROR',
        'network-monitoring',
      );
    }
  }

  /** 📝 Check if ADB is available */
  private async checkAdbAvailability(): Promise<boolean> {
    try {
      await this.execCommand('adb devices');
      return true;
    } catch {
      return false;
    }
  }

  /** 📝 Restart network interface */
  private async restartNetworkInterface(): Promise<void> {
    const osType = this.osDetectionService.detectOS();
    try {
      if (osType === 'termux') {
        await this.execCommand('termux-wifi-enable false');
        await this.delay(2000);
        await this.execCommand('termux-wifi-enable true');
      } else if (osType === 'raspberry-pi' || osType === 'linux') {
        await this.execCommand('sudo systemctl restart networking');
      }
      this.loggingService.log(
        '✅ Network interface restarted',
        'INFO',
        'network-monitoring',
      );
    } catch (error) {
      this.loggingService.log(
        `❌ Failed to restart network interface: ${error.message}`,
        'ERROR',
        'network-monitoring',
      );
    }
  }

  /** 📝 Log network restored */
  private async logNetworkRestored(): Promise<void> {
    try {
      const configRaw = await fs.promises.readFile(
        'config/config.json',
        'utf8',
      );
      const config = JSON.parse(configRaw);
      await this.apiService.logMinerError(
        config.minerId,
        'Network connectivity restored after being lost.',
        '',
      );
      this.loggingService.log(
        '✅ Network restored event logged',
        'INFO',
        'network-monitoring',
      );
    } catch (error) {
      this.loggingService.log(
        `❌ Failed to log network restored: ${error.message}`,
        'ERROR',
        'network-monitoring',
      );
    }
  }

  /** ✅ Check if WiFi is enabled but not connected to any network */
  private async isWiFiEnabledButNotConnected(): Promise<boolean> {
    try {
      // Try termux-wifi-connectioninfo first (doesn't require root)
      try {
        const connectionInfo = await this.execCommand(
          'termux-wifi-connectioninfo',
        );
        const info = JSON.parse(connectionInfo);
        const wifiInfo = info as { ssid?: string };

        // WiFi is likely enabled since termux-wifi-connectioninfo worked
        // But if SSID is empty, we're not connected to a network
        if (wifiInfo && typeof wifiInfo === 'object' && 'ssid' in wifiInfo) {
          return !wifiInfo.ssid || wifiInfo.ssid.trim() === '';
        }
      } catch (termuxError: any) {
        this.loggingService.log(
          `⚠️ termux-wifi-connectioninfo failed: ${termuxError.message}`,
          'DEBUG',
          'network-monitoring',
        );
      }

      // Fallback: Check if we have a WiFi interface but no route to the internet
      try {
        // Check if wlan0 interface exists and is up
        const ipAddr = await this.execCommand('ip addr show wlan0', 3000);
        const isUp = ipAddr.includes('state UP');

        // If interface is up but we can't ping anything, WiFi is likely on but not connected
        if (isUp) {
          // Try pinging a reliable target
          try {
            await this.execCommand('ping -c 1 -W 2 8.8.8.8', 3000);
            return false; // We can ping, so we are connected
          } catch {
            return true; // We can't ping, which suggests WiFi is on but not connected
          }
        }
      } catch {
        // wlan0 interface check failed, can't determine
      }

      // One more fallback - check if NetworkManager shows WiFi is enabled but disconnected
      try {
        const nmcli = (await this.execCommand('nmcli radio wifi', 3000)).trim();
        if (nmcli === 'enabled') {
          // WiFi is enabled, now check if we're connected
          try {
            const connections = await this.execCommand(
              'nmcli -t -f NAME,DEVICE,STATE c show --active',
              3000,
            );
            return !connections.includes('wlan'); // No active wlan connections
          } catch {
            // Can't check connections
          }
        }
      } catch {
        // nmcli check failed
      }

      return false; // Default to false if we couldn't determine state
    } catch (error: any) {
      this.loggingService.log(
        `⚠️ Error checking WiFi state: ${error.message}`,
        'DEBUG',
        'network-monitoring',
      );
      return false;
    }
  }

  /** ✅ Attempt to reconnect to configured networks - no root version */
  private async reconnectToConfiguredNetworks(): Promise<void> {
    try {
      this.loggingService.log(
        '🔄 Attempting to reconnect to WiFi...',
        'INFO',
        'network-monitoring',
      );

      // Method 1: Force WiFi reconnection via cycling (requires termux-api but not root)
      try {
        await this.execCommand('termux-wifi-enable false', 5000);
        await this.delay(3000);
        await this.execCommand('termux-wifi-enable true', 5000);
        this.loggingService.log(
          '🔄 Cycled WiFi to trigger reconnection',
          'INFO',
          'network-monitoring',
        );

        // Wait a bit for Android to reconnect automatically
        await this.delay(5000);
      } catch (cycleError: any) {
        this.loggingService.log(
          `⚠️ WiFi cycling failed: ${cycleError.message}`,
          'DEBUG',
          'network-monitoring',
        );
      }

      // Method 2: Scan for networks to trigger auto-reconnect
      try {
        await this.execCommand('termux-wifi-scaninfo', 10000);
        this.loggingService.log(
          '🔍 Triggered WiFi scan to prompt reconnection',
          'INFO',
          'network-monitoring',
        );

        // Wait a bit more
        await this.delay(3000);
      } catch (scanError: any) {
        this.loggingService.log(
          `⚠️ WiFi scan failed: ${scanError.message}`,
          'DEBUG',
          'network-monitoring',
        );
      }

      // Method 3: If we have root, use more direct approaches
      if (await this.isRootAvailable()) {
        await this.reconnectUsingRoot();
      } else {
        // Method 4: If no root, try using Android intent to open WiFi settings
        try {
          // This will open the WiFi settings page which often triggers reconnection
          await this.execCommand(
            'am start -n com.android.settings/.wifi.WifiSettings',
            3000,
          );
          this.loggingService.log(
            '📱 Opened WiFi settings to prompt reconnection',
            'INFO',
            'network-monitoring',
          );
        } catch (amError) {
          try {
            // Alternative intent
            await this.execCommand(
              'am start -a android.settings.WIFI_SETTINGS',
              3000,
            );
            this.loggingService.log(
              '📱 Opened WiFi settings (alt method)',
              'INFO',
              'network-monitoring',
            );
          } catch {
            this.loggingService.log(
              '⚠️ Cannot open WiFi settings',
              'WARN',
              'network-monitoring',
            );
          }
        }
      }

      // Final check if we're reconnected
      try {
        const connectionInfo = await this.execCommand(
          'termux-wifi-connectioninfo',
          5000,
        );
        const info = JSON.parse(connectionInfo);

        if (info.ssid && info.ssid.trim() !== '') {
          this.loggingService.log(
            `✅ Successfully connected to: ${info.ssid}`,
            'INFO',
            'network-monitoring',
          );
        } else {
          this.loggingService.log(
            '⚠️ WiFi still not connected to a network',
            'WARN',
            'network-monitoring',
          );
        }
      } catch {
        // Can't check final state
      }
    } catch (error: any) {
      this.loggingService.log(
        `❌ Error reconnecting to WiFi: ${error.message}`,
        'ERROR',
        'network-monitoring',
      );
    }
  }

  /** ✅ Root-based WiFi reconnection methods */
  private async reconnectUsingRoot(): Promise<void> {
    try {
      this.loggingService.log(
        '🔑 Attempting reconnection with root privileges',
        'INFO',
        'network-monitoring',
      );

      // Force WiFi reconnect via Android framework
      try {
        await this.execCommand('su -c "svc wifi disable"', 3000);
        await this.delay(2000);
        await this.execCommand('su -c "svc wifi enable"', 3000);
        this.loggingService.log(
          '✅ Cycled WiFi using root privileges',
          'INFO',
          'network-monitoring',
        );
      } catch {
        // Continue to next method if this fails
      }

      // Try to force Android to scan for networks
      try {
        await this.execCommand('su -c "cmd wifi force-scan"', 3000);
        this.loggingService.log(
          '✅ Forced WiFi scan using root privileges',
          'INFO',
          'network-monitoring',
        );
      } catch {
        // Continue if this fails
      }

      // Try to connect to saved networks using wpa_cli if available
      try {
        await this.execCommand('su -c "wpa_cli reconfigure"', 3000);
        this.loggingService.log(
          '✅ Reconfigured wpa_supplicant',
          'INFO',
          'network-monitoring',
        );
      } catch {
        // Continue if this fails
      }
    } catch (error: any) {
      this.loggingService.log(
        `⚠️ Root reconnection attempts failed: ${error.message}`,
        'WARN',
        'network-monitoring',
      );
    }
  }

  /** ✅ Check if root is available */
  private async isRootAvailable(): Promise<boolean> {
    try {
      await this.execCommand('su -c "echo test"', 2000);
      return true;
    } catch {
      return false;
    }
  }

  /** 📝 Manage retry patterns and disconnection history */
  private manageRetryPatterns(connectivityLost: boolean): void {
    const now = Date.now();

    // Clean up old history entries
    this.disconnectionHistory = this.disconnectionHistory.filter(
      (entry) => now - entry.timestamp <= this.MIN_RECOVERY_INTERVAL,
    );

    if (connectivityLost) {
      // Log the disconnection event if this is a new disconnection
      if (
        this.disconnectionHistory.length === 0 ||
        (this.disconnectionHistory.length > 0 &&
          this.disconnectionHistory[this.disconnectionHistory.length - 1]
            .duration !== undefined)
      ) {
        this.disconnectionHistory.push({ timestamp: now });
        this.loggingService.log(
          '📉 Connectivity lost, logging event...',
          'INFO',
          'network-monitoring',
        );

        // Enforce maximum history size by removing oldest entries
        if (this.disconnectionHistory.length > this.MAX_HISTORY_SIZE) {
          const removed =
            this.disconnectionHistory.length - this.MAX_HISTORY_SIZE;
          this.disconnectionHistory = this.disconnectionHistory.slice(
            -this.MAX_HISTORY_SIZE,
          );
          this.loggingService.log(
            `🔄 Trimmed disconnection history (removed ${removed} oldest entries)`,
            'DEBUG',
            'network-monitoring',
          );
        }
      }

      // If we have enough consecutive failures, consider a recovery attempt
      if (this.disconnectionHistory.length >= this.MIN_CONSECUTIVE_SUCCESSES) {
        const firstEntry = this.disconnectionHistory[0];
        const duration = now - firstEntry.timestamp;

        this.loggingService.log(
          `⏱️ Disconnection duration: ${duration}ms`,
          'DEBUG',
          'network-monitoring',
        );

        // If the duration of disconnections is increasing, it's a sign of unstable connectivity
        if (this.isIncreasingDisconnectionDuration()) {
          this.loggingService.log(
            '⚠️ Increasing disconnection duration detected, triggering recovery actions...',
            'WARN',
            'network-monitoring',
          );
          void this.performRecoveryActions(this.osDetectionService.detectOS());
        }
      }
    } else {
      // Connectivity is good, only reset disconnection history if we were previously tracking disconnections
      if (this.disconnectionHistory.length > 0) {
        this.loggingService.log(
          '✅ Connectivity restored, resetting disconnection history',
          'INFO',
          'network-monitoring',
        );
        this.disconnectionHistory = [];
      }
    }
  }

  /** 📈 Check if the disconnection duration is increasing */
  private isIncreasingDisconnectionDuration(): boolean {
    if (this.disconnectionHistory.length < 2) {
      return false;
    }

    const durations = this.disconnectionHistory
      .map((entry, index) => {
        if (index === 0) return 0;
        return entry.timestamp - this.disconnectionHistory[index - 1].timestamp;
      })
      .slice(1); // Exclude the first entry (no duration)

    // Check if the last few durations are increasing
    const recentDurations = durations.slice(-3);
    return recentDurations.every((val, i, arr) => i === 0 || val > arr[i - 1]);
  }
}
