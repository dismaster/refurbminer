import { execCommand as execCommandUtil } from '../../../../shared/utils/exec-command.util';
import * as fs from 'fs';
import * as os from 'os';
import { fileExists as fileExistsUtil } from '../../../../shared/utils/file-exists.util';

/**
 * Device brand/model detection (G1c extraction from HardwareInfoUtil):
 * device-tree, DMI, Radxa and getprop-based sources.
 */
export class DeviceBrandModelUtil {
  private static execCommand(
    command: string,
    timeout?: number,
  ): Promise<string> {
    return execCommandUtil(command, { timeout });
  }

  private static async fileExists(filePath: string): Promise<boolean> {
    return fileExistsUtil(filePath);
  }

  private static async readFile(filePath: string): Promise<string> {
    return await fs.promises.readFile(filePath, 'utf8');
  }

  private static async readFileTrim(filePath: string): Promise<string> {
    const data = await fs.promises.readFile(filePath, 'utf8');
    return data.trim();
  }

  /** ✅ Run a command with fallback to `su` in Termux */
  private static async runCommandWithSuFallback(
    command: string,
  ): Promise<string> {
    try {
      return (await this.execCommand(command)).trim();
    } catch {
      try {
        return (await this.execCommand(`su -c "${command}"`)).trim();
      } catch {
        return 'Unknown';
      }
    }
  }

  static async getBrand(systemType: string): Promise<string> {
    try {
      if (process.platform === 'win32') {
        const output = (
          await this.execCommand(
            'powershell -Command "Get-CimInstance -ClassName Win32_ComputerSystem | Select-Object -First 1 -ExpandProperty Manufacturer"',
            5000,
          )
        ).trim();
        return output || 'Unknown';
      }
      if (systemType === 'termux') {
        return await this.runCommandWithSuFallback('getprop ro.product.brand');
      }

      // Enhanced Allwinner/Radxa detection using device-tree compatible
      if (await this.fileExists('/proc/device-tree/compatible')) {
        try {
          const compatibleData = await this.readFile(
            '/proc/device-tree/compatible',
          );
          const compatibleEntries = compatibleData
            .split('\0')
            .filter((entry) => entry.length > 0);

          for (const entry of compatibleEntries) {
            if (entry.includes('allwinner')) {
              // Check if it's a Radxa device with Allwinner chip
              if (await this.fileExists('/proc/device-tree/model')) {
                const modelData = await this.readFileTrim(
                  '/proc/device-tree/model',
                );
                // For Radxa devices, even with Allwinner chips, we want to identify as Radxa
                if (
                  process.env.HOSTNAME &&
                  process.env.HOSTNAME.includes('radxa')
                ) {
                  return 'Radxa';
                }
                // Check for sun55iw3 which indicates Allwinner H618 used in some Radxa boards
                if (modelData.includes('sun55iw3')) {
                  return 'Radxa'; // Radxa device with Allwinner H618
                }
              }
              return 'Allwinner';
            }
            if (entry.includes('rockchip')) {
              return 'Rockchip';
            }
            if (entry.includes('broadcom')) {
              return 'Broadcom';
            }
          }
        } catch (e) {
          // Continue with other detection methods if this fails
        }
      }

      // Enhanced Radxa and ARM board detection
      if (await this.fileExists('/sys/firmware/devicetree/base/model')) {
        const modelContent = (
          await this.readFileTrim('/sys/firmware/devicetree/base/model')
        ).replace(/\0/g, '');

        // Check for Radxa devices
        if (
          modelContent.toLowerCase().includes('radxa') ||
          modelContent.toLowerCase().includes('rock')
        ) {
          return 'Radxa';
        }

        // Check for Raspberry Pi
        if (modelContent.toLowerCase().includes('raspberry')) {
          return 'Raspberry Pi Foundation';
        }

        // Check for Orange Pi
        if (modelContent.toLowerCase().includes('orange')) {
          return 'Orange Pi';
        }

        // Check for other common ARM board manufacturers
        if (modelContent.toLowerCase().includes('rockchip')) {
          return 'Rockchip';
        }

        // For unknown SoC identifiers like SUN55IW3, try other detection methods
        if (modelContent.match(/^[A-Z0-9]+$/)) {
          // This looks like a SoC identifier, try alternative detection
          return await this.detectBrandFromSystem();
        }

        // Fallback to first word if it looks like a brand name
        const firstWord = modelContent.split(/\s+/)[0].trim();
        if (firstWord.length > 2 && !firstWord.match(/^[A-Z0-9]+$/)) {
          return firstWord;
        }
      }

      // Try alternative detection methods
      return await this.detectBrandFromSystem();
    } catch {
      return 'Unknown';
    }
  }

  /** ✅ Alternative brand detection from system files and commands */
  private static async detectBrandFromSystem(): Promise<string> {
    try {
      // Try DMI information (works on many x86 and some ARM systems)
      if (await this.fileExists('/sys/class/dmi/id/board_vendor')) {
        const vendor = await this.readFileTrim(
          '/sys/class/dmi/id/board_vendor',
        );
        if (
          vendor &&
          vendor !== 'To be filled by O.E.M.' &&
          vendor !== 'Unknown'
        ) {
          return vendor;
        }
      }

      // Try system vendor
      if (await this.fileExists('/sys/class/dmi/id/sys_vendor')) {
        const vendor = await this.readFileTrim('/sys/class/dmi/id/sys_vendor');
        if (
          vendor &&
          vendor !== 'To be filled by O.E.M.' &&
          vendor !== 'Unknown'
        ) {
          return vendor;
        }
      }

      // Try lsb_release as final fallback
      return (await this.execCommand('lsb_release -si')).trim();
    } catch {
      return 'Unknown';
    }
  }

  /** ✅ Get hardware model */
  static async getModel(systemType: string): Promise<string> {
    try {
      if (process.platform === 'win32') {
        const output = (
          await this.execCommand(
            'powershell -Command "Get-CimInstance -ClassName Win32_ComputerSystem | Select-Object -First 1 -ExpandProperty Model"',
            5000,
          )
        ).trim();
        return output || 'Unknown';
      }
      if (systemType === 'termux') {
        // Use hardware-specific properties first for more accurate detection
        // These are less likely to be affected by custom ROMs
        // Ordered by user-friendliness: shorter, cleaner names first
        const hardwareProperties = [
          'ro.boot.product.model',
          'ro.boot.em.model',
          'ril.product_code',
          'vendor.ril.product_code',
        ];

        // Try hardware-specific properties first
        for (const prop of hardwareProperties) {
          try {
            const model = await this.runCommandWithSuFallback(
              `getprop ${prop}`,
            );
            if (model && model !== '' && !model.includes('no such property')) {
              return model;
            }
          } catch {
            // Continue to next property
          }
        }

        // Fallback to standard properties if hardware-specific ones fail
        const standardProperties = [
          'ro.product.model',
          'ro.product.device',
          'ro.product.name',
        ];

        for (const prop of standardProperties) {
          try {
            const model = await this.runCommandWithSuFallback(
              `getprop ${prop}`,
            );
            if (model && model !== '') {
              return model;
            }
          } catch {
            // Continue to next property
          }
        }

        // Final fallback
        return 'Unknown Android Device';
      }

      // Enhanced Allwinner device model detection using device-tree compatible
      if (await this.fileExists('/proc/device-tree/compatible')) {
        try {
          const compatibleData = await this.readFile(
            '/proc/device-tree/compatible',
          );
          const compatibleEntries = compatibleData
            .split('\0')
            .filter((entry) => entry.length > 0);

          for (const entry of compatibleEntries) {
            if (entry.includes('allwinner')) {
              // Check the model file for specific SoC information
              if (await this.fileExists('/proc/device-tree/model')) {
                const modelData = await this.readFileTrim(
                  '/proc/device-tree/model',
                );

                // Map Allwinner SoC identifiers to proper model names
                if (modelData.includes('sun55iw3')) {
                  // H618 SoC - check for specific board
                  if (
                    process.env.HOSTNAME &&
                    process.env.HOSTNAME.includes('radxa')
                  ) {
                    return 'Cubie A5E'; // Radxa board with H618
                  }
                  return 'H618'; // Generic H618 board
                }

                // Check for other Allwinner SoCs
                if (entry.includes('sun50i')) {
                  return 'H6/H616 Series';
                }
                if (entry.includes('sun8i')) {
                  return 'H3/H5 Series';
                }

                // If we have a proper model name in the entry, use it
                const allwinnerMatch = entry.match(/allwinner,(.+)/);
                if (allwinnerMatch) {
                  const modelName = allwinnerMatch[1]
                    .replace(/-/g, ' ')
                    .toUpperCase();
                  return modelName;
                }
              }
            }
          }
        } catch (e) {
          // Continue with other detection methods if this fails
        }
      }

      // Enhanced ARM board model detection
      if (await this.fileExists('/sys/firmware/devicetree/base/model')) {
        const modelContent = (
          await this.readFileTrim('/sys/firmware/devicetree/base/model')
        ).replace(/\0/g, '');

        // For Radxa devices, try to extract the specific model
        if (
          modelContent.toLowerCase().includes('radxa') ||
          modelContent.toLowerCase().includes('rock')
        ) {
          // Try to get more specific model information from compatible string
          if (
            await this.fileExists('/sys/firmware/devicetree/base/compatible')
          ) {
            const compatible = (
              await this.readFileTrim(
                '/sys/firmware/devicetree/base/compatible',
              )
            ).replace(/\0/g, '');
            const compatibleParts = compatible.split(',');

            // Look for Radxa-specific identifiers
            for (const part of compatibleParts) {
              if (part.includes('radxa') || part.includes('rock')) {
                // Extract model from compatible string (e.g., "radxa,rock-5a" -> "Rock 5A")
                const modelMatch = part.match(/radxa,(.+)|rock.?(.+)/i);
                if (modelMatch) {
                  const model = (modelMatch[1] || modelMatch[2])
                    .replace(/-/g, ' ')
                    .replace(/\b\w/g, (l) => l.toUpperCase());
                  return model;
                }
              }
            }
          }

          // Fallback to parsing the model string directly
          if (modelContent.toLowerCase().includes('radxa')) {
            return modelContent;
          }

          // If we detect it's a Radxa but can't get specific model, try alternative detection
          return await this.detectRadxaModel();
        }

        // For other devices, clean up the model content
        if (modelContent && !modelContent.match(/^[A-Z0-9]+$/)) {
          return modelContent;
        }

        // If model content looks like SoC identifier, try alternative detection
        if (modelContent.match(/^[A-Z0-9]+$/)) {
          return await this.detectModelFromSystem();
        }
      }

      // Try alternative detection methods
      return await this.detectModelFromSystem();
    } catch {
      return 'Unknown';
    }
  }

  /** ✅ Detect Radxa model from system information */
  private static async detectRadxaModel(): Promise<string> {
    try {
      // Enhanced detection for Allwinner-based Radxa devices
      if (await this.fileExists('/proc/cpuinfo')) {
        const cpuInfo = await this.readFile('/proc/cpuinfo');

        // Look for CPU part information to identify specific ARM cores
        const cpuPartMatch = cpuInfo.match(/CPU part\s*:\s*0x([a-fA-F0-9]+)/);
        if (cpuPartMatch) {
          const cpuPart = cpuPartMatch[1].toLowerCase();
          // 0xd05 is Cortex-A55, commonly used in Allwinner H618 (Radxa Cubie A5E)
          if (cpuPart === 'd05') {
            // Check for sun55iw3 identifier which is specific to H618
            if (await this.fileExists('/proc/device-tree/model')) {
              const modelData = await this.readFileTrim(
                '/proc/device-tree/model',
              );
              if (modelData.includes('sun55iw3')) {
                return 'Cubie A5E'; // H618-based Radxa board
              }
            }

            // Check device-tree compatible for Allwinner confirmation
            if (await this.fileExists('/proc/device-tree/compatible')) {
              const compatibleData = await this.readFile(
                '/proc/device-tree/compatible',
              );
              if (compatibleData.includes('allwinner')) {
                return 'Cubie A5E'; // Allwinner H618 in Radxa device
              }
            }
          }
        }

        // Legacy hardware field check
        const hardwareMatch = cpuInfo.match(/Hardware\s*:\s*(.+)/i);
        if (hardwareMatch) {
          const hardware = hardwareMatch[1].trim();
          // Map common Radxa SoC identifiers to models
          if (hardware.includes('SUN55IW3')) {
            return 'Cubie A5E'; // Based on your telemetry data
          }
        }
      }

      // Try board name from DMI
      if (await this.fileExists('/sys/class/dmi/id/board_name')) {
        const boardName = await this.readFileTrim(
          '/sys/class/dmi/id/board_name',
        );
        if (boardName && boardName !== 'Unknown') {
          return boardName;
        }
      }

      return 'Unknown Radxa Model';
    } catch {
      return 'Unknown Radxa Model';
    }
  }

  /** ✅ Alternative model detection from system files */
  private static async detectModelFromSystem(): Promise<string> {
    try {
      // Try DMI product name
      if (await this.fileExists('/sys/class/dmi/id/product_name')) {
        const productName = await this.readFileTrim(
          '/sys/class/dmi/id/product_name',
        );
        if (
          productName &&
          productName !== 'To be filled by O.E.M.' &&
          productName !== 'Unknown'
        ) {
          return productName;
        }
      }

      // Try board name
      if (await this.fileExists('/sys/class/dmi/id/board_name')) {
        const boardName = await this.readFileTrim(
          '/sys/class/dmi/id/board_name',
        );
        if (
          boardName &&
          boardName !== 'To be filled by O.E.M.' &&
          boardName !== 'Unknown'
        ) {
          return boardName;
        }
      }

      // Final fallback to architecture
      return os.arch().toUpperCase();
    } catch {
      return 'Unknown';
    }
  }

  /** ✅ Get CPU architecture */
}
