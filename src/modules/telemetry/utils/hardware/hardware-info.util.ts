import * as os from 'os';
import { execCommand as execCommandUtil } from '../../../../shared/utils/exec-command.util';
import * as fs from 'fs';
import * as path from 'path';
import { MemoryInfoUtil } from './memory-info.util';
import { StorageInfoUtil } from './storage-info.util';
import { fileExists as fileExistsUtil } from '../../../../shared/utils/file-exists.util';
import { isSuAvailable } from '../../../../shared/utils/su-check.util';
import { CpuTemperatureUtil } from './cpu-temperature.util';
import { DeviceBrandModelUtil } from './device-brand-model.util';

export class HardwareInfoUtil {
  private static readonly VCGENCMD_PATH = path.join(
    process.cwd(),
    'apps',
    'vcgencmd',
    'vcgencmd',
  );

  private static staticInfoCache: {
    systemType: string;
    data: Record<string, unknown>;
    timestamp: number;
  } | null = null;
  // Static hardware facts (brand/model/cores/root status) change rarely;
  // volatile fields (memory, storage, uptime, temperature) stay fresh.
  private static readonly STATIC_INFO_TTL = 600000; // 10 minutes
  private static lastTemperatureLogAt?: number;
  private static readonly TEMPERATURE_LOG_TTL = 30000; // 30 seconds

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

  private static async readDir(dirPath: string): Promise<string[]> {
    return await fs.promises.readdir(dirPath);
  }

  /** ✅ Get full hardware info with enhanced detection */
  static async getDeviceInfo(
    systemType: string,
    logger?: (message: string, level: string, category: string) => void,
  ): Promise<any> {
    const log = logger || (() => {});

    const now = Date.now();
    let staticInfo =
      this.staticInfoCache &&
      this.staticInfoCache.systemType === systemType &&
      now - this.staticInfoCache.timestamp < this.STATIC_INFO_TTL
        ? this.staticInfoCache.data
        : null;

    if (!staticInfo) {
      staticInfo = await this.collectStaticDeviceInfo(systemType, log);
      this.staticInfoCache = {
        systemType,
        data: staticInfo,
        timestamp: Date.now(),
      };
    }

    // Volatile fields: cheap /proc reads + the temperature probe.
    return {
      ...staticInfo,
      totalMemory: MemoryInfoUtil.getTotalMemory(),
      freeMemory: MemoryInfoUtil.getFreeMemory(),
      totalStorage: StorageInfoUtil.getTotalStorage(),
      freeStorage: StorageInfoUtil.getFreeStorage(),
      systemUptime: await this.getSystemUptime(systemType),
      cpuTemperature: await CpuTemperatureUtil.getCpuTemperature(
        systemType,
        logger,
      ),
    };
  }

  /**
   * Static hardware facts, cached for STATIC_INFO_TTL: expensive probes
   * (lshw, brand/model files, su/adb checks) run at most every 10 minutes
   * instead of on every telemetry tick.
   */
  private static async collectStaticDeviceInfo(
    systemType: string,
    log: (message: string, level: string, category: string) => void,
  ): Promise<Record<string, unknown>> {
    if (systemType !== 'termux') {
      const enhancedInfo = await this.getEnhancedDeviceInfo(systemType, log);
      if (enhancedInfo.hardwareDetectionMethod === 'lshw') {
        const {
          totalMemory: _tm,
          freeMemory: _fm,
          totalStorage: _ts,
          freeStorage: _fs,
          systemUptime: _su,
          cpuTemperature: _ct,
          ...staticRest
        } = enhancedInfo;
        return staticRest;
      }
    }

    return {
      hwBrand: await DeviceBrandModelUtil.getBrand(systemType),
      hwModel: await DeviceBrandModelUtil.getModel(systemType),
      architecture: this.getArchitecture(),
      os: await this.getOsVersion(),
      cpuCount: await this.getCpuCount(),
      cpuModel: await this.getCpuThreads(),
      adbEnabled: await this.isAdbEnabled(systemType),
      suAvailable: await isSuAvailable(systemType),
      hardwareDetectionMethod: 'basic',
    };
  }

  /** ✅ Get enhanced hardware info using lshw */
  static async getEnhancedDeviceInfo(
    systemType: string,
    logger: (message: string, level: string, category: string) => void,
  ): Promise<any> {
    const log = logger;

    try {
      log(
        'Attempting to get enhanced hardware info using lshw...',
        'DEBUG',
        'hardware',
      );

      // Check if lshw is available
      await this.execCommand('command -v lshw > /dev/null 2>&1');

      const lshwOutput = await this.execCommand(
        'lshw -short -quiet 2>/dev/null',
        10000,
      );

      const enhancedInfo = this.parseLshwOutput(lshwOutput, log);

      // Get basic info for fallback values
      const totalMemory = MemoryInfoUtil.getTotalMemory();
      const freeMemory = MemoryInfoUtil.getFreeMemory();
      const totalStorage = StorageInfoUtil.getTotalStorage();
      const freeStorage = StorageInfoUtil.getFreeStorage();

      // Merge with basic info, preferring lshw data
      return {
        hwBrand:
          enhancedInfo.hwBrand ||
          (await DeviceBrandModelUtil.getBrand(systemType)),
        hwModel:
          enhancedInfo.hwModel ||
          (await DeviceBrandModelUtil.getModel(systemType)),
        detailedCpuModel: enhancedInfo.detailedCpuModel,
        detailedSystemInfo: enhancedInfo.systemDescription,
        primaryStorage: enhancedInfo.primaryStorage,
        graphicsCard: enhancedInfo.graphicsCard,
        networkController: enhancedInfo.networkController,
        memoryDescription: enhancedInfo.memoryDescription,
        architecture: this.getArchitecture(),
        os: await this.getOsVersion(),
        cpuCount: await this.getCpuCount(),
        cpuModel: await this.getCpuThreads(),
        cpuTemperature: await CpuTemperatureUtil.getCpuTemperature(
          systemType,
          logger,
        ),
        systemUptime: await this.getSystemUptime(systemType),
        totalMemory: enhancedInfo.detailedTotalMemory || totalMemory,
        freeMemory: freeMemory,
        totalStorage: totalStorage,
        freeStorage: freeStorage,
        adbEnabled: await this.isAdbEnabled(systemType),
        suAvailable: await isSuAvailable(systemType),
        hardwareDetectionMethod: 'lshw',
      };
    } catch (error) {
      const now = Date.now();
      if (
        !this.lastTemperatureLogAt ||
        now - this.lastTemperatureLogAt > this.TEMPERATURE_LOG_TTL
      ) {
        log(
          `lshw not available or failed, using basic detection: ${error instanceof Error ? error.message : String(error)}`,
          'WARN',
          'hardware',
        );
        this.lastTemperatureLogAt = now;
      }
      return {
        hardwareDetectionMethod: 'basic',
      };
    }
  }

  /** ✅ Parse lshw output for enhanced hardware info */
  private static parseLshwOutput(
    lshwOutput: string,
    log: (message: string, level: string, category: string) => void,
  ): any {
    const lines = lshwOutput.split('\n');
    const hwInfo: any = {};

    log(`Parsing lshw output with ${lines.length} lines`, 'DEBUG', 'hardware');

    lines.forEach((line) => {
      const trimmedLine = line.trim();

      // System info (motherboard/laptop model)
      if (trimmedLine.includes('system') && !hwInfo.hwModel) {
        const systemMatch = trimmedLine.match(/system\s+(.+)/);
        if (systemMatch && systemMatch[1]) {
          const systemInfo = systemMatch[1].trim();
          hwInfo.systemDescription = systemInfo;

          // Extract brand and model from system string
          if (systemInfo.includes('LENOVO')) {
            hwInfo.hwBrand = 'Lenovo';
            // Extract model number (20EGS01T08 from "20EGS01T08 (LENOVO_MT_20EG)")
            const modelMatch = systemInfo.match(/^([A-Z0-9]+)/);
            if (modelMatch) {
              hwInfo.hwModel = modelMatch[1];
            } else {
              hwInfo.hwModel = systemInfo
                .replace(/LENOVO[_\s]*MT[_\s]*/, '')
                .replace(/[()]/g, '')
                .trim();
            }
          } else if (systemInfo.includes('DELL')) {
            hwInfo.hwBrand = 'Dell';
            hwInfo.hwModel = systemInfo.replace('DELL', '').trim();
          } else if (systemInfo.includes('HP')) {
            hwInfo.hwBrand = 'HP';
            hwInfo.hwModel = systemInfo.replace('HP', '').trim();
          } else {
            // Try to extract brand from first word
            const parts = systemInfo
              .split(/[\s_()]+/)
              .filter((p) => p.length > 0);
            if (parts.length > 1) {
              hwInfo.hwBrand = parts[0];
              hwInfo.hwModel = parts.slice(1).join(' ');
            } else {
              hwInfo.hwModel = systemInfo;
            }
          }

          log(
            `Detected system: Brand=${hwInfo.hwBrand}, Model=${hwInfo.hwModel}`,
            'DEBUG',
            'hardware',
          );
        }
      }

      // Processor info
      if (trimmedLine.includes('processor') && !hwInfo.detailedCpuModel) {
        const cpuMatch = trimmedLine.match(/processor\s+(.+)/);
        if (cpuMatch && cpuMatch[1]) {
          hwInfo.detailedCpuModel = cpuMatch[1].trim();
          log(
            `Detected processor: ${hwInfo.detailedCpuModel}`,
            'DEBUG',
            'hardware',
          );
        }
      }

      // Memory info - look for "System Memory"
      if (trimmedLine.includes('System Memory')) {
        const memoryMatch = trimmedLine.match(
          /(\d+(?:\.\d+)?)\s*(KiB|MiB|GiB|TiB)/,
        );
        if (memoryMatch) {
          const value = parseFloat(memoryMatch[1]);
          const unit = memoryMatch[2];

          // Convert to bytes
          let memoryBytes = value;
          switch (unit) {
            case 'KiB':
              memoryBytes *= 1024;
              break;
            case 'MiB':
              memoryBytes *= 1024 * 1024;
              break;
            case 'GiB':
              memoryBytes *= 1024 * 1024 * 1024;
              break;
            case 'TiB':
              memoryBytes *= 1024 * 1024 * 1024 * 1024;
              break;
          }

          hwInfo.detailedTotalMemory = Math.round(memoryBytes);
          hwInfo.memoryDescription = `${value} ${unit}`;
          log(
            `Detected memory: ${hwInfo.memoryDescription}`,
            'DEBUG',
            'hardware',
          );
        }
      }

      // Storage info (primary disk)
      if (
        trimmedLine.includes('/dev/sda') &&
        trimmedLine.includes('disk') &&
        !hwInfo.primaryStorage
      ) {
        const storageMatch = trimmedLine.match(/disk\s+(.+)/);
        if (storageMatch && storageMatch[1]) {
          hwInfo.primaryStorage = storageMatch[1].trim();
          log(
            `Detected primary storage: ${hwInfo.primaryStorage}`,
            'DEBUG',
            'hardware',
          );
        }
      }

      // Graphics info - look for display devices
      if (trimmedLine.includes('display') && !hwInfo.graphicsCard) {
        const gpuMatch = trimmedLine.match(/display\s+(.+)/);
        if (gpuMatch && gpuMatch[1]) {
          hwInfo.graphicsCard = gpuMatch[1].trim();
          log(`Detected graphics: ${hwInfo.graphicsCard}`, 'DEBUG', 'hardware');
        }
      }

      // Network info - look for network devices
      if (trimmedLine.includes('network') && !hwInfo.networkController) {
        const networkMatch = trimmedLine.match(/network\s+(.+)/);
        if (networkMatch && networkMatch[1]) {
          hwInfo.networkController = networkMatch[1].trim();
          log(
            `Detected network: ${hwInfo.networkController}`,
            'DEBUG',
            'hardware',
          );
        }
      }
    });

    return hwInfo;
  }

  /** ✅ Get system uptime in seconds */
  static async getSystemUptime(systemType: string): Promise<number> {
    try {
      // Method 1: Use Node.js os.uptime() (works on most systems)
      const nodeUptime = os.uptime();

      // For most systems, Node's os.uptime() is reliable
      if (nodeUptime > 0) {
        return Math.floor(nodeUptime);
      }

      // Method 2: For Termux/Linux, try using the 'uptime' command
      if (
        systemType === 'termux' ||
        systemType === 'linux' ||
        systemType === 'raspberry-pi'
      ) {
        // Get uptime in seconds from 'uptime -s' which returns the boot time
        const uptimeOutput = (await this.execCommand('uptime -p')).trim();

        // Parse "up X days, Y hours, Z minutes" format
        const days = uptimeOutput.match(/(\d+) day/);
        const hours = uptimeOutput.match(/(\d+) hour/);
        const minutes = uptimeOutput.match(/(\d+) minute/);

        let totalSeconds = 0;
        if (days) totalSeconds += parseInt(days[1]) * 86400;
        if (hours) totalSeconds += parseInt(hours[1]) * 3600;
        if (minutes) totalSeconds += parseInt(minutes[1]) * 60;

        if (totalSeconds > 0) {
          return totalSeconds;
        }
      }

      // Method 3: For Linux/RPi, try reading /proc/uptime
      if (await this.fileExists('/proc/uptime')) {
        const uptimeContent = (await this.readFile('/proc/uptime')).split(
          ' ',
        )[0];
        const uptime = parseFloat(uptimeContent);
        if (!isNaN(uptime)) {
          return Math.floor(uptime);
        }
      }

      // If all methods fail, return Node's uptime or 0
      return Math.floor(nodeUptime) || 0;
    } catch (error) {
      console.error(
        `❌ Failed to get system uptime: ${error instanceof Error ? error.message : String(error)}`,
      );
      // Fallback to Node.js uptime
      return Math.floor(os.uptime()) || 0;
    }
  }

  /** ✅ Get hardware brand */
  static getArchitecture(): string {
    return os.arch();
  }

  /** ✅ Get OS version */
  static async getOsVersion(): Promise<string> {
    try {
      if (process.platform === 'win32') {
        const output = (
          await this.execCommand(
            'powershell -Command "Get-CimInstance -ClassName Win32_OperatingSystem | Select-Object -First 1 | ConvertTo-Json -Compress"',
            5000,
          )
        ).trim();
        if (output) {
          const data = JSON.parse(output);
          const caption = data.Caption || 'Windows';
          const version = data.Version || '';
          const build = data.BuildNumber ? `Build ${data.BuildNumber}` : '';
          return [caption, version, build].filter(Boolean).join(' ');
        }
      }
      if (process.env.TERMUX_VERSION) {
        // We're in Termux, get Android version
        const releaseVer = await this.runCommandWithSuFallback(
          'getprop ro.build.version.release',
        );
        const sdkVer = await this.runCommandWithSuFallback(
          'getprop ro.build.version.sdk',
        );
        return `Android ${releaseVer} (API ${sdkVer})`;
      }

      // Check for /etc/os-release first (Linux/RPi)
      if (await this.fileExists('/etc/os-release')) {
        const osRelease = await this.readFile('/etc/os-release');
        const prettyName = osRelease
          .split('\n')
          .find((line) => line.startsWith('PRETTY_NAME='))
          ?.split('=')[1]
          ?.replace(/"/g, '');

        if (prettyName) {
          return prettyName;
        }
      }

      // Fallback to os.version()
      return os.version();
    } catch {
      return 'Unknown';
    }
  }

  /** ✅ Get CPU core count */
  static async getCpuCount(): Promise<number> {
    try {
      if (process.platform === 'win32') {
        return os.cpus().length;
      }
      return parseInt(
        (
          await this.execCommand("lscpu | grep '^CPU(s):' | awk '{print $2}'")
        ).trim(),
      );
    } catch {
      return os.cpus().length;
    }
  }

  /** ✅ Get CPU thread details (using `lscpu`) */
  static async getCpuThreads(): Promise<Array<any>> {
    try {
      if (process.platform === 'win32') {
        return os.cpus().map((cpu, index) => ({
          model: cpu.model || `CPU ${index}`,
          coreId: index,
          maxMHz: cpu.speed || 0,
          minMHz: Math.floor((cpu.speed || 0) * 0.3),
          hashrate: 0,
        }));
      }
      // Get raw lscpu output
      const output = (await this.execCommand('lscpu')).split('\n');
      const threadList: any[] = [];

      // Try to get CPU details with better parsing
      const modelNames = output
        .filter((line) => line.includes('Model name'))
        .map((line) => line.split(':')[1]?.trim())
        .filter(Boolean);

      const maxMHzList = output
        .filter((line) => line.includes('CPU max MHz'))
        .map((line) => parseFloat(line.split(':')[1]?.trim() || '0'));

      const minMHzList = output
        .filter((line) => line.includes('CPU min MHz'))
        .map((line) => parseFloat(line.split(':')[1]?.trim() || '0'));

      // Get total CPU count
      const cores = parseInt(
        output
          .find((l) => l.includes('CPU(s):'))
          ?.split(':')[1]
          ?.trim() || os.cpus().length.toString(),
      );

      // If we have a heterogeneous CPU (like big.LITTLE)
      if (modelNames.length > 1) {
        const coresPerType = Math.floor(cores / modelNames.length);
        modelNames.forEach((model, typeIndex) => {
          for (let i = 0; i < coresPerType; i++) {
            threadList.push({
              model: model,
              coreId: typeIndex * coresPerType + i,
              maxMHz: maxMHzList[typeIndex] || 0,
              minMHz: minMHzList[typeIndex] || 0,
              hashrate: 0, // Will be updated with actual mining data
            });
          }
        });
      } else {
        // Single CPU type
        const model =
          modelNames[0] || this.extractTextValue(output, 'Model name');
        const maxMHz =
          maxMHzList[0] || this.extractValue(output, 'CPU max MHz');
        const minMHz =
          minMHzList[0] || this.extractValue(output, 'CPU min MHz');

        for (let i = 0; i < cores; i++) {
          threadList.push({
            model: model || `CPU ${i}`,
            coreId: i,
            maxMHz: maxMHz || 0,
            minMHz: minMHz || 0,
            hashrate: 0, // Will be updated with actual mining data
          });
        }
      }

      return threadList;
    } catch (error) {
      console.error('Failed to get CPU threads:', error);

      // Fallback to basic CPU info
      return os.cpus().map((cpu, index) => ({
        model: cpu.model || `CPU ${index}`,
        coreId: index,
        maxMHz: cpu.speed || 0,
        minMHz: Math.floor((cpu.speed || 0) * 0.3),
        hashrate: 0,
      }));
    }
  }

  /** ✅ Extract text value from lscpu output */
  private static extractTextValue(output: string[], key: string): string {
    try {
      const line = output.find((l) => l.trim().startsWith(key + ':'));
      return line ? line.split(':')[1].trim() : '';
    } catch {
      return '';
    }
  }

  /** ✅ Extract numeric value from lscpu output */
  private static extractValue(output: string[], key: string): number {
    try {
      const line = output.find((l) => l.trim().startsWith(key + ':'));
      if (!line) return 0;
      const value = line.split(':')[1].trim();
      return parseFloat(value) || 0;
    } catch {
      return 0;
    }
  }

  /** ✅ Get CPU Temperature Based on OS */
  static async isAdbEnabled(systemType: string): Promise<boolean> {
    if (systemType !== 'termux') return false;
    try {
      const adbOutput = await this.execCommand('adb devices');
      const devices = adbOutput
        .split('\n')
        .slice(1) // Skip the "List of devices attached" header
        .filter((line) => line.trim().length > 0)
        .map((line) => line.trim().split('\t')[0]);

      return devices.length > 0;
    } catch {
      // If adb command fails, it means ADB is not available
      // Note: This method doesn't have access to logger, but ADB status is not critical
      return false;
    }
  }

  /** ✅ Check if SU (root) is available */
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
}
