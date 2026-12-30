import { execCommand as execCommandUtil } from '../../../shared/utils/exec-command.util';
import type { InterfaceDetail } from './network-info.util';

/**
 * Network interface + DNS discovery (G1d extraction from NetworkInfoUtil):
 * per-platform interface details, MAC resolution and DNS server lookup.
 */
export class NetworkInterfacesUtil {
  static readonly MAX_INTERFACES = 10;

  private static execCommand(
    command: string,
    timeout?: number,
  ): Promise<string> {
    return execCommandUtil(command, { timeout });
  }

  static filterRelevantInterfaces(
    interfaceDetails: InterfaceDetail[],
  ): InterfaceDetail[] {
    return interfaceDetails.filter((detail) => {
      // Include ethernet interfaces
      if (detail.type === 'ethernet') return true;

      // Include wifi interfaces
      if (detail.type === 'wifi') return true;

      // Include interfaces that are currently up (even if type is unknown)
      if (detail.state === 'up') return true;

      // Include interfaces with valid MAC addresses that might be relevant
      if (
        detail.macAddress !== 'Unknown' &&
        detail.macAddress !== '00:00:00:00:00:00'
      ) {
        // But exclude clearly irrelevant interface names
        const irrelevantPatterns = [
          /^rmnet\d+$/, // Mobile network interfaces
          /^umts_dm\d+$/, // UMTS data modem interfaces
          /^ip_vti\d+/, // VTI tunnel interfaces
          /^ip6_vti\d+/, // IPv6 VTI tunnel interfaces
          /^sit\d+/, // IPv6-in-IPv4 tunnel interfaces
          /^ip6tnl\d+/, // IPv6 tunnel interfaces
          /^tun\d+$/, // Generic tunnel interfaces
          /^tap\d+$/, // TAP interfaces
        ];

        // Exclude if name matches any irrelevant pattern
        if (irrelevantPatterns.some((pattern) => pattern.test(detail.name))) {
          return false;
        }

        return true;
      }

      // Exclude everything else (down interfaces with no MAC, tunnels, etc.)
      return false;
    });
  }

  /** ✅ Get detailed interface information including MAC addresses */
  static async getInterfaceDetails(
    systemType: string,
  ): Promise<InterfaceDetail[]> {
    if (process.platform === 'win32') {
      return this.getWindowsInterfaceDetails();
    }
    switch (systemType) {
      case 'termux':
        return this.getTermuxInterfaceDetails();
      case 'raspberry-pi':
      case 'linux':
        return this.getLinuxInterfaceDetails();
      default:
        return NetworkInterfacesUtil.getDefaultInterfaceDetails();
    }
  }

  /** ✅ Get Linux interface details with MAC addresses */
  private static async getLinuxInterfaceDetails(): Promise<InterfaceDetail[]> {
    const details: InterfaceDetail[] = [];

    try {
      // Get all network interfaces
      const interfaces = (await this.execCommand('ls /sys/class/net', 2000))
        .trim()
        .split('\n');

      for (const interfaceName of interfaces.slice(
        0,
        NetworkInterfacesUtil.MAX_INTERFACES,
      )) {
        try {
          const detail: InterfaceDetail = {
            name: interfaceName,
            macAddress: 'Unknown',
            state: 'unknown',
            type: 'unknown',
          };

          // Get MAC address
          try {
            const macAddress = (
              await this.execCommand(
                `cat /sys/class/net/${interfaceName}/address`,
                1000,
              )
            ).trim();
            if (macAddress && macAddress !== '00:00:00:00:00:00') {
              detail.macAddress = macAddress.toUpperCase();
            }
          } catch {
            // MAC address not available for this interface
          }

          // Get IP address using ip command
          try {
            const ipOutput = await this.execCommand(
              `ip -4 addr show ${interfaceName}`,
              1000,
            );
            const ipMatch = ipOutput.match(/inet\s+([0-9.]+)/);
            if (ipMatch && ipMatch[1]) {
              detail.ipAddress = ipMatch[1];
            }
          } catch {
            // IP address not available
          }

          // Get interface state
          try {
            const operstate = (
              await this.execCommand(
                `cat /sys/class/net/${interfaceName}/operstate`,
                1000,
              )
            )
              .trim()
              .toLowerCase();
            detail.state =
              operstate === 'up'
                ? 'up'
                : operstate === 'down'
                  ? 'down'
                  : 'unknown';
          } catch {
            detail.state = 'unknown';
          }

          // Determine interface type
          detail.type =
            NetworkInterfacesUtil.determineInterfaceType(interfaceName);

          // Get IP address for this interface
          try {
            const ipOutput = (
              await this.execCommand(
                `ip -4 addr show ${interfaceName} | grep inet | head -1 | awk '{print $2}' | cut -d/ -f1`,
                1000,
              )
            ).trim();
            if (ipOutput && ipOutput !== '') {
              detail.ipAddress = ipOutput;
            }
          } catch {
            // No IP address found for this interface
          }

          details.push(detail);
        } catch (error) {
          // Skip interfaces that can't be read
        }
      }
    } catch (error) {
      // Failed to get Linux interface details
    }

    return details;
  }

  /** ✅ Get Termux interface details with MAC addresses */
  private static async getTermuxInterfaceDetails(): Promise<InterfaceDetail[]> {
    const details: InterfaceDetail[] = [];

    try {
      // Primary method: Use 'ip link show' for better MAC address detection
      try {
        const ipLinkOutput = await this.execCommand('ip link show', 3000);

        // Parse ip link show output
        const lines = ipLinkOutput.split('\n');
        let currentInterface: InterfaceDetail | null = null;

        for (const line of lines) {
          const trimmed = line.trim();

          // Look for interface declaration line (e.g., "21: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP>")
          const interfaceMatch = trimmed.match(/^\d+:\s+([^:]+):\s+<([^>]+)>/);
          if (interfaceMatch) {
            // Save previous interface if it exists
            if (currentInterface && currentInterface.name !== 'lo') {
              details.push(currentInterface);
            }

            const interfaceName = interfaceMatch[1].trim();
            const flags = interfaceMatch[2];

            // Skip loopback interface
            if (interfaceName === 'lo') {
              currentInterface = null;
              continue;
            }

            currentInterface = {
              name: interfaceName,
              macAddress: 'Unknown',
              state: flags.includes('UP') ? 'up' : 'down',
              type: NetworkInterfacesUtil.determineInterfaceType(interfaceName),
            };
          }

          // Look for MAC address line (e.g., "link/ether 70:19:88:87:ff:d5 brd ff:ff:ff:ff:ff:ff")
          const macMatch = trimmed.match(/link\/ether\s+([a-fA-F0-9:]{17})/);
          if (macMatch && currentInterface) {
            currentInterface.macAddress = macMatch[1].toUpperCase();
          }
        }

        // Don't forget the last interface
        if (currentInterface && currentInterface.name !== 'lo') {
          details.push(currentInterface);
        }

        // Now get IP addresses for all detected interfaces using 'ip addr show'
        if (details.length > 0) {
          try {
            const ipAddrOutput = await this.execCommand('ip addr show', 3000);

            // Parse IP addresses for each interface
            for (const detail of details) {
              const interfaceRegex = new RegExp(
                `^\\d+:\\s+${detail.name}:.*?(?=^\\d+:|$)`,
                'ms',
              );
              const interfaceSection = ipAddrOutput.match(interfaceRegex);

              if (interfaceSection) {
                // Look for inet (IPv4) address
                const ipMatch = interfaceSection[0].match(/inet\s+([0-9.]+)/);
                if (ipMatch) {
                  detail.ipAddress = ipMatch[1];
                }
              }
            }
          } catch (ipAddrError) {
            // IP addresses not available, continue without them
          }
        }
      } catch (ipLinkError) {
        // ip link show failed, try ifconfig fallback

        // Fallback: Try ifconfig if ip link fails
        try {
          const ifconfigOutput = await this.execCommand(
            'ifconfig 2>/dev/null',
            3000,
          );
          const sections = ifconfigOutput.split(/\n\n+/);

          for (const section of sections) {
            if (section.includes('lo:') || section.includes('lo ')) continue; // Skip loopback

            const detail: InterfaceDetail = {
              name: 'Unknown',
              macAddress: 'Unknown',
              state: 'unknown',
              type: 'unknown',
            };

            // Extract interface name
            const interfaceMatch = section.match(/^([a-zA-Z0-9]+)[\s:]/);
            if (interfaceMatch) {
              detail.name = interfaceMatch[1];
            }

            // Extract MAC address (HWaddr or ether)
            const macMatch = section.match(
              /(?:HWaddr|ether)\s+([a-fA-F0-9:]{17})/,
            );
            if (macMatch) {
              detail.macAddress = macMatch[1].toUpperCase();
            }

            // Check if interface is up
            if (section.includes('UP') || section.includes('RUNNING')) {
              detail.state = 'up';
            } else if (section.includes('DOWN')) {
              detail.state = 'down';
            }

            // Determine interface type
            if (detail.name !== 'Unknown') {
              detail.type = NetworkInterfacesUtil.determineInterfaceType(
                detail.name,
              );
            }

            // Extract IP address from the same ifconfig section
            const ipMatch = section.match(/inet\s+(?:addr:)?([0-9.]+)/);
            if (ipMatch) {
              detail.ipAddress = ipMatch[1];
            }

            if (detail.name !== 'Unknown') {
              details.push(detail);
            }
          }
        } catch (ifconfigError) {
          // ifconfig fallback also failed in Termux
        }
      }

      // If we have WiFi info and no proper MAC addresses were found, try Termux WiFi API
      if (details.some((d) => d.type === 'wifi')) {
        try {
          const wifiInfo = JSON.parse(
            await this.execCommand('termux-wifi-connectioninfo', 3000),
          ) as { bssid?: string };

          if (wifiInfo?.bssid) {
            // Find wifi interface and update MAC if needed
            const wifiInterface = details.find((d) => d.type === 'wifi');
            if (wifiInterface && wifiInterface.macAddress === 'Unknown') {
              // Note: BSSID is the router's MAC, not the device's MAC
              // But we can use it as additional info
              wifiInterface.macAddress = wifiInfo.bssid.toUpperCase();
            }
          }
        } catch (apiError) {
          // Termux WiFi API not available
        }
      }
    } catch (error) {
      // Failed to get Termux interface details
    }

    return details;
  }

  /** ✅ Get Windows interface details with MAC addresses */
  static async getWindowsInterfaceDetails(): Promise<InterfaceDetail[]> {
    const details: InterfaceDetail[] = [];

    try {
      const output = (
        await this.execCommand(
          'powershell -Command "Get-NetIPConfiguration | ConvertTo-Json -Compress"',
          5000,
        )
      ).trim();

      if (!output) {
        return details;
      }

      const data = JSON.parse(output);
      const entries = Array.isArray(data) ? data : [data];

      for (const entry of entries.slice(
        0,
        NetworkInterfacesUtil.MAX_INTERFACES,
      )) {
        const name = entry?.InterfaceAlias || 'Unknown';
        const macAddress = entry?.NetAdapter?.MacAddress || 'Unknown';
        const ipAddress = entry?.IPv4Address?.[0]?.IPAddress;
        const status = entry?.NetAdapter?.Status || 'Unknown';

        details.push({
          name,
          macAddress: macAddress || 'Unknown',
          ipAddress,
          state:
            status.toLowerCase() === 'up'
              ? 'up'
              : status.toLowerCase() === 'down'
                ? 'down'
                : 'unknown',
          type: NetworkInterfacesUtil.determineInterfaceType(name),
        });
      }
    } catch {
      return details;
    }

    return details;
  }

  /** ✅ Get default interface details (fallback) */
  private static getDefaultInterfaceDetails(): InterfaceDetail[] {
    return [
      {
        name: 'Unknown',
        macAddress: 'Unknown',
        state: 'unknown',
        type: 'unknown',
      },
    ];
  }

  /** ✅ Get primary MAC address from interface details */
  static getPrimaryMacAddress(
    interfaceDetails: InterfaceDetail[],
    primaryIp?: string,
  ): string {
    // If we have a primary IP, try to find the interface with that IP
    if (primaryIp && primaryIp !== 'Unknown') {
      const primaryInterface = interfaceDetails.find(
        (detail) =>
          detail.ipAddress === primaryIp &&
          detail.macAddress !== 'Unknown' &&
          detail.macAddress !== '00:00:00:00:00:00',
      );
      if (primaryInterface) {
        return primaryInterface.macAddress;
      }
    }

    // Fallback: Find first active interface with a valid MAC
    const activeInterface = interfaceDetails.find(
      (detail) =>
        detail.state === 'up' &&
        detail.type !== 'loopback' &&
        detail.macAddress !== 'Unknown' &&
        detail.macAddress !== '00:00:00:00:00:00',
    );

    if (activeInterface) {
      return activeInterface.macAddress;
    }

    // Last fallback: Find first non-loopback interface with a valid MAC
    const validInterface = interfaceDetails.find(
      (detail) =>
        detail.type !== 'loopback' &&
        detail.macAddress !== 'Unknown' &&
        detail.macAddress !== '00:00:00:00:00:00',
    );

    return validInterface?.macAddress || 'Unknown';
  }

  /** ✅ Get DNS servers */
  static async getDnsServers(): Promise<string[]> {
    try {
      if (process.platform === 'win32') {
        return this.getWindowsDnsServers();
      }
      // Detect system type for appropriate DNS method
      let systemType = 'linux'; // default
      try {
        // Check if we're in Termux
        await this.execCommand('command -v termux-info', 1000);
        systemType = 'termux';
      } catch {
        // Not Termux, assume Linux
      }

      if (systemType === 'termux') {
        return this.getTermuxDnsServers();
      } else {
        return this.getLinuxDnsServers();
      }
    } catch {
      return ['Unknown'];
    }
  }

  /** ✅ Get DNS servers on Termux */
  private static async getTermuxDnsServers(): Promise<string[]> {
    const dnsServers: string[] = [];

    try {
      // Method 1: Try getprop for Android DNS settings
      try {
        const dns1 = (await this.execCommand('getprop net.dns1', 2000)).trim();
        const dns2 = (await this.execCommand('getprop net.dns2', 2000)).trim();

        if (dns1 && dns1 !== '' && !dns1.startsWith('127.')) {
          dnsServers.push(dns1);
        }
        if (dns2 && dns2 !== '' && !dns2.startsWith('127.')) {
          dnsServers.push(dns2);
        }
      } catch {
        // getprop might not be available
      }

      // Method 2: Try to read from /system/etc/resolv.conf (Android)
      if (dnsServers.length === 0) {
        try {
          const resolveOutput = await this.execCommand(
            'cat /system/etc/resolv.conf',
            2000,
          );

          const lines = resolveOutput.split('\n');
          for (const line of lines) {
            if (line.startsWith('nameserver ')) {
              const server = line.split(' ')[1];
              if (server && !server.startsWith('127.')) {
                dnsServers.push(server);
              }
            }
          }
        } catch {
          // /system/etc/resolv.conf might not exist
        }
      }

      // Method 3: Try nslookup to detect working DNS
      if (dnsServers.length === 0) {
        try {
          // Common public DNS servers to test
          const testDns = ['8.8.8.8', '1.1.1.1', '9.9.9.9'];
          for (const dns of testDns) {
            try {
              await this.execCommand(`nslookup google.com ${dns}`, 3000);
              dnsServers.push(dns);
              break; // Use first working DNS
            } catch {
              // This DNS doesn't work, try next
            }
          }
        } catch {
          // nslookup not available
        }
      }

      // Fallback: Common public DNS
      if (dnsServers.length === 0) {
        dnsServers.push('8.8.8.8', '1.1.1.1');
      }
    } catch (error) {
      // Failed to get Termux DNS servers
    }

    return dnsServers.length > 0 ? dnsServers : ['Unknown'];
  }

  /** ✅ Get DNS servers on Linux */
  private static async getLinuxDnsServers(): Promise<string[]> {
    try {
      const dnsOutput = await this.execCommand('cat /etc/resolv.conf', 2000);

      const dnsServers: string[] = [];
      const lines = dnsOutput.split('\n');

      for (const line of lines) {
        if (line.startsWith('nameserver ')) {
          const server = line.split(' ')[1];
          if (server && !server.startsWith('127.')) {
            dnsServers.push(server);
          }
        }
      }

      return dnsServers.length > 0 ? dnsServers : ['Unknown'];
    } catch {
      return ['Unknown'];
    }
  }

  /** ✅ Get DNS servers on Windows */
  private static async getWindowsDnsServers(): Promise<string[]> {
    try {
      const output = (
        await this.execCommand(
          'powershell -Command "Get-DnsClientServerAddress -AddressFamily IPv4 | Select-Object -ExpandProperty ServerAddresses | ConvertTo-Json -Compress"',
          5000,
        )
      ).trim();

      if (!output) {
        return ['Unknown'];
      }

      const data = JSON.parse(output);
      const servers = Array.isArray(data) ? data : [data];
      const cleaned = servers.filter(
        (s) => typeof s === 'string' && !s.startsWith('127.'),
      );
      return cleaned.length > 0 ? cleaned : ['Unknown'];
    } catch {
      return ['Unknown'];
    }
  }

  /** ✅ Determine interface type based on name */
  private static determineInterfaceType(
    interfaceName: string,
  ): 'ethernet' | 'wifi' | 'loopback' | 'unknown' {
    const name = interfaceName.toLowerCase();

    if (name.includes('lo') || name === 'loopback') {
      return 'loopback';
    } else if (
      name.includes('wlan') ||
      name.includes('wifi') ||
      name.includes('wi-fi') ||
      name.includes('wlp')
    ) {
      return 'wifi';
    } else if (
      name.includes('eth') ||
      name.includes('ethernet') ||
      name.includes('enp') ||
      name.includes('eno') ||
      name.includes('ens')
    ) {
      return 'ethernet';
    } else {
      return 'unknown';
    }
  }
}
