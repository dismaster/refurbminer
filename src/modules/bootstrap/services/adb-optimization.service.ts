import { Injectable } from '@nestjs/common';
import { LoggingService } from '../../logging/logging.service';
import { execCommand } from '../../../shared/utils/exec-command.util';

/**
 * ADB optimization service — extracted from BootstrapService (G1 refactor).
 *
 * Handles ADB availability detection, diagnostics, and power/performance
 * optimizations via ADB commands.
 */
@Injectable()
export class AdbOptimizationService {
  constructor(private readonly loggingService: LoggingService) {}

  /** Setup ADB optimizations for Termux */
  async setupAdbOptimizations(): Promise<void> {
    try {
      this.loggingService.log(
        'Checking ADB availability on Termux...',
        'INFO',
        'bootstrap',
      );

      // Check if ADB is installed
      try {
        await execCommand('command -v adb', { stdio: 'ignore' });
      } catch {
        this.loggingService.log(
          'ADB not found, skipping power optimizations',
          'INFO',
          'bootstrap',
        );
        return;
      }

      // Enhanced ADB cleanup - kill any stuck processes and clean up sockets
      try {
        await execCommand('pkill -f adb 2>/dev/null || true', {
          stdio: 'ignore',
        });
        await execCommand('adb kill-server 2>/dev/null || true', {
          stdio: 'ignore',
        });
        await execCommand('rm -f /tmp/adb.*.log 2>/dev/null || true', {
          stdio: 'ignore',
        });
        this.loggingService.log('ADB cleanup completed', 'DEBUG', 'bootstrap');
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        this.loggingService.log(
          `ADB cleanup had issues: ${errorMessage}`,
          'DEBUG',
          'bootstrap',
        );
      }

      // Check for common ADB failure indicators
      const adbDiagnostics = await this.performAdbDiagnostics();
      if (!adbDiagnostics.canProceed) {
        this.loggingService.log(
          `ADB compatibility issues detected: ${adbDiagnostics.reason}. Skipping optimizations.`,
          'WARN',
          'bootstrap',
        );
        return;
      }

      // Start ADB and check if it can connect to the device
      let adbWorks = false;
      let lastError = '';

      // First attempt: Try ADB directly with enhanced error detection
      try {
        const deviceOutput = (
          await execCommand('adb get-state', {
            timeout: 6000,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        ).trim();

        if (deviceOutput === 'device') {
          adbWorks = true;
          this.loggingService.log(
            'ADB connection established successfully',
            'INFO',
            'bootstrap',
          );
        }
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        lastError = errorMessage;

        // Check for specific error patterns
        if (errorMessage.includes('libusb')) {
          this.loggingService.log(
            'ADB hardware access (libusb) failed - device may not support USB debugging features',
            'DEBUG',
            'bootstrap',
          );
        } else if (errorMessage.includes('Address already in use')) {
          this.loggingService.log(
            'ADB socket conflict detected - multiple daemon instances',
            'DEBUG',
            'bootstrap',
          );
        } else {
          this.loggingService.log(
            `ADB not connected: ${errorMessage}`,
            'DEBUG',
            'bootstrap',
          );
        }

        // Second attempt: More aggressive restart with better error handling
        if (
          !errorMessage.includes('libusb') &&
          !errorMessage.includes('LIBUSB_ERROR_IO')
        ) {
          try {
            // More thorough cleanup
            await execCommand('pkill -9 -f adb 2>/dev/null || true', {
              stdio: 'ignore',
            });
            await new Promise((resolve) => setTimeout(resolve, 1500));

            this.loggingService.log(
              'Attempting ADB server restart with clean slate...',
              'DEBUG',
              'bootstrap',
            );

            // Try a simpler test command
            const result = (
              await execCommand('adb shell echo "test"', {
                timeout: 10000,
              })
            ).trim();

            if (result.includes('test')) {
              adbWorks = true;
              this.loggingService.log(
                'ADB connection established after aggressive restart',
                'INFO',
                'bootstrap',
              );
            }
          } catch (restartError) {
            const restartErrorMessage =
              restartError instanceof Error
                ? restartError.message
                : String(restartError);
            this.loggingService.log(
              `ADB aggressive restart failed: ${restartErrorMessage}`,
              'DEBUG',
              'bootstrap',
            );

            // Final attempt: Check if we can at least see the device in list
            try {
              const devices = await execCommand('adb devices', {
                timeout: 5000,
              });

              const deviceLines = devices
                .split('\n')
                .filter(
                  (line) => line.trim() && !line.includes('List of devices'),
                )
                .filter(
                  (line) =>
                    line.includes('device') || line.includes('unauthorized'),
                );

              if (deviceLines.length > 0) {
                adbWorks = true;
                this.loggingService.log(
                  `ADB devices detected: ${deviceLines.length} device(s) found`,
                  'INFO',
                  'bootstrap',
                );
              }
            } catch (devicesError) {
              const devicesErrorMessage =
                devicesError instanceof Error
                  ? devicesError.message
                  : String(devicesError);
              this.loggingService.log(
                `ADB devices check failed: ${devicesErrorMessage}`,
                'DEBUG',
                'bootstrap',
              );
            }
          }
        }
      }

      if (!adbWorks) {
        // Provide more specific feedback based on the type of failure
        if (
          lastError.includes('libusb') ||
          lastError.includes('LIBUSB_ERROR_IO')
        ) {
          this.loggingService.log(
            'ADB hardware access unavailable on this device (libusb initialization failed). This is common on some Android devices and can be safely ignored.',
            'INFO',
            'bootstrap',
          );
        } else if (lastError.includes('Address already in use')) {
          this.loggingService.log(
            'ADB daemon conflicts detected. Power optimizations skipped to avoid system instability.',
            'WARN',
            'bootstrap',
          );
        } else {
          this.loggingService.log(
            'ADB is installed but no devices are connected, skipping optimizations',
            'WARN',
            'bootstrap',
          );
        }
        return;
      }

      // ADB is working - run optimization commands with better error categorization
      this.loggingService.log(
        'Applying power and performance optimizations via ADB...',
        'INFO',
        'bootstrap',
      );

      const adbCommands = [
        {
          cmd: 'adb shell dumpsys battery set level 100',
          desc: 'Battery level optimization',
        },
        {
          cmd: 'adb shell svc power stayon true',
          desc: 'Keep screen/CPU active',
        },
        {
          cmd: 'adb shell dumpsys deviceidle whitelist +com.termux.boot',
          desc: 'Termux boot whitelist',
        },
        {
          cmd: 'adb shell dumpsys deviceidle whitelist +com.termux',
          desc: 'Termux app whitelist',
        },
        {
          cmd: 'adb shell dumpsys deviceidle whitelist +com.termux.api',
          desc: 'Termux API whitelist',
        },
        {
          cmd: 'adb shell settings put global system_capabilities 100',
          desc: 'System capabilities optimization',
        },
        {
          cmd: 'adb shell settings put global sem_enhanced_cpu_responsiveness 1',
          desc: 'Enhanced CPU responsiveness',
        },
        {
          cmd: 'adb shell settings put global wifi_sleep_policy 2',
          desc: 'WiFi sleep optimization',
        },
      ];

      let successCount = 0;
      let criticalFailures = 0;

      for (const { cmd, desc } of adbCommands) {
        try {
          await execCommand(cmd, {
            timeout: 4000,
            stdio: ['ignore', 'ignore', 'pipe'],
          });
          successCount++;
          this.loggingService.log(`✓ ${desc}`, 'DEBUG', 'bootstrap');
        } catch (cmdError) {
          const cmdErrorMessage =
            cmdError instanceof Error ? cmdError.message : String(cmdError);

          // Count critical failures (permission/system issues vs minor ones)
          if (
            cmdErrorMessage.includes('permission') ||
            cmdErrorMessage.includes('denied')
          ) {
            criticalFailures++;
            this.loggingService.log(
              `✗ ${desc}: Permission denied (requires root/system access)`,
              'DEBUG',
              'bootstrap',
            );
          } else {
            this.loggingService.log(
              `✗ ${desc}: ${cmdErrorMessage}`,
              'DEBUG',
              'bootstrap',
            );
          }
        }
      }

      if (successCount > 0) {
        this.loggingService.log(
          `✅ Power optimizations applied: ${successCount}/${adbCommands.length} succeeded`,
          'INFO',
          'bootstrap',
        );
      } else {
        this.loggingService.log(
          `⚠️ No power optimizations could be applied (${criticalFailures} permission issues)`,
          'WARN',
          'bootstrap',
        );
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.loggingService.log(
        `ADB optimization process failed: ${errorMessage}`,
        'WARN',
        'bootstrap',
      );
      // Continue execution despite failures
    }
  }

  /**
   * Perform ADB diagnostics to detect common failure scenarios
   */
  private async performAdbDiagnostics(): Promise<{
    canProceed: boolean;
    reason: string;
  }> {
    try {
      // Test 1: Check if we can run adb version (basic functionality)
      try {
        const versionOutput = await execCommand('adb version', {
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        if (!versionOutput.includes('Android Debug Bridge')) {
          return { canProceed: false, reason: 'ADB version check failed' };
        }
      } catch (versionError) {
        return {
          canProceed: false,
          reason: 'ADB binary is corrupted or incompatible',
        };
      }

      // Test 2: Quick daemon start test to detect immediate failures
      try {
        await execCommand('timeout 3 adb start-server 2>&1', {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (startError) {
        const errorMsg =
          startError instanceof Error ? startError.message : String(startError);

        if (errorMsg.includes('libusb') || errorMsg.includes('LIBUSB_ERROR')) {
          return {
            canProceed: false,
            reason: 'Hardware access (libusb) unavailable on this device',
          };
        }

        if (errorMsg.includes('Address already in use')) {
          return { canProceed: false, reason: 'ADB daemon conflicts detected' };
        }
      }

      return { canProceed: true, reason: 'ADB appears functional' };
    } catch (diagError) {
      return { canProceed: false, reason: 'ADB diagnostics failed' };
    }
  }
}
