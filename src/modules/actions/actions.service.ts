import {
  Injectable,
  OnModuleInit,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ApiCommunicationService } from '../api-communication/api-communication.service';
import { LoggingService } from '../logging/logging.service';
import { ConfigService } from '../config/config.service';
import { MinerManagerService } from '../miner-manager/miner-manager.service';
import { OsDetectionService } from '../device-monitoring/os-detection/os-detection.service';
import { exec } from 'child_process';
import { promisify } from 'util';
import { withTimeout } from '../../shared/utils/async-timeout.util';
import { errMessage } from '../../shared/utils/error-message.util';
import {
  MinerAction,
  MinerActionCommand,
  MinerActionStatus,
} from './interfaces/action.interface';
import { SystemUpdateService } from './services/system-update.service';
import { TorchService } from './services/torch.service';

const execAsync = promisify(exec);

@Injectable()
export class ActionsService implements OnModuleInit, OnApplicationShutdown {
  private actionsInterval?: NodeJS.Timeout;
  private isProcessingActions = false;
  private actionsCheckInFlight = false;

  constructor(
    private readonly apiService: ApiCommunicationService,
    private readonly loggingService: LoggingService,
    private readonly configService: ConfigService,
    private readonly minerManagerService: MinerManagerService,
    private readonly osDetectionService: OsDetectionService,
    private readonly systemUpdate: SystemUpdateService,
    private readonly torchService: TorchService,
  ) {}
  onModuleInit() {
    this.startActionsMonitoring();
    this.loggingService.log(
      '✅ Actions monitoring initialized',
      'INFO',
      'actions',
    );
  }

  /**
   * Start monitoring for pending actions from the API
   */
  startActionsMonitoring(): void {
    // Clear any existing interval
    if (this.actionsInterval) {
      clearInterval(this.actionsInterval);
    }

    // Check for actions every minute
    this.actionsInterval = setInterval(() => {
      if (this.actionsCheckInFlight) {
        this.loggingService.log(
          '⏳ Action check already running, skipping interval tick',
          'DEBUG',
          'actions',
        );
        return;
      }

      this.actionsCheckInFlight = true;
      this.checkForPendingActions()
        .catch((error) => {
          this.loggingService.log(
            `❌ Action interval failed: ${error instanceof Error ? error.message : String(error)}`,
            'ERROR',
            'actions',
          );
        })
        .finally(() => {
          this.actionsCheckInFlight = false;
        });
    }, 60000); // Every 60 seconds

    // Initial check
    setTimeout(() => {
      if (this.actionsCheckInFlight) {
        return;
      }

      this.actionsCheckInFlight = true;
      this.checkForPendingActions()
        .catch((error) => {
          this.loggingService.log(
            `❌ Initial action check failed: ${error instanceof Error ? error.message : String(error)}`,
            'ERROR',
            'actions',
          );
        })
        .finally(() => {
          this.actionsCheckInFlight = false;
        });
    }, 5000); // Start checking after 5 seconds of application boot
  }

  /**
   * Check for any pending actions from the API
   */
  async checkForPendingActions(): Promise<void> {
    try {
      // Skip if already processing actions
      if (this.isProcessingActions) {
        this.loggingService.log(
          '⏳ Already processing actions, skipping check',
          'DEBUG',
          'actions',
        );
        return;
      }

      // Get minerId from config
      const config = await this.configService.getConfig();
      if (!config?.minerId) {
        this.loggingService.log(
          '❌ Cannot check actions: No minerId found',
          'ERROR',
          'actions',
        );
        return;
      }
      this.loggingService.log(
        '🔍 Checking for pending actions...',
        'DEBUG',
        'actions',
        { minerId: config.minerId },
      );
      this.isProcessingActions = true;

      // Set a maximum timeout for the entire action check process
      const actionCheckTimeout = setTimeout(() => {
        this.loggingService.log(
          '⏰ Action check timed out after 30 seconds, resetting processing flag',
          'WARN',
          'actions',
        );
        this.isProcessingActions = false;
      }, 30000); // 30 second timeout

      try {
        // Fetch pending actions from API - this will use the miners-actions/miner/:minerId/pending endpoint
        const response = await withTimeout(
          this.apiService.getPendingMinerActions(config.minerId),
          15000,
          'Pending actions fetch timeout after 15 seconds',
        );
        const actions = response as unknown as MinerAction[];

        clearTimeout(actionCheckTimeout); // Clear timeout if successful

        if (!actions || actions.length === 0) {
          this.loggingService.log(
            '✅ No pending actions found',
            'DEBUG',
            'actions',
          );
          this.isProcessingActions = false;
          return;
        }

        this.loggingService.log(
          `🔔 Found ${actions.length} pending action(s)`,
          'INFO',
          'actions',
        );

        // Process each action in sequence
        for (const action of actions) {
          await this.processAction(action);
        }
      } catch (apiError) {
        clearTimeout(actionCheckTimeout);
        throw apiError; // Re-throw to be handled by outer catch
      }
    } catch (error) {
      const message = errMessage(error);
      if (message.includes('timeout')) {
        this.loggingService.log(
          `⏰ Action check timed out: ${message}`,
          'WARN',
          'actions',
        );
      } else {
        this.loggingService.log(
          `❌ Error checking for actions: ${message}`,
          'ERROR',
          'actions',
        );
      }
    } finally {
      this.isProcessingActions = false;
    }
  }

  /**
   * Process a single action
   */
  async processAction(action: MinerAction): Promise<void> {
    try {
      this.loggingService.log(
        `🎬 Processing action: ${action._id} - ${action.command}`,
        'INFO',
        'actions',
        { actionId: action._id, command: action.command },
      );

      // Check if benchmark mode is active before executing critical actions
      if (await this.shouldSkipActionDuringBenchmark(action.command)) {
        const message = `Action ${action.command} skipped - benchmark mode is active`;
        this.loggingService.log(`🚫 ${message}`, 'WARN', 'actions');

        // Mark action as failed with specific reason
        await this.apiService.updateMinerActionStatus(
          action._id,
          MinerActionStatus.FAILED,
          message,
        );
        return;
      }

      // Mark action as in progress
      await this.apiService.updateMinerActionStatus(
        action._id,
        MinerActionStatus.IN_PROGRESS,
      );

      // Execute the command
      switch (action.command) {
        case MinerActionCommand.RESTART_MINER:
          await this.restartMiner();
          break;
        case MinerActionCommand.RESTART_DEVICE:
          await this.restartDevice();
          break;
        case MinerActionCommand.UPDATE_SOFTWARE:
          await this.systemUpdate.updateSoftware();
          break;
        case MinerActionCommand.RELOAD_CONFIG:
          await this.reloadConfig();
          break;
        case MinerActionCommand.STOP_MINING:
          await this.stopMining();
          break;
        case MinerActionCommand.START_MINING:
          await this.startMining();
          break;
        case MinerActionCommand.TORCH_ON:
          await this.torchService.toggleTorch(true);
          break;
        case MinerActionCommand.TORCH_OFF:
          await this.torchService.toggleTorch(false);
          break;
        default:
          throw new Error(`Unknown command: ${String(action.command)}`);
      }

      // Mark action as completed
      await this.apiService.updateMinerActionStatus(
        action._id,
        MinerActionStatus.COMPLETED,
      );
      this.loggingService.log(
        `✅ Action completed: ${action._id}`,
        'INFO',
        'actions',
      );
    } catch (error) {
      this.loggingService.log(
        `❌ Action failed: ${action._id} - ${errMessage(error)}`,
        'ERROR',
        'actions',
      );
      // Mark action as failed with error message
      await this.apiService.updateMinerActionStatus(
        action._id,
        MinerActionStatus.FAILED,
        errMessage(error),
      );
    }
  }

  /**
   * Check if an action should be skipped during benchmark mode
   */
  private async shouldSkipActionDuringBenchmark(
    command: MinerActionCommand,
  ): Promise<boolean> {
    const isBenchmarkActive = await this.configService.getBenchmarkFlag();

    if (!isBenchmarkActive) {
      return false; // Not in benchmark mode, allow all actions
    }

    // Define actions that should be blocked during benchmark mode
    const blockedActions = [
      MinerActionCommand.RESTART_MINER,
      MinerActionCommand.RESTART_DEVICE,
      MinerActionCommand.UPDATE_SOFTWARE,
      MinerActionCommand.STOP_MINING,
      MinerActionCommand.START_MINING,
    ];

    const shouldSkip = blockedActions.includes(command);

    if (shouldSkip) {
      this.loggingService.log(
        `🚫 Blocking ${command} action - benchmark mode is active`,
        'WARN',
        'actions',
      );
    }

    return shouldSkip;
  }

  /**
   * Implementation of different actions
   */
  async restartMiner(): Promise<void> {
    this.loggingService.log(
      '🔄 Executing restart_miner action',
      'INFO',
      'actions',
    );
    await this.minerManagerService.restartMiner();
  }

  async restartDevice(): Promise<void> {
    this.loggingService.log(
      '🔄 Executing restart_device action',
      'INFO',
      'actions',
    );

    try {
      // Use the injected OsDetectionService (was: manual `new` of a second instance)
      const osType = this.osDetectionService.detectOS();

      this.loggingService.log(
        `🖥️ Restarting device on ${osType} platform`,
        'INFO',
        'actions',
      );

      // Use different commands based on OS
      switch (osType) {
        case 'termux':
          // In Termux, we need to use special commands to reboot
          this.loggingService.log(
            'Using Termux-specific reboot commands',
            'DEBUG',
            'actions',
          );

          try {
            // Try multiple reboot methods in sequence until one works

            // First try with su if available (for rooted devices)
            try {
              this.loggingService.log(
                'Attempting reboot with su (root)',
                'DEBUG',
                'actions',
              );
              await withTimeout(
                execAsync('su -c reboot'),
                15000,
                'Su reboot timeout after 15 seconds',
              );
              return; // If successful, exit early
            } catch (suError) {
              this.loggingService.log(
                'Su reboot failed (device likely not rooted), trying ADB method',
                'DEBUG',
                'actions',
              );
            }

            // Next try with ADB if available
            try {
              // First check if ADB is available and connected
              this.loggingService.log(
                'Checking ADB availability and device connection',
                'DEBUG',
                'actions',
              );

              // Check if adb command exists with timeout protection
              await withTimeout(
                execAsync('command -v adb'),
                5000,
                'ADB check timeout after 5 seconds',
              );

              // Check if device is connected to ADB with timeout protection
              const adbDevices = (await withTimeout(
                execAsync('adb devices'),
                10000,
                'ADB devices timeout after 10 seconds',
              )) as any;
              const deviceLines = adbDevices.stdout
                .split('\n')
                .filter(
                  (line: string) =>
                    line.trim() &&
                    !line.includes('List of devices') &&
                    line.includes('device'),
                );

              if (deviceLines.length === 0) {
                throw new Error('No ADB devices connected');
              }

              this.loggingService.log(
                `Found ${deviceLines.length} ADB device(s) connected, attempting reboot`,
                'INFO',
                'actions',
              );

              // Try adb reboot (more direct than adb shell reboot)
              await execAsync('adb reboot');
              this.loggingService.log(
                '✅ ADB reboot command sent successfully',
                'INFO',
                'actions',
              );
              return; // If successful, exit early
            } catch (adbError) {
              this.loggingService.log(
                `ADB reboot failed: ${adbError.message}`,
                'DEBUG',
                'actions',
              );

              // Fallback: try adb shell reboot as secondary method
              try {
                this.loggingService.log(
                  'Trying ADB shell reboot as fallback',
                  'DEBUG',
                  'actions',
                );
                await execAsync('adb shell reboot');
                this.loggingService.log(
                  '✅ ADB shell reboot command sent successfully',
                  'INFO',
                  'actions',
                );
                return;
              } catch (adbShellError) {
                this.loggingService.log(
                  `ADB shell reboot also failed: ${adbShellError.message}`,
                  'DEBUG',
                  'actions',
                );
              }
            }

            // Fallback to Android broadcast method
            this.loggingService.log(
              'All root/ADB methods failed, using Android broadcast reboot command',
              'DEBUG',
              'actions',
            );
            await execAsync(
              'am broadcast --user 0 -a android.intent.action.ACTION_SHUTDOWN || termux-toast "Reboot attempted"',
            );
          } catch (fallbackError) {
            this.loggingService.log(
              `All reboot methods failed: ${fallbackError.message}`,
              'WARN',
              'actions',
            );
            throw fallbackError;
          }
          break;

        case 'raspberry-pi':
        case 'linux':
        default:
          // Standard Linux reboot with a delay
          this.loggingService.log(
            'Using standard Linux reboot command',
            'DEBUG',
            'actions',
          );
          await execAsync('sleep 5 && reboot');
      }

      this.loggingService.log(
        '📱 Reboot command executed, device should restart shortly',
        'INFO',
        'actions',
      );
    } catch (error) {
      this.loggingService.log(
        `❌ Reboot failed: ${errMessage(error)}`,
        'ERROR',
        'actions',
      );
      throw error; // Re-throw the error to mark the action as failed
    }
  }

  // Helper method to check if running in Termux

  async reloadConfig(): Promise<void> {
    this.loggingService.log(
      '🔄 Executing reload_config action',
      'INFO',
      'actions',
    );
    await this.configService.forceSyncWithApi();
  }

  async stopMining(): Promise<void> {
    this.loggingService.log(
      '⏹️ Executing stop_mining action',
      'INFO',
      'actions',
    );

    // Pass true to indicate this is a manual stop by user.
    // Await the result so the action is only marked COMPLETED after the miner
    // actually stopped; a failure must surface as FAILED (via the caller's
    // catch) instead of being swallowed as an unhandled rejection.
    const stopped = await this.minerManagerService.stopMiner(true);
    if (!stopped) {
      throw new Error('Failed to stop miner');
    }

    this.loggingService.log(
      '✋ Mining manually stopped by user action',
      'INFO',
      'actions',
    );
  }

  async startMining(): Promise<void> {
    this.loggingService.log(
      '▶️ Executing start_mining action',
      'INFO',
      'actions',
    );
    await this.minerManagerService.startMiner();
  }

  /**
   * Clean up on application shutdown
   */
  onApplicationShutdown() {
    if (this.actionsInterval) {
      clearInterval(this.actionsInterval);
      this.actionsInterval = undefined;
      this.loggingService.log(
        '🛑 Actions monitoring stopped',
        'INFO',
        'actions',
      );
    }
  }
}
