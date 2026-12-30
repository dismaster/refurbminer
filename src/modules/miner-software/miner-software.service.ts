import { Injectable } from '@nestjs/common';
import { LoggingService } from '../logging/logging.service';
import { OsDetectionService } from '../device-monitoring/os-detection/os-detection.service';
import { ConfigService } from '../config/config.service';
import { exec } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { withTimeout } from '../../shared/utils/async-timeout.util';
import { fileExists as fileExistsUtil } from '../../shared/utils/file-exists.util';
import { promisify } from 'util';
import {
  MinerInfo,
  SystemCompatibility,
  MinerValidationResult,
  DownloadInfo,
} from './interfaces/miner-software.interface';

@Injectable()
export class MinerSoftwareService {
  private readonly supportedMiners = ['ccminer', 'xmrig'];
  private readonly appsDir = path.join(process.cwd(), 'apps');

  // Oink70 ccminer fork: VerusHash 2.3 support + fresh version string
  // (some pools block older miner-reported versions). Windows assets only.
  private static readonly OINK70_CCMINER_RELEASE =
    'https://github.com/Oink70/ccminer-verus/releases/latest/download';
  // monkins1010 upstream, kept as last-resort fallback (VerusHash 2.2 only)
  private static readonly MONKINS_CCMINER_ZIP =
    'https://github.com/monkins1010/ccminer/releases/latest/download/ccminer_CPU_3.8.3.zip';
  // zzpajk ccminer-ARM-percore: per-core tuned Verus miner, built on-device
  // in Termux (takes several minutes). VerusHash 2.2/2.3 auto-switch.
  private static readonly PERCORE_TERMUX_INSTALL =
    'https://raw.githubusercontent.com/zzpajk/ccminer-ARM-percore/main/tools/termux-install.sh';
  private static readonly PERCORE_REPO_DIR = `${process.env.HOME || '~'}/ccminer`;

  private readonly execAsync = promisify(exec);

  constructor(
    private readonly loggingService: LoggingService,
    private readonly osDetectionService: OsDetectionService,
    private readonly configService: ConfigService,
  ) {}

  private async execCommand(
    command: string,
    timeout?: number,
    maxBuffer: number = 10 * 1024 * 1024,
  ): Promise<string> {
    const { stdout } = await this.execAsync(command, {
      encoding: 'utf8',
      timeout,
      maxBuffer,
    });
    return stdout ?? '';
  }

  private getMinerExecutableName(minerName: string): string {
    return process.platform === 'win32' ? `${minerName}.exe` : minerName;
  }

  private async fileExists(filePath: string): Promise<boolean> {
    return fileExistsUtil(filePath);
  }

  private async isExecutable(filePath: string): Promise<boolean> {
    try {
      if (process.platform === 'win32') {
        return await this.fileExists(filePath);
      }
      await fs.promises.access(filePath, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  /**
   * Check CPU compatibility based on your installer logic
   */
  async checkCPUCompatibility(): Promise<SystemCompatibility> {
    const osType = this.osDetectionService.detectOS();

    let cpuFlags: string[] = [];
    let is64Bit = false;
    let hasAES = false;
    let hasPMULL = false;
    let isTermux = false;
    let hasRoot = false;

    try {
      // Check if running in Termux
      isTermux = process.env.PREFIX?.includes('termux') || false;

      // Check for root access
      if (isTermux) {
        try {
          await this.execCommand('command -v su');
          hasRoot = true;
        } catch {
          hasRoot = false;
        }
      } else {
        hasRoot = process.getuid ? process.getuid() === 0 : false;
      } // Get CPU information
      const cpuInfo = await this.execCommand(
        'lscpu 2>/dev/null || cat /proc/cpuinfo',
      );

      // Check for 64-bit support
      is64Bit =
        cpuInfo.includes('64-bit') ||
        cpuInfo.includes('x86_64') ||
        cpuInfo.includes('aarch64');

      // Extract CPU flags - multiple methods like in your installer
      if (cpuInfo.includes('Flags:')) {
        const flagsMatch = cpuInfo.match(/Flags:\s*(.+)/);
        if (flagsMatch) {
          cpuFlags = flagsMatch[1].split(/\s+/);
        }
      } else if (cpuInfo.includes('flags')) {
        const flagsMatch = cpuInfo.match(/flags\s*:\s*(.+)/);
        if (flagsMatch) {
          cpuFlags = flagsMatch[1].split(/\s+/);
        }
      } else if (cpuInfo.includes('Features')) {
        // ARM format
        const featuresMatch = cpuInfo.match(/Features\s*:\s*(.+)/);
        if (featuresMatch) {
          cpuFlags = featuresMatch[1].split(/\s+/);
        }
      }

      // Check for essential features
      hasAES = cpuFlags.some((flag) => flag.toLowerCase().includes('aes'));
      hasPMULL = cpuFlags.some(
        (flag) =>
          flag.toLowerCase().includes('pmull') ||
          flag.toLowerCase().includes('pclmul'),
      );
    } catch (error) {
      this.loggingService.log(
        `Error checking CPU compatibility: ${error.message}`,
        'ERROR',
        'miner-software',
      );
    }

    return {
      os: osType,
      architecture: process.arch,
      cpuFlags,
      hasAES,
      hasPMULL,
      is64Bit,
      isTermux,
      hasRoot,
    };
  }

  /**
   * Get miner information
   */
  async getMinerInfo(minerName: string): Promise<MinerInfo> {
    const minerPath = path.join(
      this.appsDir,
      minerName,
      this.getMinerExecutableName(minerName),
    );

    let version = 'unknown';
    let exists = false;
    let executable = false;
    let compatible = false;

    try {
      exists = await this.fileExists(minerPath);

      if (exists) {
        // Check if executable
        executable = await this.isExecutable(minerPath);

        // Try to get version
        try {
          const versionOutput = await this.execCommand(
            `${minerPath} --version 2>/dev/null || ${minerPath} --help 2>/dev/null`,
            5000,
          );

          if (minerName === 'ccminer') {
            const versionMatch = versionOutput.match(
              /ccminer\s+(\d+\.\d+\.\d+)/i,
            );
            version = versionMatch ? versionMatch[1] : 'unknown';
          } else if (minerName === 'xmrig') {
            const versionMatch = versionOutput.match(
              /XMRig\s+(\d+\.\d+\.\d+)/i,
            );
            version = versionMatch ? versionMatch[1] : 'unknown';
          }

          compatible = true;
        } catch (error) {
          this.loggingService.log(
            `Failed to get version for ${minerName}: ${error.message}`,
            'WARN',
            'miner-software',
          );
        }
      }
    } catch (error) {
      this.loggingService.log(
        `Error getting miner info for ${minerName}: ${error.message}`,
        'ERROR',
        'miner-software',
      );
    }

    return {
      name: minerName,
      version,
      path: minerPath,
      exists,
      executable,
      compatible,
    };
  }

  /**
   * Validate specific miner based on your installer logic
   */
  async validateMiner(minerName: string): Promise<MinerValidationResult> {
    const issues: string[] = [];
    const recommendations: string[] = [];

    if (!this.supportedMiners.includes(minerName)) {
      issues.push(`Unsupported miner: ${minerName}`);
      return { valid: false, issues, recommendations };
    }

    const compatibility = await withTimeout(
      this.checkCPUCompatibility(),
      15000,
      'CPU compatibility check timeout after 15 seconds',
    );
    const minerInfo = await this.getMinerInfo(minerName);

    // Check CPU compatibility
    if (!compatibility.is64Bit) {
      issues.push('CPU does not support 64-bit operations');
    }

    if (!compatibility.hasAES) {
      issues.push(
        'CPU does not support AES instructions (required for mining)',
      );
    }

    if (!compatibility.hasPMULL && minerName === 'ccminer') {
      recommendations.push(
        'CPU does not support PMULL/PCLMUL instructions (may impact performance)',
      );
    }

    // Check miner binary
    if (!minerInfo.exists) {
      issues.push(`Miner binary not found at ${minerInfo.path}`);
      recommendations.push(`Run installation for ${minerName}`);
    } else {
      if (!minerInfo.executable) {
        issues.push(`Miner binary is not executable`);
        if (process.platform !== 'win32') {
          recommendations.push(
            `Set executable permissions: chmod +x ${minerInfo.path}`,
          );
        }
      }

      if (!minerInfo.compatible) {
        issues.push(`Miner binary failed compatibility test`);
        recommendations.push(`Reinstall ${minerName} for your system`);
      }
    }

    return {
      valid: issues.length === 0,
      issues,
      recommendations,
    };
  }

  /**
   * Get download information based on your installer logic
   */
  getDownloadInfo(
    minerName: string,
    compatibility: SystemCompatibility,
  ): DownloadInfo | null {
    if (minerName === 'ccminer') {
      return this.getCcminerDownloadInfo(compatibility);
    } else if (minerName === 'xmrig') {
      return this.getXmrigDownloadInfo(compatibility);
    }

    return null;
  }

  /**
   * Get ccminer download info based on OS and architecture (from your installer)
   */
  private getCcminerDownloadInfo(
    compatibility: SystemCompatibility,
  ): DownloadInfo | null {
    const { os, architecture, isTermux } = compatibility;

    if (process.platform === 'win32') {
      if (architecture !== 'x64' && architecture !== 'x86_64') {
        return null;
      }
      // Oink70 fork (VerusHash 2.3); the app probes AVX2 first and falls back
      // to the monkins1010 zip if neither Oink70 asset works.
      return {
        url: `${MinerSoftwareService.OINK70_CCMINER_RELEASE}/ccminer_win-AVX2.exe`,
        filename: 'ccminer_win-AVX2.exe',
        needsExtraction: false,
      };
    }

    // Handle Termux specifically: per-core tuned build compiled on-device
    if (isTermux) {
      return {
        url: 'SOURCE_BUILD', // built on-device from zzpajk/ccminer-ARM-percore
        filename: 'ccminer',
        needsExtraction: false,
      };
    }

    // Handle different OS types based on your installer logic
    if (os === 'linux') {
      if (architecture === 'arm64' || architecture === 'aarch64') {
        // ARM64 Linux - pre-compiled per-CPU builds from Darktron
        return {
          url: 'https://raw.githubusercontent.com/Darktron/pre-compiled/generic/ccminer',
          filename: 'ccminer',
          needsExtraction: false,
        };
      } else if (architecture === 'x64' || architecture === 'x86_64') {
        return {
          url: 'https://raw.githubusercontent.com/Darktron/pre-compiled/generic/ccminer',
          filename: 'ccminer',
          needsExtraction: false,
        };
      }
    }

    // For other cases, recommend source build
    return {
      url: 'SOURCE_BUILD',
      filename: 'ccminer',
      needsExtraction: false,
    };
  }

  /**
   * Get xmrig download info (basic implementation for now)
   */
  private getXmrigDownloadInfo(
    compatibility: SystemCompatibility,
  ): DownloadInfo | null {
    const { os, architecture } = compatibility;

    if (process.platform === 'win32') {
      if (architecture === 'x64' || architecture === 'x86_64') {
        return {
          url: 'https://github.com/xmrig/xmrig/releases/download/v6.25.0/xmrig-6.25.0-windows-x64.zip',
          filename: 'xmrig-6.25.0-windows-x64.zip',
          needsExtraction: true,
        };
      }
      return null;
    }

    if (os === 'linux') {
      if (architecture === 'arm64' || architecture === 'aarch64') {
        return {
          url: 'https://github.com/xmrig/xmrig/releases/download/v6.22.3/xmrig-6.22.3-linux-static-arm64.tar.gz',
          filename: 'xmrig-6.22.3-linux-static-arm64.tar.gz',
          needsExtraction: true,
          extractCommand:
            'tar -xzf xmrig-6.22.3-linux-static-arm64.tar.gz --strip-components=1',
        };
      } else if (architecture === 'x64' || architecture === 'x86_64') {
        return {
          url: 'https://github.com/xmrig/xmrig/releases/download/v6.22.3/xmrig-6.22.3-linux-static-x64.tar.gz',
          filename: 'xmrig-6.22.3-linux-static-x64.tar.gz',
          needsExtraction: true,
          extractCommand:
            'tar -xzf xmrig-6.22.3-linux-static-x64.tar.gz --strip-components=1',
        };
      }
    }

    return null;
  }

  /**
   * Get all available miners status
   */
  async getAllMinersStatus(): Promise<
    Record<string, MinerInfo & { validation: MinerValidationResult }>
  > {
    const result: Record<
      string,
      MinerInfo & { validation: MinerValidationResult }
    > = {};

    for (const minerName of this.supportedMiners) {
      const info = await this.getMinerInfo(minerName);
      const validation = await withTimeout(
        this.validateMiner(minerName),
        10000,
        `Miner validation timeout for ${minerName} after 10 seconds`,
      );

      result[minerName] = {
        ...info,
        validation,
      };
    }

    return result;
  }

  /**
   * Ensure apps directory exists
   */
  private async ensureAppsDirectory(): Promise<void> {
    await fs.promises.mkdir(this.appsDir, { recursive: true });
  }

  /**
   * Set executable permissions for miner
   */
  async setExecutablePermissions(minerName: string): Promise<boolean> {
    try {
      const minerPath = path.join(
        this.appsDir,
        minerName,
        this.getMinerExecutableName(minerName),
      );

      if (await this.fileExists(minerPath)) {
        if (process.platform !== 'win32') {
          await this.execCommand(`chmod +x ${minerPath}`);
        }
        this.loggingService.log(
          `Set executable permissions for ${minerName}`,
          'INFO',
          'miner-software',
        );
        return true;
      }

      return false;
    } catch (error) {
      this.loggingService.log(
        `Failed to set executable permissions for ${minerName}: ${error.message}`,
        'ERROR',
        'miner-software',
      );
      return false;
    }
  }

  /**
   * Select optimal ccminer branch based on CPU architecture (from your installer logic)
   */
  async selectCcminerBranch(
    compatibility: SystemCompatibility,
  ): Promise<string> {
    try {
      // Get detailed CPU information
      const cpuInfo = await this.execCommand(
        'lscpu 2>/dev/null || cat /proc/cpuinfo',
      );

      // Extract CPU model and architecture
      let cpuModel = '';
      let cpuArch = compatibility.architecture;

      // Try to get CPU model from lscpu output
      const modelMatch = cpuInfo.match(/Model name\s*:\s*(.+)/);
      if (modelMatch) {
        cpuModel = modelMatch[1].trim();
      } else {
        // Fallback to /proc/cpuinfo format
        const procModelMatch = cpuInfo.match(/model name\s*:\s*(.+)/);
        if (procModelMatch) {
          cpuModel = procModelMatch[1].trim();
        }
      }

      // Try to get architecture from lscpu if available
      const archMatch = cpuInfo.match(/Architecture\s*:\s*(.+)/);
      if (archMatch) {
        cpuArch = archMatch[1].trim();
      }

      this.loggingService.log(
        `CPU model: ${cpuModel}, Architecture: ${cpuArch}`,
        'INFO',
        'miner-software',
      );

      let ccBranch = 'generic';

      // Parse complex CPU model names - prioritize Exynos custom cores first
      if (cpuModel.includes('exynos-m3')) {
        if (cpuModel.includes('A55')) {
          ccBranch = 'em3-a55';
          this.loggingService.log(
            'Detected Exynos M3 with Cortex-A55',
            'INFO',
            'miner-software',
          );
        } else {
          ccBranch = 'em3';
          this.loggingService.log(
            'Detected Exynos M3',
            'INFO',
            'miner-software',
          );
        }
      } else if (cpuModel.includes('exynos-m4')) {
        if (cpuModel.includes('A75') && cpuModel.includes('A55')) {
          ccBranch = 'em4-a75-a55';
          this.loggingService.log(
            'Detected Exynos M4 with Cortex-A75 and A55',
            'INFO',
            'miner-software',
          );
        } else {
          ccBranch = 'em4';
          this.loggingService.log(
            'Detected Exynos M4',
            'INFO',
            'miner-software',
          );
        }
      } else if (cpuModel.includes('exynos-m5')) {
        if (cpuModel.includes('A76') && cpuModel.includes('A55')) {
          ccBranch = 'em5-a76-a55';
          this.loggingService.log(
            'Detected Exynos M5 with Cortex-A76 and A55',
            'INFO',
            'miner-software',
          );
        } else {
          ccBranch = 'em5';
          this.loggingService.log(
            'Detected Exynos M5',
            'INFO',
            'miner-software',
          );
        }
      }
      // Prioritize combined CPU configurations first, then fallback to single core types
      else if (cpuModel.includes('A76') && cpuModel.includes('A55')) {
        ccBranch = 'a76-a55';
      } else if (cpuModel.includes('A75') && cpuModel.includes('A55')) {
        ccBranch = 'a75-a55';
      } else if (cpuModel.includes('A72') && cpuModel.includes('A53')) {
        ccBranch = 'a72-a53';
      } else if (cpuModel.includes('A73') && cpuModel.includes('A53')) {
        ccBranch = 'a73-a53';
      } else if (cpuModel.includes('A57') && cpuModel.includes('A53')) {
        ccBranch = 'a57-a53';
      } else if (
        cpuModel.includes('X1') &&
        cpuModel.includes('A78') &&
        cpuModel.includes('A55')
      ) {
        ccBranch = 'x1-a78-a55';
      }
      // Single-core architectures if no combinations match
      else if (cpuModel.includes('A35')) {
        ccBranch = 'a35';
      } else if (cpuModel.includes('A53')) {
        ccBranch = 'a53';
      } else if (cpuModel.includes('A55')) {
        ccBranch = 'a55';
      } else if (cpuModel.includes('A57')) {
        ccBranch = 'a57';
      } else if (cpuModel.includes('A65')) {
        ccBranch = 'a65';
      } else if (cpuModel.includes('A72')) {
        ccBranch = 'a72';
      } else if (cpuModel.includes('A73')) {
        ccBranch = 'a73';
      } else if (cpuModel.includes('A75')) {
        ccBranch = 'a75';
      } else if (cpuModel.includes('A76')) {
        ccBranch = 'a76';
      } else if (cpuModel.includes('A77')) {
        ccBranch = 'a77';
      } else if (cpuModel.includes('A78')) {
        ccBranch = 'a78';
      } else if (cpuModel.includes('A78C')) {
        ccBranch = 'a78c';
      }
      // Check architecture as a fallback if model name doesn't have ARM core info
      else if (cpuArch === 'aarch64' || cpuArch === 'arm64') {
        // Determine a reasonable fallback for ARM64 architectures
        if (cpuInfo.includes('bcm') || (await this.isRaspberryPi())) {
          ccBranch = 'a72-a53'; // Common for Raspberry Pi 4 and similar
        } else {
          ccBranch = 'a55'; // Most common newer ARM core
        }
      } else if (cpuArch.startsWith('arm')) {
        // For older 32-bit ARM
        ccBranch = 'a53';
      } else {
        ccBranch = 'generic';
      }

      this.loggingService.log(
        `Selected ccminer branch: ${ccBranch}`,
        'INFO',
        'miner-software',
      );

      return ccBranch;
    } catch (error) {
      this.loggingService.log(
        `Error selecting ccminer branch: ${error.message}`,
        'ERROR',
        'miner-software',
      );
      return 'generic';
    }
  }

  /**
   * Check if running on Raspberry Pi
   */
  private async isRaspberryPi(): Promise<boolean> {
    try {
      const deviceTreePath = '/proc/device-tree/model';
      if (await this.fileExists(deviceTreePath)) {
        const model = await fs.promises.readFile(deviceTreePath, 'utf8');
        return model.toLowerCase().includes('raspberry');
      }
    } catch {
      // Ignore errors
    }
    return false;
  }

  /**
   * Build the per-core tuned Verus ccminer (zzpajk/ccminer-ARM-percore) on-device.
   * Termux only. The install script updates packages, clones the repo into
   * ~/ccminer, compiles with clang and leaves the binary at ~/ccminer/ccminer-verus.
   * Takes several minutes; re-running it updates and rebuilds in place.
   */
  private async buildPercoreCcminerTermux(): Promise<boolean> {
    const installScript = path.join(
      process.env.HOME || '~',
      'termux-install.sh',
    );

    try {
      this.loggingService.log(
        'Downloading Termux install script for ccminer-ARM-percore...',
        'INFO',
        'miner-software',
      );
      await this.execCommand(
        `curl -fsSL ${MinerSoftwareService.PERCORE_TERMUX_INSTALL} -o "${installScript}" || ` +
          `wget -qO "${installScript}" ${MinerSoftwareService.PERCORE_TERMUX_INSTALL}`,
        120000,
      );

      this.loggingService.log(
        'Building ccminer-ARM-percore on-device (this can take 5-15 minutes)...',
        'INFO',
        'miner-software',
      );
      // Generous timeout: package update + full clang build on a phone.
      await this.execCommand(`bash "${installScript}"`, 1500000);

      const builtBinary = path.join(
        MinerSoftwareService.PERCORE_REPO_DIR,
        'ccminer-verus',
      );
      if (!(await this.fileExists(builtBinary))) {
        this.loggingService.log(
          'Build finished but ccminer-verus binary not found in ~/ccminer',
          'WARN',
          'miner-software',
        );
        return false;
      }

      this.loggingService.log(
        `Per-core ccminer build succeeded: ${builtBinary}`,
        'INFO',
        'miner-software',
      );
      return true;
    } catch (error) {
      this.loggingService.log(
        `Failed to build per-core ccminer on Termux: ${error.message}`,
        'WARN',
        'miner-software',
      );
      return false;
    }
  }

  /**
   * Download a pre-compiled ccminer from Darktron/pre-compiled (per-CPU branch).
   * Used for non-Termux Linux systems and as Termux fallback.
   */
  private async downloadDarktronCcminer(
    ccBranch: string,
    ccminerPath: string,
  ): Promise<void> {
    const branchUrl = `https://raw.githubusercontent.com/Darktron/pre-compiled/${ccBranch}/ccminer`;

    try {
      // Test if branch URL is accessible
      const testCommand = `wget -q --spider "${branchUrl}"`;
      await this.execCommand(testCommand, 10000);

      this.loggingService.log(
        `Downloading ccminer from branch: ${ccBranch}`,
        'INFO',
        'miner-software',
      );
    } catch {
      this.loggingService.log(
        `Branch ${ccBranch} not available, falling back to generic`,
        'WARN',
        'miner-software',
      );
      // Fallback to generic version
      const genericUrl = `https://raw.githubusercontent.com/Darktron/pre-compiled/generic/ccminer`;

      const downloadCommand = `wget -q -O "${ccminerPath}" "${genericUrl}"`;
      await this.execCommand(downloadCommand, 60000);
      await this.execCommand(`chmod +x "${ccminerPath}"`);
      return;
    }

    // Download the ccminer binary
    const downloadCommand = `wget -q -O "${ccminerPath}" "${branchUrl}"`;
    await this.execCommand(downloadCommand, 60000);

    // Set executable permissions (Unix-like systems only)
    await this.execCommand(`chmod +x "${ccminerPath}"`);
  }

  /**
   * Verify ccminer branch availability and download
   */
  async downloadOptimalCcminer(
    compatibility: SystemCompatibility,
  ): Promise<boolean> {
    const ccBranch = await withTimeout(
      this.selectCcminerBranch(compatibility),
      10000,
      'CCMiner branch selection timeout after 10 seconds',
    );
    const ccminerDir = path.join(this.appsDir, 'ccminer');
    const ccminerPath = path.join(
      ccminerDir,
      this.getMinerExecutableName('ccminer'),
    );
    const configPath = path.join(ccminerDir, 'config.json');

    try {
      // Ensure directory exists
      await fs.promises.mkdir(ccminerDir, { recursive: true });

      if (process.platform === 'win32') {
        // Oink70 fork first: VerusHash 2.3 + version string fresh enough for
        // pools that block older ccminer versions. AVX2 build is probed with a
        // real run; on CPUs without AVX2 it crashes, so fall back to nonAVX,
        // then to the monkins1010 zip as a last resort.
        const oinkAssets = ['ccminer_win-AVX2.exe', 'ccminer_win-nonAVX.exe'];
        let installed = false;
        let lastError = '';

        for (const asset of oinkAssets) {
          const exeUrl = `${MinerSoftwareService.OINK70_CCMINER_RELEASE}/${asset}`;
          const tmpExe = path.join(ccminerDir, asset);
          try {
            await this.execCommand(
              `powershell -Command "Invoke-WebRequest -Uri '${exeUrl}' -OutFile '${tmpExe}'"`,
              120000,
            );
            await this.execCommand(
              `powershell -Command "Copy-Item -Path '${tmpExe}' -Destination '${ccminerPath}' -Force"`,
              30000,
            );
            await this.execCommand(`"${ccminerPath}" --version`, 15000);
            this.loggingService.log(
              `Installed Oink70 ccminer (${asset}, VerusHash 2.3)`,
              'INFO',
              'miner-software',
            );
            installed = true;
            break;
          } catch (error) {
            lastError = error.message;
            this.loggingService.log(
              `Oink70 ccminer asset ${asset} failed: ${error.message}`,
              'WARN',
              'miner-software',
            );
          }
        }

        if (!installed) {
          this.loggingService.log(
            `Falling back to monkins1010 ccminer zip: ${lastError}`,
            'WARN',
            'miner-software',
          );
          const zipUrl = MinerSoftwareService.MONKINS_CCMINER_ZIP;
          const zipPath = path.join(ccminerDir, 'ccminer_CPU_3.8.3.zip');

          const downloadCommand = `powershell -Command "Invoke-WebRequest -Uri '${zipUrl}' -OutFile '${zipPath}'"`;
          await this.execCommand(downloadCommand, 60000);

          const extractCommand = `powershell -Command "Expand-Archive -Path '${zipPath}' -DestinationPath '${ccminerDir}' -Force"`;
          await this.execCommand(extractCommand, 60000);

          const locateExeCommand = `powershell -Command "$exe = Get-ChildItem -Path '${ccminerDir}' -Recurse -Filter 'ccminer*.exe' | Select-Object -First 1; if (!$exe) { throw 'ccminer.exe not found after extraction' }; Copy-Item $exe.FullName '${ccminerPath}' -Force"`;
          await this.execCommand(locateExeCommand, 60000);
        }
      } else if (compatibility.isTermux) {
        // Termux: per-core tuned Verus miner with VerusHash 2.3 support,
        // compiled on-device. Falls back to the pre-compiled Darktron binary
        // if the build fails.
        const percoreBuilt = await this.buildPercoreCcminerTermux();

        if (percoreBuilt) {
          await this.execCommand(
            `cp -f "${MinerSoftwareService.PERCORE_REPO_DIR}/ccminer-verus" "${ccminerPath}"`,
            30000,
          );
          await this.execCommand(`chmod +x "${ccminerPath}"`);
        } else {
          this.loggingService.log(
            'Falling back to Darktron pre-compiled ccminer binary',
            'WARN',
            'miner-software',
          );
          await this.downloadDarktronCcminer(ccBranch, ccminerPath);
        }
      } else {
        await this.downloadDarktronCcminer(ccBranch, ccminerPath);
      }

      // Download default config if it doesn't exist
      if (!(await this.fileExists(configPath))) {
        const configUrl =
          'https://raw.githubusercontent.com/dismaster/RG3DUI/main/config.json';
        const configDownloadCommand =
          process.platform === 'win32'
            ? `powershell -Command "Invoke-WebRequest -Uri '${configUrl}' -OutFile '${configPath}'"`
            : `wget -q -O "${configPath}" "${configUrl}"`;

        await this.execCommand(configDownloadCommand, 60000);
      }

      this.loggingService.log(
        'Successfully installed optimal ccminer for this system',
        'INFO',
        'miner-software',
      );

      return true;
    } catch (error) {
      this.loggingService.log(
        `Failed to download ccminer: ${error.message}`,
        'ERROR',
        'miner-software',
      );
      return false;
    }
  }

  /**
   * Download and install XMRig binary for Windows
   */
  async downloadXmrigBinary(
    compatibility: SystemCompatibility,
  ): Promise<boolean> {
    if (process.platform !== 'win32') {
      return false;
    }

    const downloadInfo = this.getXmrigDownloadInfo(compatibility);
    if (!downloadInfo) {
      this.loggingService.log(
        'No Windows XMRig download available for this architecture',
        'WARN',
        'miner-software',
      );
      return false;
    }

    const xmrigDir = path.join(this.appsDir, 'xmrig');
    const xmrigPath = path.join(xmrigDir, this.getMinerExecutableName('xmrig'));
    const zipPath = path.join(xmrigDir, downloadInfo.filename);

    try {
      await fs.promises.mkdir(xmrigDir, { recursive: true });

      const downloadCommand = `powershell -Command "Invoke-WebRequest -Uri '${downloadInfo.url}' -OutFile '${zipPath}'"`;
      await this.execCommand(downloadCommand, 60000);

      const extractCommand = `powershell -Command "Expand-Archive -Path '${zipPath}' -DestinationPath '${xmrigDir}' -Force"`;
      await this.execCommand(extractCommand, 60000);

      const locateExeCommand = `powershell -Command "$exe = Get-ChildItem -Path '${xmrigDir}' -Recurse -Filter 'xmrig*.exe' | Select-Object -First 1; if (!$exe) { throw 'xmrig.exe not found after extraction' }; Copy-Item $exe.FullName '${xmrigPath}' -Force"`;
      await this.execCommand(locateExeCommand, 60000);

      this.loggingService.log(
        'Successfully downloaded XMRig for Windows',
        'INFO',
        'miner-software',
      );
      return true;
    } catch (error) {
      this.loggingService.log(
        `Failed to download XMRig for Windows: ${error.message}`,
        'ERROR',
        'miner-software',
      );
      return false;
    }
  }

  /**
   * Compile and install XMRig for Linux/Termux systems
   */
  async compileAndInstallXmrig(
    compatibility: SystemCompatibility,
  ): Promise<boolean> {
    if (compatibility.os !== 'linux' && !compatibility.isTermux) {
      this.loggingService.log(
        'XMRig compilation is currently only supported on Linux and Termux environments',
        'WARN',
        'miner-software',
      );
      return false;
    }

    const xmrigDir = path.join(this.appsDir, 'xmrig');
    const xmrigPath = path.join(xmrigDir, this.getMinerExecutableName('xmrig'));

    // Early check: if binary already exists and is executable, skip compilation
    if (await this.fileExists(xmrigPath)) {
      try {
        const stats = await fs.promises.stat(xmrigPath);
        if (stats.isFile() && stats.mode & 0o111) {
          this.loggingService.log(
            `✅ XMRig binary already exists at ${xmrigPath}, skipping compilation`,
            'INFO',
            'miner-software',
          );
          return true;
        }
      } catch (e) {
        this.loggingService.log(
          `Existing binary check failed: ${e.message}`,
          'WARN',
          'miner-software',
        );
      }
    }

    const homeDir = process.env.HOME || '~';
    const buildDir = path.join(homeDir, 'xmrig');

    try {
      // Ensure xmrig directory exists
      await fs.promises.mkdir(xmrigDir, { recursive: true });

      const environmentType = compatibility.isTermux ? 'Termux' : 'Linux';
      this.loggingService.log(
        `Starting XMRig compilation process for ${environmentType}...`,
        'INFO',
        'miner-software',
      );

      // Step 1: Install cmake and dependencies based on environment
      if (compatibility.isTermux) {
        // Termux environment
        this.loggingService.log(
          'Installing cmake and dependencies for Termux...',
          'INFO',
          'miner-software',
        );
        await this.execCommand('pkg install cmake -y', 300000);
        await this.execCommand('pkg install make -y', 300000);
        await this.execCommand('pkg install clang -y', 300000);
        await this.execCommand('pkg install git -y', 300000);
      } else {
        // Regular Linux environment - use apt-based installation
        const isRoot = process.getuid ? process.getuid() === 0 : false;
        const cmdPrefix = isRoot ? '' : 'sudo ';

        this.loggingService.log(
          `Installing cmake and dependencies for Linux... (Running as ${isRoot ? 'root' : 'user'})`,
          'INFO',
          'miner-software',
        );

        // Update package index
        await this.execCommand(`${cmdPrefix}apt update`, 300000);

        // Install build dependencies
        await this.execCommand(
          `${cmdPrefix}apt install -y cmake build-essential git`,
          300000,
        );
        await this.execCommand(
          `${cmdPrefix}apt install -y libuv1-dev libssl-dev libhwloc-dev`,
          300000,
        );
      } // Step 2: Clone the repository
      const gitRepoUrl = 'https://github.com/dismaster/xmrig';
      this.loggingService.log(
        `Cloning XMRig repository from: ${gitRepoUrl}`,
        'INFO',
        'miner-software',
      );

      // Remove existing directory if it exists
      if (await this.fileExists(buildDir)) {
        await this.execCommand(`rm -rf "${buildDir}"`, 30000);
      }

      await this.execCommand(
        `cd "${homeDir}" && git clone ${gitRepoUrl}`,
        300000,
      );

      // Step 3: Create build directory
      this.loggingService.log(
        'Creating build directory...',
        'INFO',
        'miner-software',
      );
      const buildPath = path.join(buildDir, 'build');
      await this.execCommand(`mkdir -p "${buildPath}"`);

      // Step 4: Configure with cmake (different options for different environments)
      this.loggingService.log(
        'Configuring XMRig with cmake...',
        'INFO',
        'miner-software',
      );

      let cmakeOptions = '';
      if (compatibility.isTermux) {
        // Termux-specific cmake configuration - simplified to create standard xmrig binary
        cmakeOptions = '-DWITH_HWLOC=OFF';
      } else {
        // Linux-specific cmake configuration
        cmakeOptions = '';
      }

      await this.execCommand(
        `cd "${buildPath}" && cmake ${cmakeOptions} ..`,
        300000,
      );
      // Step 5: Compile with make
      this.loggingService.log(
        'Compiling XMRig (this may take several minutes)...',
        'INFO',
        'miner-software',
      );

      // Get CPU count with multiple detection methods for better accuracy
      let cpuCount = 1; // Default fallback
      try {
        // Method 1: Try nproc first
        const nprocResult = (await this.execCommand('nproc')).trim();
        cpuCount = parseInt(nprocResult) || 1;
        this.loggingService.log(
          `nproc detected: ${cpuCount} CPUs`,
          'DEBUG',
          'miner-software',
        );

        // Method 2: Cross-check with /proc/cpuinfo for validation
        try {
          const cpuInfoContent = await this.execCommand('cat /proc/cpuinfo');
          const processorMatches = cpuInfoContent.match(/^processor\s*:/gm);
          const procInfoCpuCount = processorMatches
            ? processorMatches.length
            : 0;

          this.loggingService.log(
            `/proc/cpuinfo detected: ${procInfoCpuCount} CPUs`,
            'DEBUG',
            'miner-software',
          );

          // Use the higher count if there's a discrepancy (common on big.LITTLE architectures)
          if (procInfoCpuCount > cpuCount) {
            this.loggingService.log(
              `Using /proc/cpuinfo count (${procInfoCpuCount}) as it's higher than nproc (${cpuCount})`,
              'INFO',
              'miner-software',
            );
            cpuCount = procInfoCpuCount;
          }
        } catch (procError) {
          this.loggingService.log(
            `Failed to read /proc/cpuinfo: ${procError.message}`,
            'WARN',
            'miner-software',
          );
        }

        // Method 3: Try lscpu as another validation method
        try {
          const lscpuResult = (
            await this.execCommand(
              'lscpu | grep "^CPU(s):" | awk \'{print $2}\'',
            )
          ).trim();
          const lscpuCpuCount = parseInt(lscpuResult) || 0;

          if (lscpuCpuCount > 0) {
            this.loggingService.log(
              `lscpu detected: ${lscpuCpuCount} CPUs`,
              'DEBUG',
              'miner-software',
            );

            // Use the highest count for maximum utilization
            if (lscpuCpuCount > cpuCount) {
              this.loggingService.log(
                `Using lscpu count (${lscpuCpuCount}) as it's higher than previous detection (${cpuCount})`,
                'INFO',
                'miner-software',
              );
              cpuCount = lscpuCpuCount;
            }
          }
        } catch (lscpuError) {
          this.loggingService.log(
            `Failed to run lscpu: ${lscpuError.message}`,
            'WARN',
            'miner-software',
          );
        }

        // Ensure reasonable bounds (1-32 cores)
        if (cpuCount < 1 || cpuCount > 32) {
          this.loggingService.log(
            `Detected CPU count ${cpuCount} seems unreasonable, using 4 as fallback`,
            'WARN',
            'miner-software',
          );
          cpuCount = 4;
        }
      } catch (error) {
        this.loggingService.log(
          `Failed to detect CPU count: ${error.message}, using fallback of 4`,
          'WARN',
          'miner-software',
        );
        cpuCount = 4;
      }

      this.loggingService.log(
        `Final CPU count for compilation: ${cpuCount}`,
        'INFO',
        'miner-software',
      );

      await this.execCommand(`cd "${buildPath}" && make -j${cpuCount}`, 900000);
      // Step 6: Find and copy the compiled binary with fallback paths
      this.loggingService.log(
        'Locating compiled XMRig binary...',
        'INFO',
        'miner-software',
      );

      // Multiple possible locations for the compiled binary
      const possibleBinaryPaths = [
        path.join(buildDir, 'build', 'xmrig'), // Most common actual location (xmrig/build/xmrig)
        path.join(buildPath, 'xmrig'), // Standard build location (build/xmrig)
        path.join(buildDir, 'xmrig'), // Alternative build location (xmrig/xmrig)
        path.join(buildDir, 'bin', 'xmrig'), // Some builds put binary in bin/ (xmrig/bin/xmrig)
        path.join(buildDir, 'build', 'bin', 'xmrig'), // Another common location (xmrig/build/bin/xmrig)
      ];

      let compiledXmrigPath: string | null = null;
      for (const possiblePath of possibleBinaryPaths) {
        if (await this.fileExists(possiblePath)) {
          compiledXmrigPath = possiblePath;
          this.loggingService.log(
            `Found compiled XMRig binary at: ${possiblePath}`,
            'INFO',
            'miner-software',
          );
          break;
        }
      }
      if (!compiledXmrigPath) {
        // Enhanced debugging: Log all checked paths and their status
        this.loggingService.log(
          'Detailed binary search debugging:',
          'WARN',
          'miner-software',
        );
        for (const [index, path] of possibleBinaryPaths.entries()) {
          const exists = await this.fileExists(path);
          let details = `Path ${index + 1}: ${path} - ${exists ? 'EXISTS' : 'NOT FOUND'}`;
          if (exists) {
            try {
              const stats = await fs.promises.stat(path);
              details += ` (size: ${stats.size} bytes, executable: ${!!(stats.mode & 0o111)})`;
            } catch (e) {
              details += ` (stat error: ${e.message})`;
            }
          }
          this.loggingService.log(details, 'WARN', 'miner-software');
        }

        // Log directory contents for debugging
        try {
          const buildContents = (
            await this.execCommand(
              `find "${buildDir}" -name "xmrig" -type f 2>/dev/null || true`,
            )
          ).trim();
          this.loggingService.log(
            `Find command results: ${buildContents || 'No xmrig binary found'}`,
            'WARN',
            'miner-software',
          );

          // If find found files, let's check why our paths didn't work
          if (buildContents) {
            const foundPaths = buildContents
              .split('\n')
              .filter((p) => p.trim());
            this.loggingService.log(
              `Found ${foundPaths.length} potential binaries:`,
              'WARN',
              'miner-software',
            );
            foundPaths.forEach((foundPath, index) => {
              this.loggingService.log(
                `  Found ${index + 1}: ${foundPath}`,
                'WARN',
                'miner-software',
              );
              // Check if this path was in our search list
              const wasChecked = possibleBinaryPaths.includes(foundPath);
              this.loggingService.log(
                `    Was this path checked? ${wasChecked}`,
                'WARN',
                'miner-software',
              );
            });
          }

          // Also list the entire build directory structure for debugging
          const buildStructure = (
            await this.execCommand(`find "${buildDir}" -type f | head -20`)
          ).trim();
          this.loggingService.log(
            `Build directory structure (first 20 files): ${buildStructure}`,
            'WARN',
            'miner-software',
          );
        } catch (error) {
          this.loggingService.log(
            `Could not search for binary: ${error.message}`,
            'WARN',
            'miner-software',
          );
        }
        throw new Error(
          `Compiled XMRig binary not found in any expected location: ${possibleBinaryPaths.join(', ')}`,
        );
      }
      this.loggingService.log(
        'Copying compiled XMRig binary...',
        'INFO',
        'miner-software',
      );
      this.loggingService.log(
        `  Source: ${compiledXmrigPath}`,
        'INFO',
        'miner-software',
      );
      this.loggingService.log(
        `  Destination: ${xmrigPath}`,
        'INFO',
        'miner-software',
      );

      // Verify source exists before copying
      if (!(await this.fileExists(compiledXmrigPath))) {
        throw new Error(`Source binary not found at ${compiledXmrigPath}`);
      }

      // Ensure destination directory exists
      const xmrigDirCheck = path.dirname(xmrigPath);
      if (!(await this.fileExists(xmrigDirCheck))) {
        this.loggingService.log(
          `  Creating destination directory: ${xmrigDirCheck}`,
          'INFO',
          'miner-software',
        );
        await fs.promises.mkdir(xmrigDirCheck, { recursive: true });
      }

      await this.execCommand(`cp "${compiledXmrigPath}" "${xmrigPath}"`);

      // Verify copy was successful
      if (!(await this.fileExists(xmrigPath))) {
        throw new Error(`Failed to copy binary to ${xmrigPath}`);
      }

      const copiedStats = await fs.promises.stat(xmrigPath);
      this.loggingService.log(
        `  Copy successful - Size: ${copiedStats.size} bytes`,
        'INFO',
        'miner-software',
      );

      // Set executable permissions
      await this.execCommand(`chmod +x "${xmrigPath}"`);

      // Step 7: Clean up build directory
      this.loggingService.log(
        'Cleaning up build directory...',
        'INFO',
        'miner-software',
      );
      await this.execCommand(`rm -rf "${buildDir}"`, 30000);

      // Step 8: Download default config if it doesn't exist
      const configPath = path.join(xmrigDir, 'config.json');
      if (!(await this.fileExists(configPath))) {
        this.loggingService.log(
          'Downloading default XMRig config...',
          'INFO',
          'miner-software',
        );
        const configUrl =
          'https://raw.githubusercontent.com/dismaster/RG3DUI/main/xmrig-config.json';

        const downloadCommand = compatibility.isTermux
          ? `wget -q -O "${configPath}" "${configUrl}"`
          : `curl -s -L -o "${configPath}" "${configUrl}"`;

        await this.execCommand(downloadCommand, 60000);
      } // Verify the final installation
      this.loggingService.log(
        'Verifying XMRig installation...',
        'INFO',
        'miner-software',
      );
      const finalMinerInfo = await this.getMinerInfo('xmrig');
      this.loggingService.log(
        `Final verification - Binary exists: ${finalMinerInfo.exists}, Executable: ${finalMinerInfo.executable}, Path: ${finalMinerInfo.path}`,
        'INFO',
        'miner-software',
      );

      this.loggingService.log(
        `✅ XMRig compilation and installation completed successfully for ${environmentType}`,
        'INFO',
        'miner-software',
      );

      return true;
    } catch (error) {
      this.loggingService.log(
        `XMRig compilation failed: ${error.message}`,
        'ERROR',
        'miner-software',
      );

      // Clean up on failure
      try {
        if (await this.fileExists(buildDir)) {
          await this.execCommand(`rm -rf "${buildDir}"`, 30000);
        }
      } catch {
        // Ignore cleanup errors
      }

      return false;
    }
  }
  /**
   * Check XMRig compilation prerequisites for both Termux and Linux
   */
  async checkXmrigPrerequisites(compatibility: SystemCompatibility): Promise<{
    canCompile: boolean;
    issues: string[];
    recommendations: string[];
  }> {
    const issues: string[] = [];
    const recommendations: string[] = [];

    if (!compatibility.isTermux && compatibility.os !== 'linux') {
      issues.push(
        'XMRig compilation is only supported in Termux and Linux environments',
      );
      recommendations.push(
        'Use Termux on Android or Linux for XMRig compilation support',
      );
    }

    if (!compatibility.hasRoot) {
      recommendations.push(
        'Root access recommended for optimal mining performance',
      );
    } // Check for required tools
    const isRoot = process.getuid ? process.getuid() === 0 : false;
    const aptCommand = isRoot ? 'apt install' : 'sudo apt install';

    try {
      // Check for git
      await this.execCommand('command -v git');
    } catch {
      issues.push('Git is not installed');
      if (compatibility.isTermux) {
        recommendations.push('Install git with: pkg install git');
      } else {
        recommendations.push(`Install git with: ${aptCommand} git`);
      }
    }

    try {
      // Check for make
      await this.execCommand('command -v make');
    } catch {
      issues.push('Make is not installed');
      if (compatibility.isTermux) {
        recommendations.push('Install make with: pkg install make');
      } else {
        recommendations.push(
          `Install make with: ${aptCommand} build-essential`,
        );
      }
    }

    try {
      // Check for gcc/clang
      await this.execCommand('command -v gcc || command -v clang');
    } catch {
      issues.push('No C++ compiler found');
      if (compatibility.isTermux) {
        recommendations.push('Install compiler with: pkg install clang');
      } else {
        recommendations.push(
          `Install compiler with: ${aptCommand} build-essential`,
        );
      }
    }

    try {
      // Check for cmake
      await this.execCommand('command -v cmake');
    } catch {
      issues.push('Cmake is not installed');
      if (compatibility.isTermux) {
        recommendations.push('Install cmake with: pkg install cmake');
      } else {
        recommendations.push(`Install cmake with: ${aptCommand} cmake`);
      }
    }

    // Check available disk space (approximate requirement: 500MB)
    try {
      const dfOutput = await this.execCommand('df $HOME');
      const lines = dfOutput.split('\n');
      if (lines.length > 1) {
        const stats = lines[1].split(/\s+/);
        const availableKB = parseInt(stats[3]);
        const availableMB = availableKB / 1024;

        if (availableMB < 500) {
          issues.push(
            `Insufficient disk space: ${Math.round(availableMB)}MB available, 500MB required`,
          );
          recommendations.push('Free up disk space before compilation');
        }
      }
    } catch {
      recommendations.push(
        'Could not check disk space, ensure at least 500MB is available',
      );
    }

    return {
      canCompile: issues.length === 0,
      issues,
      recommendations,
    };
  }
}
