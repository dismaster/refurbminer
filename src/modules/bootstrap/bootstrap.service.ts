import { Injectable, OnModuleInit } from '@nestjs/common';
import { LoggingService } from '../logging/logging.service';
import { ApiCommunicationService } from '../api-communication/api-communication.service';
import { DeviceMonitoringService } from '../device-monitoring/device-monitoring.service';
import { MinerManagerService } from '../miner-manager/miner-manager.service';
import { ConfigService } from '../config/config.service';
import { SystemPreparationService } from './services/system-preparation.service';
import { AdbOptimizationService } from './services/adb-optimization.service';
import * as fs from 'fs';
import * as dotenv from 'dotenv';
import { withTimeout } from '../../shared/utils/async-timeout.util';
import { fileExists as fileExistsUtil } from '../../shared/utils/file-exists.util';
import { execCommand } from '../../shared/utils/exec-command.util';
import { errMessage } from '../../shared/utils/error-message.util';
import { CpuTemperatureUtil } from '../telemetry/utils/hardware/cpu-temperature.util';
import { DEFAULT_API_URL } from '../../shared/utils/api-url.util';

// Define config interface to fix TypeScript errors
interface MinerConfig {
  minerId?: string;
  rigId?: string;
  [key: string]: any; // Allow any other properties
}

@Injectable()
export class BootstrapService implements OnModuleInit {
  private readonly configPath = 'config/config.json'; // ✅ Define configPath

  private async fileExists(filePath: string): Promise<boolean> {
    return fileExistsUtil(filePath);
  }

  constructor(
    private readonly loggingService: LoggingService,
    private readonly apiService: ApiCommunicationService,
    private readonly deviceMonitoringService: DeviceMonitoringService,
    private readonly minerManagerService: MinerManagerService,
    private readonly configService: ConfigService, // <-- inject ConfigService
    private readonly systemPreparation: SystemPreparationService,
    private readonly adbOptimization: AdbOptimizationService,
  ) {}

  async onModuleInit() {
    this.loggingService.log(
      'Initializing Bootstrap Service...',
      'INFO',
      'bootstrap',
    );
    await this.ensureConfigExists();
    await this.ensureEnvironmentVariables();

    // STEP 1: Install dependencies first (before registration needs network tools)
    this.loggingService.log(
      'Installing dependencies before registration...',
      'INFO',
      'bootstrap',
    );
    await this.systemPreparation.verifyDependencies();
    await this.systemPreparation.ensureExecutables();

    // STEP 1.5: Detect and fix any library issues early (before registration)
    this.loggingService.log(
      'Checking for system library issues...',
      'DEBUG',
      'bootstrap',
    );
    await this.systemPreparation.detectAndFixLibraryIssues();

    // STEP 1.6: Windows-only CPU temperature probe (LibreHardwareMonitor)
    // Non-blocking: PowerShell/WMI probes must never delay boot.
    if (process.platform === 'win32') {
      void this.probeWindowsTemperatureSupport().catch(() => undefined);
    }

    // STEP 2: Registration process (now that network tools are available)
    // --- ENFORCE: Do not proceed until minerId is assigned by backend ---
    let validMinerID = false;

    // First check if we already have a valid miner ID
    const existingConfig = await this.configService.getConfig();
    if (
      existingConfig &&
      existingConfig.minerId &&
      existingConfig.minerId.length > 0
    ) {
      this.loggingService.log(
        `Found existing miner ID: ${existingConfig.minerId}. Skipping registration.`,
        'INFO',
        'bootstrap',
      );
      validMinerID = true;
    } else {
      this.loggingService.log(
        'No valid miner ID found. Starting registration process...',
        'INFO',
        'bootstrap',
      );

      // Bound the registration loop: a max-attempts cap with escalating backoff
      // and per-attempt error handling. Previously this spun forever when the
      // backend was unreachable (app never finished booting) and a single
      // rejection (e.g. the 30s race) crashed startup instead of retrying.
      const MAX_REGISTRATION_ATTEMPTS = 10;
      let registrationAttempt = 0;
      let registrationDelay = 10000;

      while (!validMinerID) {
        registrationAttempt++;
        if (registrationAttempt > MAX_REGISTRATION_ATTEMPTS) {
          this.loggingService.log(
            `❌ Registration failed after ${MAX_REGISTRATION_ATTEMPTS} attempts. Continuing without minerId so the app stays responsive; it will retry on a later config sync.`,
            'ERROR',
            'bootstrap',
          );
          break;
        }

        try {
          validMinerID = await withTimeout(
            this.registerMiner(),
            30000,
            'Miner registration timeout after 30 seconds',
          );
        } catch (error) {
          this.loggingService.log(
            `⚠️ Registration attempt ${registrationAttempt} failed: ${error instanceof Error ? error.message : String(error)}`,
            'WARN',
            'bootstrap',
          );
          validMinerID = false;
        }

        if (!validMinerID) {
          this.loggingService.log(
            `Waiting for backend-assigned minerId. Retrying registration in ${Math.round(registrationDelay / 1000)} seconds...`,
            'ERROR',
            'bootstrap',
          );
          await new Promise((res) => setTimeout(res, registrationDelay));
          // Escalating backoff, capped at 60s
          registrationDelay = Math.min(
            Math.round(registrationDelay * 1.5),
            60000,
          );
        }
      }
    } // --- END ENFORCE ---

    // STEP 3: Now that registration is complete, trigger config sync to get schedules and other config data
    this.loggingService.log(
      'Registration complete. Triggering optimized startup sequence...',
      'INFO',
      'bootstrap',
    );

    try {
      // Step 1: Trigger config sync to get schedules and configuration
      await this.configService.triggerConfigSyncAfterRegistration();
      this.loggingService.log(
        '✅ Config sync triggered successfully after registration',
        'INFO',
        'bootstrap',
      );

      // Step 2: Trigger initial flightsheet fetch and miner startup
      this.loggingService.log(
        'Triggering initial flightsheet fetch after successful registration...',
        'INFO',
        'bootstrap',
      );
      await this.minerManagerService.triggerInitialFlightsheetFetchAndStart();

      // Step 3: Perform system checks and optimizations
      await this.checkCPUCompatibility();

      // Step 4: Check if we're on Termux to run ADB optimizations and cleanup
      const osType = this.deviceMonitoringService.getOS();
      if (osType === 'termux') {
        await this.cleanupScreenSessions();
        await this.adbOptimization.setupAdbOptimizations();
      }

      this.loggingService.log(
        '🎉 Optimized bootstrap process completed successfully!',
        'INFO',
        'bootstrap',
      );
    } catch (error) {
      this.loggingService.log(
        `⚠️ Error during startup sequence: ${error instanceof Error ? error.message : String(error)}`,
        'WARN',
        'bootstrap',
      );
    }
  }

  /** ✅ Ensure local configuration file exists */
  /**
   * Windows: test whether a CPU temperature source is available
   * (LibreHardwareMonitor web server / headless CLI via WMI) and, when the
   * PawnIO driver is missing and we run elevated, install it via winget.
   * Never blocks boot: all steps are bounded and failure-tolerant.
   */
  private async probeWindowsTemperatureSupport(): Promise<void> {
    const source = await CpuTemperatureUtil.probeLhmSource();
    if (source) {
      this.loggingService.log(
        `✅ Windows CPU temperature source available (LibreHardwareMonitor via ${source})`,
        'INFO',
        'bootstrap',
      );
      return;
    }

    const pawnioInstalled = await this.isPawnIoInstalled();
    if (!pawnioInstalled && (await this.isElevated())) {
      if (await this.isWingetAvailable()) {
        this.loggingService.log(
          'PawnIO driver missing — attempting winget install...',
          'WARN',
          'bootstrap',
        );
        try {
          await execCommand(
            'winget install --id namazso.PawnIO -e --accept-package-agreements --accept-source-agreements',
            { timeout: 120000 },
          );
          this.loggingService.log(
            '✅ PawnIO installed via winget',
            'INFO',
            'bootstrap',
          );
        } catch (error) {
          this.loggingService.log(
            `⚠️ PawnIO winget install failed: ${errMessage(error)}`,
            'WARN',
            'bootstrap',
          );
        }
      } else {
        // winget alias not registered (common on stripped/fresh Windows):
        // these are the exact fixes that worked on a real rig. The PATH
        // entry must be set persistently (user env), not just per session.
        this.loggingService.log(
          'ℹ️ winget not available. To enable it: Add-AppxPackage -RegisterByFamilyName ' +
            '-MainPackage Microsoft.DesktopAppInstaller_8wekyb3d8bbwe, then add ' +
            '%LOCALAPPDATA%\\Microsoft\\WindowsApps to the USER PATH persistently ' +
            '([Environment]::SetEnvironmentVariable("Path", <userPath> + ";%LOCALAPPDATA%\\Microsoft\\WindowsApps", "User")). ' +
            'After that: winget install --id namazso.PawnIO --exact.',
          'INFO',
          'bootstrap',
        );
      }
    }

    this.loggingService.log(
      'ℹ️ No CPU temperature source on Windows. To enable: winget install namazso.PawnIO, ' +
        'then run LibreHardwareMonitor elevated with Remote Web Server enabled (or its headless CLI).',
      'INFO',
      'bootstrap',
    );
  }

  /** ✅ PawnIO driver registered as a Windows system driver? */
  private async isPawnIoInstalled(): Promise<boolean> {
    try {
      const output = (
        await execCommand(
          'powershell -Command "(Get-CimInstance Win32_SystemDriver | Where-Object { $_.Name -like \'*pawnio*\' } | Measure-Object).Count"',
          { timeout: 10000 },
        )
      ).trim();
      return parseInt(output, 10) > 0;
    } catch {
      return false;
    }
  }

  /** ✅ winget CLI reachable? (alias may be unregistered on fresh Windows) */
  private async isWingetAvailable(): Promise<boolean> {
    try {
      const output = (
        await execCommand('winget --version', { timeout: 10000 })
      ).trim();
      return /^v?\d/.test(output);
    } catch {
      return false;
    }
  }

  /** ✅ Running with administrator rights? (`net session` fails otherwise) */
  private async isElevated(): Promise<boolean> {
    try {
      await execCommand('net session', { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  private async ensureConfigExists() {
    const configDir = 'config';

    await fs.promises.mkdir(configDir, { recursive: true }); // Ensure config directory exists

    if (!(await this.fileExists(this.configPath))) {
      this.loggingService.log(
        'Config file missing, creating new one...',
        'WARN',
        'bootstrap',
      );
      // Create empty config with NO minerId, so nothing can proceed until registration
      await fs.promises.writeFile(
        this.configPath,
        JSON.stringify({ minerId: '', rigId: '' }, null, 2),
      );
    }
  }

  /** ✅ Ensure required environment variables exist in .env file */
  private async ensureEnvironmentVariables() {
    const envPath = '.env';

    // Default environment variables that should always exist
    const requiredEnvVars = {
      LOG_LEVEL: 'INFO',
      LOG_TO_CONSOLE: 'true',
      SEND_LOGS_TO_BACKEND: 'false',
      BACKEND_LOG_LEVEL: 'WARN',
      API_URL: DEFAULT_API_URL,
      RIG_TOKEN: '',
    };

    let envContent = '';
    let needsUpdate = false;

    // Read existing .env file if it exists
    if (await this.fileExists(envPath)) {
      envContent = await fs.promises.readFile(envPath, 'utf8');
    } else {
      this.loggingService.log(
        '.env file missing, creating new one...',
        'WARN',
        'bootstrap',
      );
      needsUpdate = true;
    }

    // Check each required variable
    for (const [key, defaultValue] of Object.entries(requiredEnvVars)) {
      const regex = new RegExp(`^${key}=`, 'm');
      if (!regex.test(envContent)) {
        this.loggingService.log(
          `Adding missing environment variable: ${key}`,
          'INFO',
          'bootstrap',
        );

        // Add the variable to the appropriate section
        if (
          key.startsWith('LOG_') ||
          key.includes('BACKEND_LOG') ||
          key === 'SEND_LOGS_TO_BACKEND'
        ) {
          // Add to logging section
          if (!envContent.includes('##### Logging Module')) {
            envContent += '\n##### Logging Module\n';
            envContent +=
              '# LOG_LEVEL controls verbosity: ERROR < WARN < INFO < DEBUG < VERBOSE\n';
          }
          if (
            key === 'SEND_LOGS_TO_BACKEND' &&
            !envContent.includes('# Backend logging configuration')
          ) {
            envContent += '# Backend logging configuration\n';
          }
          if (
            key === 'BACKEND_LOG_LEVEL' &&
            !envContent.includes('# Backend log level')
          ) {
            envContent += '# Backend log level\n';
          }
        } else if (key === 'API_URL' || key === 'RIG_TOKEN') {
          // Add to API section
          if (!envContent.includes('##### API settings')) {
            envContent += '\n##### API settings\n';
          }
        }

        // Ensure proper newline before adding variable if file doesn't end with newline
        if (envContent.length > 0 && !envContent.endsWith('\n')) {
          envContent += '\n';
        }

        envContent += `${key}=${defaultValue}\n`;
        needsUpdate = true;
      }
    }

    // Write updated .env file if needed
    if (needsUpdate) {
      await fs.promises.writeFile(envPath, envContent);
      this.loggingService.log(
        'Environment variables updated successfully',
        'INFO',
        'bootstrap',
      );

      // Reload environment variables
      dotenv.config();
    }
  }

  /** ✅ Check CPU Compatibility */
  private async checkCPUCompatibility() {
    try {
      const systemInfo =
        (await this.deviceMonitoringService.getSystemInfo()) as {
          cpuInfo?: {
            architecture?: string;
            aesSupport?: boolean;
            pmullSupport?: boolean;
            model?: string;
          };
        };
      const cpuInfo = systemInfo.cpuInfo || {};
      const architecture = cpuInfo.architecture || '';
      const aesSupport = !!cpuInfo.aesSupport;
      const pmullSupport = !!cpuInfo.pmullSupport;
      const cpuModel = cpuInfo.model || '';

      if (!architecture.includes('64')) {
        this.loggingService.log(
          'Warning: CPU or OS is not 64-bit, mining may be less efficient',
          'WARN',
          'bootstrap',
        );
      }

      const isIntelAmd = cpuModel.includes('Intel') || cpuModel.includes('AMD');
      const isArm = architecture.includes('arm') || cpuModel.includes('Cortex');

      if (isArm && !pmullSupport) {
        this.loggingService.log(
          'Warning: ARM CPU missing PMULL support, mining will continue but may be less efficient',
          'WARN',
          'bootstrap',
        );
      }
      if (isIntelAmd && !aesSupport) {
        this.loggingService.log(
          'Warning: Intel/AMD CPU missing AES support, mining will continue but may be less efficient',
          'WARN',
          'bootstrap',
        );
      }
      if (!aesSupport) {
        this.loggingService.log(
          'CPU lacks essential cryptographic instructions (AES), mining may not work properly',
          'WARN',
          'bootstrap',
        );
      }
      this.loggingService.log(
        'CPU compatibility check completed - mining should work',
        'INFO',
        'bootstrap',
      );
    } catch (error) {
      const errMsg =
        typeof error === 'object' && error && 'message' in error
          ? (error as { message: string }).message
          : String(error);
      this.loggingService.log(
        `CPU check warning: ${errMsg}`,
        'WARN',
        'bootstrap',
      );
    }
  }

  /** ✅ Register Miner with API */
  private async registerMiner(): Promise<boolean> {
    interface RegisterResponse {
      minerId: string;
      rigId?: string;
    }
    try {
      // Initialize config
      let config: MinerConfig = {
        minerId: undefined,
        rigId: undefined,
      };
      // Safely read existing config if available
      try {
        if (await this.fileExists(this.configPath)) {
          const rawConfig = await fs.promises.readFile(this.configPath, 'utf8');
          config = JSON.parse(rawConfig);
        }
      } catch (readError) {
        this.loggingService.log(
          `Config read error: ${String(readError)}`,
          'ERROR',
          'bootstrap',
        );
      }

      // Check if we already have a valid miner ID - if so, don't re-register
      if (
        config.minerId &&
        typeof config.minerId === 'string' &&
        config.minerId.length > 0
      ) {
        this.loggingService.log(
          `Using existing miner ID: ${config.minerId}`,
          'INFO',
          'bootstrap',
        );
        return true;
      }

      // Only register if we don't have a valid miner ID
      const metadata = (await this.deviceMonitoringService.getSystemInfo()) as {
        osType: string;
        hwBrand: string;
        hwModel: string;
        os: string;
        cpuInfo: {
          architecture: string;
          model: string;
          cores: number;
          aesSupport: boolean;
          pmullSupport: boolean;
        };
      };
      const ipAddress = await this.deviceMonitoringService.getIPAddress();

      // Add miningCpus to metadata for backend registration
      const cpuInfo = metadata.cpuInfo || {
        architecture: '64-bit',
        model: 'Unknown',
        cores: 1,
        aesSupport: false,
        pmullSupport: false,
      };

      const registrationMetadata = {
        ...metadata,
        miningCpus: cpuInfo.cores || 8, // Just the count, not an array
        lastSeenIp: ipAddress,
      };

      this.loggingService.log(
        `Registering with metadata: ${JSON.stringify(registrationMetadata, null, 2)}`,
        'DEBUG',
        'bootstrap',
      );

      const response = (await this.apiService.registerMiner(
        registrationMetadata,
        ipAddress,
      )) as RegisterResponse | undefined;
      if (
        response &&
        typeof response.minerId === 'string' &&
        response.minerId.length > 0
      ) {
        // Get the full config from ConfigService and update it
        const fullConfig = await this.configService.getConfig();
        if (fullConfig) {
          fullConfig.minerId = response.minerId;
          fullConfig.rigId = response.rigId || '';
          // Save the updated config using ConfigService to ensure cache is updated
          await this.configService.saveConfig(fullConfig);
          this.loggingService.log(
            `Registered minerId ${response.minerId} saved to config`,
            'INFO',
            'bootstrap',
          );
        } else {
          this.loggingService.log(
            'Could not get full config to save minerId',
            'ERROR',
            'bootstrap',
          );
        }
        this.loggingService.log(
          `Miner registered with ID: ${response.minerId}`,
          'INFO',
          'bootstrap',
        );
        return true;
      } else {
        this.loggingService.log(
          'Registration failed: Invalid response from API',
          'ERROR',
          'bootstrap',
        );
        // Do NOT create any local/fallback minerId, just return false to keep the registration loop running
        return false;
      }
    } catch (error) {
      this.loggingService.log(
        `Registration failed: ${String(error)}`,
        'ERROR',
        'bootstrap',
      );
      // Do NOT create any local/fallback minerId, just return false to keep the registration loop running
      return false;
    }
  }

  /** Clean up dead screen sessions only (not detached ones that might be running) */
  private async cleanupScreenSessions(): Promise<void> {
    this.loggingService.log(
      'Cleaning up dead screen sessions...',
      'INFO',
      'bootstrap',
    );

    try {
      // Get list of screen sessions
      const screenList = (
        await execCommand('screen -list', {
          stdio: 'pipe',
        })
      ).trim();

      this.loggingService.log(
        `Current screen sessions: ${screenList}`,
        'DEBUG',
        'bootstrap',
      );

      // Only find truly dead sessions (not detached ones that might be running)
      const deadSessions = screenList
        .split('\n')
        .filter(
          (line) => line.includes('Dead') || line.includes('Remote or dead'),
        )
        .map((line) => {
          const match = line.match(/^\s*(\d+\.\S+)/);
          return match ? match[1] : null;
        })
        .filter((sessionId) => sessionId !== null);

      if (deadSessions.length > 0) {
        // Kill only dead sessions, leave detached ones alone
        for (const sessionId of deadSessions) {
          this.loggingService.log(
            `Killing dead screen session: ${sessionId}`,
            'INFO',
            'bootstrap',
          );
          try {
            await execCommand(`screen -S ${sessionId} -X quit`, {
              stdio: 'ignore',
            });
          } catch (error) {
            // Session might already be gone, ignore errors
          }
        }

        this.loggingService.log(
          `Cleaned up ${deadSessions.length} dead screen sessions`,
          'INFO',
          'bootstrap',
        );
      } else {
        this.loggingService.log(
          'No dead screen sessions found to clean up',
          'INFO',
          'bootstrap',
        );
      }

      // ✅ ADD THIS: Clean up all dead socket files with screen -wipe
      try {
        await execCommand('screen -wipe', { stdio: 'ignore' });
        this.loggingService.log(
          'Cleaned up dead screen socket files with screen -wipe',
          'DEBUG',
          'bootstrap',
        );
      } catch (error) {
        // screen -wipe can fail if no sockets to clean, that's fine
        this.loggingService.log(
          'No dead screen sockets to clean up with screen -wipe',
          'DEBUG',
          'bootstrap',
        );
      }

      // ✅ ADD THIS: Force remove stubborn socket files directly
      try {
        const screenDir = `${process.env.HOME}/.screen`;
        if (await this.fileExists(screenDir)) {
          // Get current screen list after wipe to see what's still there
          const remainingList = (
            await execCommand('screen -list 2>/dev/null || true', {
              stdio: 'pipe',
            })
          ).trim();

          // Find socket files that correspond to "Remote or dead" sessions
          const deadSocketsToRemove = remainingList
            .split('\n')
            .filter(
              (line) =>
                line.includes('Dead') || line.includes('Remote or dead'),
            )
            .map((line) => {
              const match = line.match(/^\s*(\d+\.\S+)/);
              return match ? match[1] : null;
            })
            .filter((sessionId) => sessionId !== null);

          if (deadSocketsToRemove.length > 0) {
            let removedCount = 0;
            for (const sessionId of deadSocketsToRemove) {
              const socketPath = `${screenDir}/${sessionId}`;
              try {
                if (await this.fileExists(socketPath)) {
                  await fs.promises.unlink(socketPath);
                  removedCount++;
                  this.loggingService.log(
                    `Force removed dead socket: ${sessionId}`,
                    'DEBUG',
                    'bootstrap',
                  );
                }
              } catch (removeError) {
                this.loggingService.log(
                  `Could not remove socket ${sessionId}: ${removeError instanceof Error ? removeError.message : String(removeError)}`,
                  'DEBUG',
                  'bootstrap',
                );
              }
            }

            if (removedCount > 0) {
              this.loggingService.log(
                `Force removed ${removedCount} stubborn socket files`,
                'INFO',
                'bootstrap',
              );
            }
          }
        }
      } catch (forceError) {
        this.loggingService.log(
          `Force socket cleanup failed: ${forceError instanceof Error ? forceError.message : String(forceError)}`,
          'DEBUG',
          'bootstrap',
        );
      }

      // Log remaining detached sessions but don't kill them
      const detachedSessions = screenList
        .split('\n')
        .filter((line) => line.includes('Detached')).length;

      if (detachedSessions > 0) {
        this.loggingService.log(
          `Found ${detachedSessions} detached screen sessions (leaving them running)`,
          'INFO',
          'bootstrap',
        );
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.loggingService.log(
        `Screen cleanup error: ${errorMessage}`,
        'WARN',
        'bootstrap',
      );
    }
  }
}
