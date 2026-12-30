import { Injectable } from '@nestjs/common';
import { LoggingService } from '../../logging/logging.service';
import { DeviceMonitoringService } from '../../device-monitoring/device-monitoring.service';
import { ConfigService } from '../../config/config.service';
import { execCommand } from '../../../shared/utils/exec-command.util';
import { fileExists } from '../../../shared/utils/file-exists.util';
import * as fs from 'fs';

/**
 * System preparation service — extracted from BootstrapService (G1 refactor).
 *
 * Handles package/dependency installation, repository management, library
 * issue detection, executable permissions, and essential tool verification.
 */
@Injectable()
export class SystemPreparationService {
  constructor(
    private readonly loggingService: LoggingService,
    private readonly deviceMonitoringService: DeviceMonitoringService,
    private readonly configService: ConfigService,
  ) {}

  /** Check & Install Dependencies - Enhanced for Raspberry Pi */
  async verifyDependencies(): Promise<void> {
    try {
      const osType = this.deviceMonitoringService.getOS();

      // Check if XMRig is the configured miner (requires compilation tools)
      let needsCompilationTools = false;
      try {
        const config = await this.configService.getConfig();
        if (
          config &&
          config.minerSoftware &&
          config.minerSoftware.toLowerCase() === 'xmrig'
        ) {
          needsCompilationTools = true;
          this.loggingService.log(
            '🔧 XMRig detected in config - compilation tools will be installed',
            'DEBUG',
            'bootstrap',
          );
        }
      } catch {
        // Config not available yet, continue without checking
      }

      const PACKAGE_MAPPING: Record<string, Record<string, string[]>> = {
        'apt-get': {
          essential: ['curl', 'screen', 'git'],
          network: ['netcat-openbsd', 'dnsutils', 'traceroute'],
          networkFallback: ['netcat', 'bind9-host', 'iputils-ping'],
          system: ['gnupg', 'debianutils'],
          hardware: ['lm-sensors', 'acpi', 'lshw'],
          compilation: needsCompilationTools ? ['make', 'clang', 'cmake'] : [],
        },
        dnf: {
          essential: ['curl', 'screen', 'git'],
          network: ['nc', 'bind-utils', 'traceroute'],
          networkFallback: ['nmap-ncat', 'bind-utils', 'iputils'],
          system: ['gnupg', 'which'],
          hardware: ['lm_sensors', 'acpi', 'lshw'],
          compilation: needsCompilationTools ? ['make', 'clang', 'cmake'] : [],
        },
        yum: {
          essential: ['curl', 'screen', 'git'],
          network: ['nc', 'bind-utils', 'traceroute'],
          networkFallback: ['nmap-ncat', 'bind-utils', 'iputils'],
          system: ['gnupg', 'which'],
          hardware: ['lm_sensors', 'acpi', 'lshw'],
          compilation: needsCompilationTools ? ['make', 'clang', 'cmake'] : [],
        },
        pacman: {
          essential: ['curl', 'screen', 'git'],
          network: ['openbsd-netcat', 'bind-tools', 'traceroute'],
          networkFallback: ['gnu-netcat', 'bind', 'iputils'],
          system: ['gnupg', 'which'],
          hardware: ['lm_sensors', 'acpi', 'lshw'],
          compilation: needsCompilationTools ? ['make', 'clang', 'cmake'] : [],
        },
        pkg: {
          essential: ['curl', 'screen', 'git'],
          network: ['netcat-openbsd', 'dnsutils', 'traceroute'],
          networkFallback: ['netcat', 'bind9-host', 'iputils-ping'],
          system: ['gnupg', 'debianutils'],
          // Hardware packages not available in Termux - skip them
          // Compilation packages included only if XMRig is configured
          compilation: needsCompilationTools ? ['make', 'clang', 'cmake'] : [],
        },
      };

      // Check if sudo is available
      let hasSudo = false;
      try {
        await execCommand('command -v sudo', { stdio: 'ignore' });
        hasSudo = true;
      } catch {
        // No sudo available
      }

      // Detect package manager
      let packageManager = '';
      if (osType === 'linux' || osType === 'raspberry-pi') {
        const managers = ['apt-get', 'dnf', 'yum', 'pacman'];
        for (const manager of managers) {
          try {
            await execCommand(`command -v ${manager}`, { stdio: 'ignore' });
            packageManager = manager;
            break;
          } catch {
            // Continue to next manager
          }
        }
      } else if (osType === 'termux') {
        packageManager = 'pkg';
      }

      if (!packageManager) {
        this.loggingService.log(
          `No supported package manager found for OS: ${osType}`,
          'WARN',
          'bootstrap',
        );
        // Continue without package installation
      } else if (!hasSudo && packageManager !== 'pkg') {
        this.loggingService.log(
          `Package manager ${packageManager} requires sudo privileges, but sudo is not available`,
          'WARN',
          'bootstrap',
        );
        this.loggingService.log(
          'Skipping package installation and verifying existing tools...',
          'INFO',
          'bootstrap',
        );

        // Just verify that essential tools are available
        await this.verifyEssentialTools();
        return;
      } else {
        this.loggingService.log(
          `Installing dependencies for ${osType} using ${packageManager}...`,
          'INFO',
          'bootstrap',
        );

        // Enhanced installation with individual package fallback
        await this.installDependenciesWithFallback(
          packageManager,
          hasSudo,
          osType,
          PACKAGE_MAPPING[packageManager] || PACKAGE_MAPPING['apt-get'],
        );
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.loggingService.log(
        `Dependency verification failed: ${errorMessage}`,
        'WARN',
        'bootstrap',
      );
      this.loggingService.log(
        'Continuing without dependency verification...',
        'WARN',
        'bootstrap',
      );
    }
  }

  /** Enhanced installation with individual package fallback and timeout handling */
  private async installDependenciesWithFallback(
    packageManager: string,
    hasSudo: boolean,
    osType: string,
    packageMap: Record<string, string[]>,
  ): Promise<void> {
    const sudoPrefix = hasSudo ? 'sudo ' : '';
    // Increased timeout for slow networks/systems, especially Termux
    const timeoutMs = osType === 'termux' ? 120000 : 60000; // 2 minutes for Termux, 1 minute for others

    // Setup package repositories first
    await this.setupPackageRepositories(packageManager, sudoPrefix, osType);

    // Install package groups with fallback
    const packageGroups = [
      'essential',
      'compilation',
      'network',
      'system',
      'hardware',
    ];
    let successfulInstalls = 0;
    let totalAttempts = 0;

    for (const group of packageGroups) {
      const packages = packageMap[group] || [];
      if (packages.length === 0) {
        // Skip empty package groups (e.g., hardware/compilation not available on Termux)
        this.loggingService.log(
          `Skipping ${group} packages (not available for this platform)`,
          'DEBUG',
          'bootstrap',
        );
        continue;
      }

      this.loggingService.log(
        `Installing ${group} packages: ${packages.join(', ')}`,
        'INFO',
        'bootstrap',
      );

      const success = await this.installPackageGroup(
        packageManager,
        sudoPrefix,
        packages,
        'INFO',
        timeoutMs,
      );

      totalAttempts++;
      if (success) {
        successfulInstalls++;
      } else if (
        group === 'network' &&
        packageMap.networkFallback &&
        packageMap.networkFallback.length > 0
      ) {
        // Try fallback network packages
        this.loggingService.log(
          `Trying fallback network packages: ${packageMap.networkFallback.join(', ')}`,
          'INFO',
          'bootstrap',
        );
        const fallbackSuccess = await this.installPackageGroup(
          packageManager,
          sudoPrefix,
          packageMap.networkFallback,
          'INFO',
          timeoutMs,
        );
        if (fallbackSuccess) {
          successfulInstalls++;
        }
      }
    }

    this.loggingService.log(
      `Package installation summary: ${successfulInstalls}/${totalAttempts} groups succeeded`,
      'INFO',
      'bootstrap',
    );

    // Verify network tools are available
    await this.verifyNetworkTools();

    // Install individual network tools as fallback if needed
    await this.installIndividualNetworkTools(packageManager, sudoPrefix);
  }

  private async installPackageGroup(
    packageManager: string,
    sudoPrefix: string,
    packages: string[],
    logLevel: string,
    timeoutMs: number,
  ): Promise<boolean> {
    // Skip installation if package list is empty
    if (packages.length === 0) {
      return true;
    }

    const packageList = packages.join(' ');
    let installCommand = '';

    switch (packageManager) {
      case 'apt-get':
        // Use double quiet (-qq) to suppress warnings and info messages
        installCommand = `${sudoPrefix}apt-get install -qq --no-install-recommends ${packageList} 2>/dev/null`;
        break;
      case 'dnf':
      case 'yum':
        installCommand = `${sudoPrefix}${packageManager} install -y -q ${packageList}`;
        break;
      case 'pacman':
        installCommand = `${sudoPrefix}pacman -S --noconfirm --quiet ${packageList}`;
        break;
      case 'pkg': {
        // Only install packages that are actually missing. Installing
        // already-present packages can partially upgrade shared libraries
        // (e.g. libcurl gets upgraded while libngtcp2 stays at its old
        // version), which then breaks every binary linking libcurl
        // (curl, git, ccminer). See issue #1.
        const missingPackages: string[] = [];
        for (const pkg of packages) {
          if (await this.isTermuxPackageInstalled(pkg)) {
            this.loggingService.log(
              `Package already installed, skipping: ${pkg}`,
              'DEBUG',
              'bootstrap',
            );
          } else {
            missingPackages.push(pkg);
          }
        }

        if (missingPackages.length === 0) {
          this.loggingService.log(
            'All required Termux packages already installed - nothing to do',
            'INFO',
            'bootstrap',
          );
          return true;
        }

        // stderr intentionally not suppressed: repository/library errors
        // should be visible in the logs instead of hidden.
        installCommand = `pkg install -y ${missingPackages.join(' ')}`;
        break;
      }
      default:
        return false;
    }

    try {
      const stdio = logLevel === 'DEBUG' ? 'inherit' : 'ignore';
      await execCommand(installCommand, {
        stdio,
        timeout: timeoutMs,
      });
      return true;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      // Check if it's a timeout error - packages might have installed successfully
      if (
        errorMessage.includes('ETIMEDOUT') ||
        errorMessage.includes('timeout')
      ) {
        this.loggingService.log(
          `Package installation timed out, verifying if packages were actually installed...`,
          'INFO',
          'bootstrap',
        );

        // Verify if packages were actually installed despite timeout
        const installedCount = await this.verifyPackagesInstalled(
          packages,
          packageManager,
        );
        if (installedCount > 0) {
          this.loggingService.log(
            `✅ Package installation succeeded despite timeout: ${installedCount}/${packages.length} packages installed`,
            'INFO',
            'bootstrap',
          );
          return true;
        }
      }

      this.loggingService.log(
        `Package group installation failed: ${errorMessage}`,
        'WARN',
        'bootstrap',
      );
      return false;
    }
  }

  /** Check whether a package is already installed on Termux (dpkg-based) */
  private async isTermuxPackageInstalled(pkg: string): Promise<boolean> {
    try {
      const output = await execCommand(`dpkg -s ${pkg} 2>/dev/null`, {
        stdio: 'ignore',
        timeout: 10000,
      });
      return output.includes('Status: install ok installed');
    } catch {
      return false;
    }
  }

  /** Verify if packages were actually installed despite timeout */
  private async verifyPackagesInstalled(
    packages: string[],
    packageManager: string,
  ): Promise<number> {
    let installedCount = 0;

    for (const pkg of packages) {
      try {
        switch (packageManager) {
          case 'apt-get':
            // Check if package is installed using dpkg
            await execCommand(`dpkg -l ${pkg} 2>/dev/null | grep -q "^ii"`, {
              stdio: 'ignore',
            });
            installedCount++;
            break;
          case 'dnf':
          case 'yum':
            // Check if package is installed using rpm
            await execCommand(`rpm -q ${pkg}`, { stdio: 'ignore' });
            installedCount++;
            break;
          case 'pacman':
            // Check if package is installed using pacman
            await execCommand(`pacman -Qi ${pkg}`, { stdio: 'ignore' });
            installedCount++;
            break;
          case 'pkg':
            // Check if package is installed using pkg (Termux)
            await execCommand(
              `pkg list-installed ${pkg} 2>/dev/null | grep -q "${pkg}"`,
              { stdio: 'ignore' },
            );
            installedCount++;
            break;
          default:
            // Try generic command check for essential packages
            if (
              ['curl', 'screen', 'git', 'make', 'clang', 'cmake'].includes(pkg)
            ) {
              await execCommand(`command -v ${pkg}`, { stdio: 'ignore' });
              installedCount++;
            }
            break;
        }
      } catch {
        // Package not installed or verification failed
        continue;
      }
    }

    return installedCount;
  }

  /** Setup package repositories with better error handling */
  private async setupPackageRepositories(
    packageManager: string,
    sudoPrefix: string,
    osType: string,
  ): Promise<void> {
    // Handle Termux package repository switching
    if (packageManager === 'pkg') {
      await this.setupTermuxRepositories();
      return;
    }

    if (packageManager !== 'apt-get') {
      return;
    }

    try {
      // Update package lists first
      this.loggingService.log('Updating package lists...', 'INFO', 'bootstrap');
      await execCommand(`${sudoPrefix}apt-get update -qq`, {
        stdio: 'ignore',
        timeout: 30000,
      });
    } catch {
      this.loggingService.log(
        'Package list update failed, checking repositories...',
        'WARN',
        'bootstrap',
      );

      // Setup minimal repository if needed
      if (
        !(await fileExists('/etc/apt/sources.list')) ||
        (await fs.promises.readFile('/etc/apt/sources.list', 'utf8')).trim() ===
          ''
      ) {
        try {
          const distro = (
            await execCommand('lsb_release -sc 2>/dev/null || echo bookworm')
          ).trim();

          const sourcesList =
            osType === 'raspberry-pi'
              ? `deb http://deb.debian.org/debian ${distro} main\ndeb http://archive.raspberrypi.org/debian/ ${distro} main`
              : `deb http://deb.debian.org/debian ${distro} main`;

          await fs.promises.writeFile('/etc/apt/sources.list', sourcesList);

          this.loggingService.log(
            'Repository sources configured',
            'INFO',
            'bootstrap',
          );
          await execCommand(`${sudoPrefix}apt-get update -qq`, {
            stdio: 'ignore',
            timeout: 30000,
          });
        } catch (repoError) {
          const errorMessage =
            repoError instanceof Error ? repoError.message : String(repoError);
          this.loggingService.log(
            `Repository setup failed: ${errorMessage}`,
            'WARN',
            'bootstrap',
          );
        }
      }
    }
  }

  /** Setup Termux repositories with fallback options */
  private async setupTermuxRepositories(): Promise<void> {
    // First, fix any broken dpkg state before attempting package operations
    await this.fixBrokenDpkgIfNeeded();

    const termuxRepos = [
      {
        name: 'Main Termux Repository',
        url: 'https://packages.termux.org/apt/termux-main',
      },
      {
        name: 'Grimler Mirror (Europe)',
        url: 'https://grimler.se/termux-packages-24/termux-main',
      },
      {
        name: 'Albatross Mirror (Asia)',
        url: 'https://albatross.termux-mirror.ml/apt/termux-main',
      },
      {
        name: 'Kcubeterm Mirror (Global)',
        url: 'https://dl.kcubeterm.me/apt/termux-main',
      },
      {
        name: 'BFSU Mirror (China)',
        url: 'https://mirrors.bfsu.edu.cn/termux/apt/termux-main',
      },
      {
        name: 'Tsinghua Mirror (China)',
        url: 'https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main',
      },
      {
        name: 'USTC Mirror (China)',
        url: 'https://mirrors.ustc.edu.cn/termux/apt/termux-main',
      },
      {
        name: 'NJU Mirror (China)',
        url: 'https://mirrors.nju.edu.cn/termux/apt/termux-main',
      },
      {
        name: 'Haruna Mirror (Japan)',
        url: 'https://termux.haruna.dev/apt/termux-main',
      },
    ];

    let repoWorking = false;
    let lastError = '';

    // Test the main repository first
    try {
      await execCommand('pkg update', { stdio: 'ignore', timeout: 15000 }); // Shorter timeout for speed test
      await execCommand('pkg install -y --download-only curl', {
        stdio: 'ignore',
        timeout: 10000,
      });
      repoWorking = true;
      this.loggingService.log(
        'Main Termux repository is working',
        'INFO',
        'bootstrap',
      );
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      this.loggingService.log(
        `Current repository too slow or failed: ${lastError}`,
        'WARN',
        'bootstrap',
      );
    }

    // If current repo doesn't work, try alternatives
    if (!repoWorking) {
      this.loggingService.log(
        'Attempting to switch to alternative Termux repositories...',
        'INFO',
        'bootstrap',
      );

      for (const repo of termuxRepos.slice(1)) {
        // Skip the main repo since we tried it
        try {
          this.loggingService.log(
            `Trying ${repo.name}...`,
            'INFO',
            'bootstrap',
          );

          // Apply repository URL directly to ensure we are not stuck on a slow/syncing mirror
          const applied = await this.applyTermuxMirror(repo.url);
          if (!applied) {
            this.loggingService.log(
              `Unable to update Termux sources list for ${repo.name}, attempting update anyway...`,
              'WARN',
              'bootstrap',
            );
          }

          await execCommand('pkg update', { stdio: 'ignore', timeout: 45000 });

          // Quick download test to ensure the repo is actually usable
          await execCommand('pkg install -y --download-only curl', {
            stdio: 'ignore',
            timeout: 15000,
          });

          repoWorking = true;
          this.loggingService.log(
            `Successfully switched to ${repo.name}`,
            'INFO',
            'bootstrap',
          );
          break;
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          const mirrorSyncing = this.isTermuxMirrorSyncError(errorMessage);
          this.loggingService.log(
            `${repo.name} failed: ${errorMessage}`,
            'WARN',
            'bootstrap',
          );
          lastError = errorMessage;

          if (mirrorSyncing) {
            this.loggingService.log(
              'Mirror appears to be syncing. Trying next mirror...',
              'WARN',
              'bootstrap',
            );
          }
        }
      }
    }

    if (!repoWorking) {
      this.loggingService.log(
        `All Termux repositories failed. Last error: ${lastError}`,
        'ERROR',
        'bootstrap',
      );
      this.loggingService.log(
        'Continuing with package installation, but some packages may fail...',
        'WARN',
        'bootstrap',
      );
    }
  }

  /** Resolve Termux sources list path */
  private getTermuxSourcesListPath(): string {
    const prefix = process.env.PREFIX || '/data/data/com.termux/files/usr';
    return `${prefix}/etc/apt/sources.list`;
  }

  /** Update Termux sources list to use a specific mirror URL */
  private async applyTermuxMirror(mirrorUrl: string): Promise<boolean> {
    try {
      const sourcesPath = this.getTermuxSourcesListPath();
      if (!(await fileExists(sourcesPath))) {
        this.loggingService.log(
          `Termux sources list not found at ${sourcesPath}`,
          'WARN',
          'bootstrap',
        );
        return false;
      }

      const content = await fs.promises.readFile(sourcesPath, 'utf8');
      let updated = false;

      const newContent = content
        .split('\n')
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('deb ')) {
            return line;
          }

          if (!trimmed.includes('termux-main')) {
            return line;
          }

          const parts = trimmed.split(/\s+/);
          if (parts.length < 3) {
            return line;
          }

          const dist = parts[2] || 'stable';
          const components = parts.slice(3).join(' ') || 'main';
          updated = true;
          return `deb ${mirrorUrl} ${dist} ${components}`;
        })
        .join('\n');

      if (updated && newContent !== content) {
        await fs.promises.writeFile(sourcesPath, newContent, 'utf8');
        return true;
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.loggingService.log(
        `Failed to update Termux sources list: ${errorMessage}`,
        'WARN',
        'bootstrap',
      );
    }

    return false;
  }

  /** Detect common Termux mirror sync errors */
  private isTermuxMirrorSyncError(errorMessage: string): boolean {
    const normalized = errorMessage.toLowerCase();
    return (
      normalized.includes('mirror sync in progress') ||
      normalized.includes('file has unexpected size') ||
      normalized.includes('some index files failed to download')
    );
  }

  /** Fix broken dpkg state before package operations */
  private async fixBrokenDpkgIfNeeded(): Promise<void> {
    try {
      this.loggingService.log(
        '🔧 Running dpkg recovery (preventive maintenance)...',
        'DEBUG',
        'bootstrap',
      );

      const nonInteractiveEnv = {
        ...process.env,
        DEBIAN_FRONTEND: 'noninteractive',
        NEEDRESTART_MODE: 'a',
      };

      // Always run dpkg --configure -a on Termux as preventive measure
      // This is safe to run even when dpkg is not broken
      try {
        await execCommand(
          'DEBIAN_FRONTEND=noninteractive dpkg --configure -a --force-confold --force-confdef 2>&1 | head -20',
          { timeout: 60000, env: nonInteractiveEnv },
        );
        this.loggingService.log(
          '✅ dpkg recovery completed successfully',
          'DEBUG',
          'bootstrap',
        );
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        this.loggingService.log(
          `⚠️ dpkg recovery encountered issues: ${errorMsg}`,
          'WARN',
          'bootstrap',
        );

        // If it failed, it might be waiting for input - try to kill it
        try {
          await execCommand('pkill -f "dpkg --configure"', { timeout: 5000 });
        } catch {
          // Ignore
        }
      }

      // Clean package cache to ensure fresh state
      try {
        await execCommand('apt-get clean 2>/dev/null', { timeout: 30000 });
      } catch {
        // Ignore errors
      }
    } catch (error) {
      // Don't block bootstrap if dpkg recovery fails completely
      this.loggingService.log(
        `⚠️ dpkg recovery check failed, continuing anyway: ${error instanceof Error ? error.message : String(error)}`,
        'DEBUG',
        'bootstrap',
      );
    }
  }

  /** Install individual network tools as fallback */
  private async installIndividualNetworkTools(
    packageManager: string,
    sudoPrefix: string,
  ): Promise<void> {
    const networkTools = [
      { pkg: 'netcat-openbsd', alt: 'netcat' },
      { pkg: 'dnsutils', alt: 'bind9-host' },
      { pkg: 'iputils-ping', alt: 'ping' },
    ];

    for (const tool of networkTools) {
      for (const pkgName of [tool.pkg, tool.alt]) {
        try {
          const command = `${sudoPrefix}${packageManager} install -yq ${pkgName}`;
          await execCommand(command, {
            stdio: 'ignore',
            timeout: 15000,
          });
          this.loggingService.log(
            `Successfully installed ${pkgName}`,
            'INFO',
            'bootstrap',
          );
          break;
        } catch {
          continue; // Try alternative package
        }
      }
    }
  }

  /** Verify that critical network tools are available */
  private async verifyNetworkTools(): Promise<void> {
    const tools = [
      { cmd: 'curl', required: true },
      { cmd: 'nc', required: false },
      { cmd: 'nslookup', required: false },
      { cmd: 'ping', required: false },
    ];

    const available = [];
    const missing = [];

    for (const tool of tools) {
      try {
        await execCommand(`command -v ${tool.cmd}`, { stdio: 'ignore' });
        available.push(tool.cmd);
      } catch {
        if (tool.required) {
          missing.push(tool.cmd);
        }
      }
    }

    if (available.length > 0) {
      this.loggingService.log(
        `Network tools available: ${available.join(', ')}`,
        'INFO',
        'bootstrap',
      );
    }

    if (missing.length > 0) {
      this.loggingService.log(
        `Critical network tools missing: ${missing.join(', ')}`,
        'ERROR',
        'bootstrap',
      );
    } else {
      this.loggingService.log(
        'All required network tools are available',
        'INFO',
        'bootstrap',
      );
    }
  }

  /** Verify that essential tools are available without installing packages */
  private async verifyEssentialTools(): Promise<void> {
    const essentialTools = [
      {
        command: 'curl',
        required: true,
        description: 'HTTP client for API communication',
      },
      {
        command: 'screen',
        required: true,
        description: 'Terminal multiplexer for background processes',
      },
      {
        command: 'git',
        required: false,
        description: 'Version control system',
      },
      {
        command: 'nc',
        required: false,
        description: 'Network connectivity testing',
      },
      {
        command: 'ping',
        required: false,
        description: 'Network connectivity testing',
      },
    ];

    const available: string[] = [];
    const missing: string[] = [];
    const criticalMissing: string[] = [];

    for (const tool of essentialTools) {
      try {
        await execCommand(`command -v ${tool.command}`, { stdio: 'ignore' });
        available.push(tool.command);
        this.loggingService.log(
          `✅ ${tool.command} is available`,
          'DEBUG',
          'bootstrap',
        );
      } catch {
        missing.push(tool.command);
        if (tool.required) {
          criticalMissing.push(tool.command);
          this.loggingService.log(
            `❌ CRITICAL: ${tool.command} is missing (${tool.description})`,
            'ERROR',
            'bootstrap',
          );
        } else {
          this.loggingService.log(
            `⚠️ Optional: ${tool.command} is missing (${tool.description})`,
            'WARN',
            'bootstrap',
          );
        }
      }
    }

    this.loggingService.log(
      `Tools available: ${available.length > 0 ? available.join(', ') : 'none'}`,
      'INFO',
      'bootstrap',
    );

    if (missing.length > 0) {
      this.loggingService.log(
        `Tools missing: ${missing.join(', ')}`,
        'WARN',
        'bootstrap',
      );
    }

    if (criticalMissing.length > 0) {
      this.loggingService.log(
        'CRITICAL TOOLS MISSING: RefurbMiner may not function properly.',
        'ERROR',
        'bootstrap',
      );
      this.loggingService.log(
        `Please install these tools manually: ${criticalMissing.join(', ')}`,
        'ERROR',
        'bootstrap',
      );
      this.loggingService.log(
        'Example: sudo apt-get install curl screen',
        'INFO',
        'bootstrap',
      );
    } else {
      this.loggingService.log(
        'All critical tools are available - RefurbMiner should function properly',
        'INFO',
        'bootstrap',
      );
    }
  }

  /** Detect and fix missing library issues on Termux/Linux */
  async detectAndFixLibraryIssues(): Promise<void> {
    try {
      this.loggingService.log(
        '🔍 Checking for missing library issues...',
        'DEBUG',
        'bootstrap',
      );

      const osType = this.deviceMonitoringService.getOS();
      if (osType !== 'termux') {
        return; // Skip on non-Termux systems for now
      }

      // Test critical commands that depend on system libraries
      const criticalCommands: {
        cmd: string;
        name: string;
        dependsOn: string;
      }[] = [
        { cmd: 'screen -ls', name: 'screen', dependsOn: 'libtermux-auth.so' },
        { cmd: 'chmod --version', name: 'chmod', dependsOn: 'libc.so' },
        { cmd: 'ls -la /tmp', name: 'ls', dependsOn: 'libc.so' },
        {
          cmd: 'curl --version',
          name: 'curl',
          dependsOn: 'libcurl.so / libngtcp2.so',
        },
      ];

      // ccminer links against libcurl as well, so a libcurl mismatch takes
      // it down too. Check it explicitly when the executable is present.
      if (await fileExists('apps/ccminer/ccminer')) {
        criticalCommands.push({
          cmd: 'apps/ccminer/ccminer --version',
          name: 'ccminer',
          dependsOn: 'libcurl.so (linked)',
        });
      }

      let foundIssues = false;

      for (const test of criticalCommands) {
        try {
          await execCommand(test.cmd, { stdio: 'ignore', timeout: 5000 });
        } catch (error) {
          const errorMsg =
            error instanceof Error ? error.message : String(error);

          // Check if this is a library error
          if (
            errorMsg.includes('CANNOT LINK EXECUTABLE') ||
            errorMsg.includes('library') ||
            errorMsg.includes('not found')
          ) {
            foundIssues = true;
            this.loggingService.log(
              `⚠️ Library issue detected with '${test.name}': ${errorMsg}`,
              'WARN',
              'bootstrap',
            );

            // Attempt to fix OpenSSL-related issues
            if (
              errorMsg.includes('libcrypto') ||
              errorMsg.includes('libtermux-auth')
            ) {
              await this.fixOpenSSLIssue();
            }

            // A partial pkg upgrade can leave libcurl and libngtcp2 out of
            // sync ("cannot locate symbol ngtcp2_crypto_..."), breaking
            // everything that links libcurl. See issue #1.
            if (errorMsg.includes('ngtcp2') || errorMsg.includes('libcurl')) {
              await this.fixCurlLibraryMismatch();
            }
          }
        }
      }

      if (!foundIssues) {
        this.loggingService.log(
          '✅ No library issues detected',
          'DEBUG',
          'bootstrap',
        );
      }
    } catch (error) {
      this.loggingService.log(
        `⚠️ Library detection check failed: ${error instanceof Error ? error.message : String(error)}`,
        'WARN',
        'bootstrap',
      );
      // Don't fail bootstrap if check fails
    }
  }

  /** Fix OpenSSL library issues by reinstalling package */
  private async fixOpenSSLIssue(): Promise<void> {
    try {
      this.loggingService.log(
        '🔧 Attempting to fix OpenSSL library issue...',
        'INFO',
        'bootstrap',
      );

      // Force reinstall openssl to extract all files
      await execCommand('pkg install --reinstall openssl -y', {
        timeout: 300000, // 5 minutes
      });

      this.loggingService.log(
        '✅ OpenSSL successfully reinstalled',
        'INFO',
        'bootstrap',
      );

      // Verify the fix by testing a command
      try {
        await execCommand('screen -ls', { stdio: 'ignore', timeout: 5000 });
        this.loggingService.log(
          '✅ Library fix verified - screen command working',
          'INFO',
          'bootstrap',
        );
      } catch {
        this.loggingService.log(
          '⚠️ Screen still not working after OpenSSL fix, may need manual intervention',
          'WARN',
          'bootstrap',
        );
      }
    } catch (fixError) {
      this.loggingService.log(
        `⚠️ Failed to fix OpenSSL issue: ${fixError instanceof Error ? fixError.message : String(fixError)}`,
        'WARN',
        'bootstrap',
      );
      // Don't fail, continue with bootstrap
    }
  }

  /**
   * Fix a libcurl/libngtcp2 mismatch caused by a partial Termux package
   * upgrade. A plain `pkg install` would be a no-op for the already-installed
   * package, so the reliable repair is a full `pkg upgrade` that brings all
   * libraries back to consistent versions.
   */
  private async fixCurlLibraryMismatch(): Promise<void> {
    try {
      this.loggingService.log(
        '🔧 Attempting to fix libcurl/libngtcp2 mismatch (full pkg upgrade)...',
        'INFO',
        'bootstrap',
      );

      await execCommand('pkg upgrade -y', { timeout: 600000 }); // 10 minutes

      // Verify the fix
      try {
        await execCommand('curl --version', { stdio: 'ignore', timeout: 5000 });
        this.loggingService.log(
          '✅ libcurl library mismatch fixed and verified',
          'INFO',
          'bootstrap',
        );
      } catch {
        this.loggingService.log(
          '⚠️ curl still not working after pkg upgrade, may need manual intervention',
          'WARN',
          'bootstrap',
        );
      }
    } catch (fixError) {
      this.loggingService.log(
        `⚠️ Failed to fix libcurl library issue: ${fixError instanceof Error ? fixError.message : String(fixError)}`,
        'WARN',
        'bootstrap',
      );
      // Don't fail, continue with bootstrap
    }
  }

  /** Ensure miner executables are runnable */
  async ensureExecutables(): Promise<void> {
    // chmod is Unix-only; skip on Windows
    if (process.platform === 'win32') {
      return;
    }

    const executables = [
      { path: 'apps/ccminer/ccminer', name: 'ccminer' },
      { path: 'apps/xmrig/xmrig', name: 'xmrig' },
      { path: 'apps/vcgencmd/vcgencmd', name: 'vcgencmd' },
    ];

    for (const { path, name } of executables) {
      if (await fileExists(path)) {
        try {
          await execCommand(`chmod +x ${path}`);
          this.loggingService.log(
            `Executable permissions fixed for ${name}!`,
            'INFO',
            'bootstrap',
          );
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          this.loggingService.log(
            `Failed to set executable permissions for ${name}: ${errorMessage}`,
            'ERROR',
            'bootstrap',
          );
        }
      } else {
        this.loggingService.log(
          `Warning: ${name} not found. Skipping permission fix.`,
          'WARN',
          'bootstrap',
        );
      }
    }
  }
}
