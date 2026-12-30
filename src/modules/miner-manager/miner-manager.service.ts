import {
  Injectable,
  OnModuleInit,
  OnApplicationShutdown,
} from '@nestjs/common';
import { execCommand as execCommandUtil } from '../../shared/utils/exec-command.util';
import { LoggingService } from '../logging/logging.service';
import { FlightsheetService } from '../flightsheet/flightsheet.service';
import { ConfigService } from '../config/config.service';
import { ApiCommunicationService } from '../api-communication/api-communication.service';
import { MinerSoftwareService } from '../miner-software/miner-software.service';
import { NetworkMonitoringService } from '../device-monitoring/network-monitoring/network-monitoring.service';
import { spawn, ChildProcess } from 'child_process';
import { withTimeout } from '../../shared/utils/async-timeout.util';
import { fileExists as fileExistsUtil } from '../../shared/utils/file-exists.util';
import { MinerErrorTrackerService } from './services/miner-error-tracker.service';
import { MinerOutputAnalyzerService } from './services/miner-output-analyzer.service';
import {
  MinerScreenService,
  MINER_SCREEN_SESSION,
} from './services/miner-screen.service';
import {
  timeToMinutes,
  isWithinRestartWindow,
} from '../../shared/utils/time-range.util';
import * as fs from 'fs';
import * as path from 'path';

@Injectable()
export class MinerManagerService
  implements OnModuleInit, OnApplicationShutdown
{
  private static isInitialized = false;
  private minerProcess?: ChildProcess;

  // Consolidated monitoring
  private mainMonitoringInterval?: NodeJS.Timeout;
  private healthCheckInterval?: NodeJS.Timeout;
  private cleanupInterval?: NodeJS.Timeout;

  // Monitoring cycle counters for staggered operations
  private monitoringCycle = 0;
  private monitoringCycleId = 0;
  private healthCheckCycleId = 0;
  private cleanupCycleId = 0;

  // Interval reentrancy guards
  private monitoringInFlight = false;
  private healthCheckInFlight = false;
  private cleanupInFlight = false;

  private isShuttingDown = false;

  private minerRunningCache?: { value: boolean; timestamp: number };
  private readonly MINER_RUNNING_TTL = 15000; // 15 seconds

  /**
   * Refresh the miner-running cache by performing a real check.
   *
   * The synchronous isMinerRunning() returns false on a cold/expired cache,
   * which is wrong for decision points that run in async contexts (bootstrap,
   * benchmark auto-start) — a cold cache would make it start a miner that is
   * already running. Call this before such decisions to get an accurate value.
   */
  private async refreshMinerRunning(): Promise<boolean> {
    return this.isMinerRunningAsync();
  }

  private lastScheduleCheck: Date | null = null;
  private crashCount = 0;
  private readonly MAX_CRASHES = 3;
  private lastCrashTime?: Date;

  // Add new properties to track manual stop status
  public isManuallyStoppedByUser = false;
  private manualStopTime?: Date;
  private readonly MANUAL_STOP_TIMEOUT = 10 * 60 * 1000; // 10 minutes

  // Add restart cooldown to prevent too frequent restarts
  private lastRestartTime?: Date;
  private readonly RESTART_COOLDOWN = 5 * 60 * 1000; // 5 minutes between restarts

  // Scheduled-restart matching: fire once per scheduled time per day, using a
  // small window so a missed 60s tick doesn't skip the restart entirely.
  private readonly RESTART_MATCH_WINDOW_MS = 2 * 60 * 1000; // 2 minutes
  private readonly firedScheduledRestarts = new Set<string>();

  // Track miner software changes to trigger restarts
  private currentMinerSoftware?: string;

  // Track benchmark mode activation for startup grace period
  private benchmarkStartTime?: Date;
  private lastBenchmarkStatus: boolean = false;
  private readonly BENCHMARK_STARTUP_GRACE = 2 * 60 * 1000; // 2 minutes grace period for benchmark startup

  // Prevent multiple simultaneous auto-starts
  // (retained for symmetry; no longer used by shouldBeMining)

  private lastMinerStartAt?: string;

  // Startup grace period to avoid false error reports right after restart
  private startupGraceUntil?: number;
  private readonly STARTUP_GRACE_PERIOD = 2 * 60 * 1000; // 2 minutes

  // Prevent duplicate flightsheet fetches during startup
  private isInitialStartup = true;

  constructor(
    private readonly loggingService: LoggingService,
    private readonly flightsheetService: FlightsheetService,
    private readonly configService: ConfigService,
    private readonly apiService: ApiCommunicationService,
    private readonly minerSoftwareService: MinerSoftwareService,
    private readonly networkMonitoringService: NetworkMonitoringService,
    private readonly errorTracker: MinerErrorTrackerService,
    private readonly screenService: MinerScreenService,
    private readonly analyzer: MinerOutputAnalyzerService,
  ) {
    // Wire the API-report callback (needs lifecycle state kept here)
    this.errorTracker.setReporter((message) => {
      void this.logMinerError(message);
    });
  }

  onModuleInit() {
    if (MinerManagerService.isInitialized) {
      this.loggingService.log(
        '⚠️ MinerManager already initialized, skipping...',
        'WARN',
        'miner-manager',
      );
      return;
    }

    MinerManagerService.isInitialized = true;
    this.startupGraceUntil = Date.now() + this.STARTUP_GRACE_PERIOD;
    this.loggingService.log(
      '🚀 MinerManager initializing...',
      'INFO',
      'miner-manager',
    );

    this.clearIntervals();
    this.initializeMonitoring();
    // The miner will be started by triggerInitialFlightsheetFetchAndStart after bootstrap completes.
  }

  private clearIntervals(): void {
    if (this.mainMonitoringInterval) {
      clearInterval(this.mainMonitoringInterval);
      this.mainMonitoringInterval = undefined;
    }
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = undefined;
    }
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }
  }

  private initializeMonitoring(): void {
    // Consolidated main monitoring interval - staggered operations
    this.mainMonitoringInterval = setInterval(() => {
      void this.runMonitoringCycle();
    }, 60000); // Every 1 minute

    // More frequent health check interval to catch miner crashes quickly
    this.healthCheckInterval = setInterval(() => {
      void this.runHealthCheck();
    }, 30000); // Every 30 seconds for responsive crash detection

    // Cleanup interval - runs every hour
    this.cleanupInterval = setInterval(() => {
      void this.runCleanup();
    }, 3600000); // Every hour

    // Run initial checks
    void this.runMonitoringCycle();
    void this.checkSchedules();
    void this.dumpScheduleStatus();

    // Log configuration for monitoring intervals
    this.loggingService.log(
      '🔧 Monitoring configured: Unified monitoring every 1 minute, health check every 30 seconds, cleanup every hour',
      'INFO',
      'miner-manager',
    );
  }

  /**
   * Perform staggered monitoring operations to reduce resource contention
   */
  private async performStaggeredMonitoring(): Promise<void> {
    try {
      this.monitoringCycle++;
      const cycle = this.monitoringCycle % 3; // 3-minute cycle for additional operations

      // CRITICAL: Always sync config FIRST to get latest miningCpus before flightsheet check
      this.loggingService.log(
        '🔄 Syncing config from backend API...',
        'DEBUG',
        'miner-manager',
      );

      // Add timeout protection for config sync to prevent hanging
      try {
        await withTimeout(
          this.configService.syncConfigWithApi(),
          30000,
          'Config sync timeout after 30 seconds',
        );
      } catch (error: any) {
        if (error.message?.includes('timeout')) {
          this.loggingService.log(
            '⏰ Config sync timed out after 30 seconds, continuing with cached config',
            'WARN',
            'miner-manager',
          );
        } else {
          this.loggingService.log(
            `❌ Config sync failed: ${error.message}`,
            'ERROR',
            'miner-manager',
          );
        }
        // Continue with cached config instead of failing completely
      }

      // CRITICAL: Check flightsheet AFTER config sync to use updated miningCpus
      // Skip flightsheet fetch during initial startup - bootstrap will handle it
      if (this.isInitialStartup) {
        this.loggingService.log(
          '🔄 Skipping flightsheet check during initial startup - bootstrap will handle first fetch',
          'DEBUG',
          'miner-manager',
        );
      } else {
        this.loggingService.log(
          '🔄 Checking for flightsheet updates...',
          'DEBUG',
          'miner-manager',
        );
        const updated = await this.fetchAndUpdateFlightsheet();
        if (updated) {
          const config = await this.configService.getConfig();
          if (!config?.benchmark) {
            await this.logMinerError('Flightsheet changed, restarting miner');
          } else {
            this.loggingService.log(
              '🧪 Benchmark active - skipping flightsheet change error report',
              'DEBUG',
              'miner-manager',
            );
          }
          void this.restartMiner();
        }
      }

      // Check if miner software changed and restart if needed
      await this.checkMinerSoftwareChange();

      // CRITICAL: Always check schedules every minute
      await this.checkSchedules();

      // Optional staggered operations to reduce load
      switch (cycle) {
        case 0: {
          // Cycle 0: Additional logging or maintenance
          this.loggingService.log(
            '🔄 Performing cycle 0 maintenance...',
            'DEBUG',
            'miner-manager',
          );
          break;
        }

        case 1: {
          // Cycle 1: Additional checks if needed
          break;
        }

        default: {
          // Other cycles: Reserved for future use
          break;
        }
      }
    } catch (error) {
      this.loggingService.log(
        `⚠️ Monitoring cycle failed: ${error instanceof Error ? error.message : String(error)}`,
        'WARN',
        'miner-manager',
      );
    }
  }

  private async runMonitoringCycle(): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }

    this.monitoringCycleId++;
    this.loggingService.log(
      `🔁 Monitoring cycle ${this.monitoringCycleId} started`,
      'DEBUG',
      'miner-manager',
      { cycleId: this.monitoringCycleId },
    );
    if (this.monitoringInFlight) {
      this.loggingService.log(
        '⏳ Monitoring cycle already running, skipping interval tick',
        'DEBUG',
        'miner-manager',
      );
      return;
    }

    this.monitoringInFlight = true;
    try {
      await this.performStaggeredMonitoring();
    } catch (error) {
      this.loggingService.log(
        `❌ Monitoring cycle failed: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'miner-manager',
      );
    } finally {
      this.monitoringInFlight = false;
    }
  }

  /**
   * Perform periodic cleanup to prevent resource leaks
   */
  private async performCleanup(): Promise<void> {
    try {
      // Clean up old log files and storage files
      await this.cleanupOldFiles();

      // Force garbage collection if available
      if (global.gc) {
        global.gc();
      }

      this.loggingService.log(
        '🧹 Periodic cleanup completed',
        'DEBUG',
        'miner-manager',
      );
    } catch (error) {
      this.loggingService.log(
        `Cleanup error: ${error instanceof Error ? error.message : String(error)}`,
        'WARN',
        'miner-manager',
      );
    }
  }

  private async runCleanup(): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }

    this.cleanupCycleId++;
    this.loggingService.log(
      `🧹 Cleanup cycle ${this.cleanupCycleId} started`,
      'DEBUG',
      'miner-manager',
    );
    if (this.cleanupInFlight) {
      this.loggingService.log(
        '⏳ Cleanup already running, skipping interval tick',
        'DEBUG',
        'miner-manager',
      );
      return;
    }

    this.cleanupInFlight = true;
    try {
      await this.performCleanup();
    } catch (error) {
      this.loggingService.log(
        `❌ Cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'miner-manager',
      );
    } finally {
      this.cleanupInFlight = false;
    }
  }

  /**
   * Clean up old storage files
   */
  private async cleanupOldFiles(): Promise<void> {
    try {
      const storageDir = 'storage';
      if (!(await this.fileExists(storageDir))) return;

      const files = await fs.promises.readdir(storageDir);
      const now = Date.now();
      const oneHourAgo = now - 60 * 60 * 1000;

      let cleanedCount = 0;
      for (const file of files) {
        if (!file.startsWith('miner-output-')) {
          continue;
        }

        const filePath = path.join(storageDir, file);
        try {
          const stats = await fs.promises.stat(filePath);
          if (stats.mtime.getTime() < oneHourAgo) {
            await fs.promises.unlink(filePath);
            cleanedCount++;
          }
        } catch {
          // Ignore cleanup errors for individual files
        }
      }

      if (cleanedCount > 0) {
        this.loggingService.log(
          `🧹 Cleaned up ${cleanedCount} old miner output files`,
          'DEBUG',
          'miner-manager',
        );
      }
    } catch (error) {
      // Ignore cleanup errors
    }
  }

  /**
   * Check if miner software has changed and restart if needed
   */
  private async checkMinerSoftwareChange(): Promise<void> {
    try {
      const config = await this.configService.getConfig();
      if (!config || !config.minerSoftware) {
        return;
      }

      const newMinerSoftware = config.minerSoftware;

      // If this is the first check, just store the current software
      if (!this.currentMinerSoftware) {
        this.currentMinerSoftware = newMinerSoftware;
        this.loggingService.log(
          `🔧 Initial miner software detected: ${newMinerSoftware}`,
          'DEBUG',
          'miner-manager',
        );
        return;
      }

      // Check if miner software has changed
      if (this.currentMinerSoftware !== newMinerSoftware) {
        this.loggingService.log(
          `🔄 Miner software changed: ${this.currentMinerSoftware} → ${newMinerSoftware}`,
          'INFO',
          'miner-manager',
        );

        // Update the current software
        this.currentMinerSoftware = newMinerSoftware;

        // Stop the current miner and start the new one
        if (await this.isMinerRunningAsync()) {
          this.loggingService.log(
            '⚠️ Stopping current miner due to software change...',
            'INFO',
            'miner-manager',
          );

          const stopped = await this.stopMiner();
          if (!stopped) {
            this.loggingService.log(
              '❌ Failed to stop current miner for software change',
              'ERROR',
              'miner-manager',
            );
            return;
          }
        }

        // Clear any cached endpoints since we're switching miner types
        this.clearMinerApiCache();

        // Start the new miner
        this.loggingService.log(
          `🚀 Starting new miner: ${newMinerSoftware}`,
          'INFO',
          'miner-manager',
        );

        const started = await this.startMiner();
        if (started) {
          this.loggingService.log(
            `✅ Successfully switched to ${newMinerSoftware}`,
            'INFO',
            'miner-manager',
          );
        } else {
          this.loggingService.log(
            `❌ Failed to start new miner: ${newMinerSoftware}`,
            'ERROR',
            'miner-manager',
          );
        }
      }
    } catch (error) {
      this.loggingService.log(
        `❌ Error checking miner software change: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'miner-manager',
      );
    }
  }

  /**
   * Clear cached miner API endpoints when switching miners
   */
  private clearMinerApiCache(): void {
    // Cache clearing will be handled by the API utility automatically
    // when it detects a different miner type
    this.loggingService.log(
      '🗑️ Miner API cache will be refreshed on next API call',
      'DEBUG',
      'miner-manager',
    );
  }

  private async checkMinerHealth(): Promise<void> {
    try {
      // Don't treat as crash if miner was manually stopped
      if (this.isManuallyStoppedByUser) {
        // After certain period (e.g., 10 minutes), reset the manual stop status
        const now = new Date();
        if (
          this.manualStopTime &&
          now.getTime() - this.manualStopTime.getTime() >
            this.MANUAL_STOP_TIMEOUT
        ) {
          this.loggingService.log(
            'ℹ️ Manual stop timeout expired, resuming normal monitoring',
            'INFO',
            'miner-manager',
          );
          this.isManuallyStoppedByUser = false;
          this.manualStopTime = undefined;
        } else {
          // Skip health check during manual stop period
          this.loggingService.log(
            'ℹ️ Miner is manually stopped, skipping health check',
            'DEBUG',
            'miner-manager',
          );
          return;
        }
      }

      const config = await this.configService.getConfig();
      const shouldBeMining = await this.shouldBeMining();
      const isMinerRunning = await this.isMinerRunningAsync();

      // Skip error reporting during startup grace period
      if (this.startupGraceUntil && Date.now() < this.startupGraceUntil) {
        this.loggingService.log(
          '⏳ Startup grace period active - skipping health check errors',
          'DEBUG',
          'miner-manager',
        );
        if (!isMinerRunning && shouldBeMining) {
          // Still attempt to start miner, just avoid error reporting
          const started = await this.startMiner();
          if (started) {
            this.loggingService.log(
              '✅ Miner started during startup grace period',
              'INFO',
              'miner-manager',
            );
            this.startupGraceUntil = undefined;
          }
        }
        return;
      }

      // Track benchmark mode activation for grace period
      const currentBenchmarkStatus = config?.benchmark ?? false;
      if (currentBenchmarkStatus !== this.lastBenchmarkStatus) {
        if (currentBenchmarkStatus) {
          this.benchmarkStartTime = new Date();
          this.loggingService.log(
            '🚀 Benchmark mode activated - starting grace period for miner startup',
            'INFO',
            'miner-manager',
          );
        } else {
          this.benchmarkStartTime = undefined;
          this.loggingService.log(
            '🔴 Benchmark mode deactivated',
            'INFO',
            'miner-manager',
          );
        }
        this.lastBenchmarkStatus = currentBenchmarkStatus;
      }

      // Check if we're in benchmark startup grace period
      const isInBenchmarkGracePeriod =
        this.benchmarkStartTime &&
        Date.now() - this.benchmarkStartTime.getTime() <
          this.BENCHMARK_STARTUP_GRACE;

      this.loggingService.log(
        `🔍 Health check: Should mine=${shouldBeMining}, Is running=${isMinerRunning}, Benchmark grace=${isInBenchmarkGracePeriod}`,
        'DEBUG',
        'miner-manager',
      );

      if (shouldBeMining && !isMinerRunning) {
        // Skip error reporting if we're in benchmark startup grace period
        if (isInBenchmarkGracePeriod) {
          this.loggingService.log(
            '⏳ Benchmark mode startup grace period active - skipping health check errors',
            'DEBUG',
            'miner-manager',
          );
          return;
        }

        this.crashCount++;
        const error = `Miner not running when it should be (Detection ${this.crashCount}/${this.MAX_CRASHES})`;
        this.loggingService.log(`⚠️ ${error}`, 'WARN', 'miner-manager');
        await this.logMinerError(error);

        if (this.crashCount >= this.MAX_CRASHES) {
          const criticalError =
            'Maximum detection count reached. Miner may have persistent issues.';
          this.loggingService.log(
            `❌ ${criticalError}`,
            'ERROR',
            'miner-manager',
          );
          await this.logMinerError(criticalError);
          // Reset crash count to allow future restart attempts
          this.crashCount = 0;
          this.lastCrashTime = new Date();
        }

        // Always try to restart when miner should be running but isn't
        this.loggingService.log(
          '🔄 Attempting to start miner immediately...',
          'INFO',
          'miner-manager',
        );
        const started = await this.startMiner();
        if (started) {
          this.loggingService.log(
            '✅ Miner successfully restarted by health check',
            'INFO',
            'miner-manager',
          );
          // Reset crash count on successful restart
          this.crashCount = 0;
          this.startupGraceUntil = undefined;
        } else {
          this.loggingService.log(
            '❌ Failed to restart miner in health check',
            'ERROR',
            'miner-manager',
          );
        }
      } else if (shouldBeMining && isMinerRunning) {
        // Enhanced health check: Check for errors in miner output
        const hasErrors = await this.checkMinerOutput();
        if (hasErrors) {
          // Check if we're in restart cooldown period
          const now = new Date();
          if (
            this.lastRestartTime &&
            now.getTime() - this.lastRestartTime.getTime() <
              this.RESTART_COOLDOWN
          ) {
            this.loggingService.log(
              '⏳ Restart cooldown active, skipping restart to prevent too frequent restarts',
              'DEBUG',
              'miner-manager',
            );
            return;
          }

          this.loggingService.log(
            '⚠️ Miner errors detected in output, restarting miner',
            'WARN',
            'miner-manager',
          );
          void this.restartMiner();
        } else {
          this.crashCount = 0;
          this.loggingService.log(
            '✅ Health check completed successfully - miner is running normally',
            'DEBUG',
            'miner-manager',
          );
        }
      } else {
        this.crashCount = 0;
      }
    } catch (error) {
      await this.logMinerError(
        `Health check failed: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack || '' : '',
      );
    }
  }

  private async runHealthCheck(): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }

    this.healthCheckCycleId++;
    this.loggingService.log(
      `🩺 Health check ${this.healthCheckCycleId} started`,
      'DEBUG',
      'miner-manager',
      { cycleId: this.healthCheckCycleId },
    );
    if (this.healthCheckInFlight) {
      this.loggingService.log(
        '⏳ Health check already running, skipping interval tick',
        'DEBUG',
        'miner-manager',
      );
      return;
    }

    this.healthCheckInFlight = true;
    try {
      await this.checkMinerHealth();
    } catch (error) {
      this.loggingService.log(
        `❌ Health check failed: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'miner-manager',
      );
    } finally {
      this.healthCheckInFlight = false;
    }
  }

  /**
   * Ensure storage directory exists and is writable
   */
  private async ensureStorageDirectory(): Promise<void> {
    try {
      const storagePath = 'storage';
      const exists = await this.fileExists(storagePath);
      if (!exists) {
        await fs.promises.mkdir(storagePath, { recursive: true });
        this.loggingService.log(
          '📁 Created storage directory for miner output files',
          'DEBUG',
          'miner-manager',
        );
      }
    } catch (error) {
      this.loggingService.log(
        `❌ Failed to create storage directory: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'miner-manager',
      );
      throw error;
    }
  }

  /**
   * Check miner screen session output for errors and connection issues
   */
  private async checkMinerOutput(): Promise<boolean> {
    try {
      // First, verify the screen session is actually running
      const isRunning = await this.isMinerRunningAsync();
      if (!isRunning) {
        this.loggingService.log(
          '⚠️ Miner screen session not found during health check',
          'DEBUG',
          'miner-manager',
        );
        return false;
      }

      // Detect which miner is running for appropriate health checks
      const minerSoftware = await this.configService.getMinerSoftware();
      this.loggingService.log(
        `🔍 Performing health check for ${minerSoftware || 'unknown'} miner`,
        'DEBUG',
        'miner-manager',
      );

      // Try in-memory capture first (faster, no disk I/O)
      let output = '';

      try {
        this.loggingService.log(
          `🚀 Attempting in-memory miner output capture`,
          'DEBUG',
          'miner-manager',
        );

        // Method 1: Direct file-based capture using screen hardcopy to temporary file
        const tempOutput1 = `storage/temp-output1-${Date.now()}.txt`;
        try {
          await this.execCommand(
            `screen -S ${MINER_SCREEN_SESSION} -X hardcopy ${tempOutput1}`,
            5000,
          );

          // Wait for file to be written
          await new Promise((resolve) => setTimeout(resolve, 500));

          if (await this.fileExists(tempOutput1)) {
            output = await fs.promises.readFile(tempOutput1, 'utf8');
            await this.safeUnlink(tempOutput1);

            this.loggingService.log(
              `✅ Successfully captured miner output via method 1 (${output.length} chars)`,
              'DEBUG',
              'miner-manager',
            );
          }
        } catch (error) {
          // Method 2: Alternative approach with different timeout
          try {
            const tempOutput2 = `storage/temp-output2-${Date.now()}.txt`;
            await this.execCommand(
              `screen -S ${MINER_SCREEN_SESSION} -X hardcopy ${tempOutput2}`,
              3000,
            );

            // Wait for file to be written
            await new Promise((resolve) => setTimeout(resolve, 300));

            if (await this.fileExists(tempOutput2)) {
              output = await fs.promises.readFile(tempOutput2, 'utf8');
              await this.safeUnlink(tempOutput2);

              this.loggingService.log(
                `✅ Successfully captured miner output via method 2 (${output.length} chars)`,
                'DEBUG',
                'miner-manager',
              );
            }
          } catch (altError) {
            this.loggingService.log(
              `⚠️ Alternative capture method failed: ${altError instanceof Error ? altError.message : String(altError)}`,
              'DEBUG',
              'miner-manager',
            );
          }
        }
      } catch (screenError) {
        this.loggingService.log(
          `⚠️ Primary capture failed: ${screenError instanceof Error ? screenError.message : String(screenError)}`,
          'DEBUG',
          'miner-manager',
        );
      }

      // Fallback to file-based method if in-memory capture failed
      if (!output) {
        this.loggingService.log(
          `📋 Falling back to file-based hardcopy method`,
          'DEBUG',
          'miner-manager',
        );

        try {
          // Ensure storage directory exists
          await this.ensureStorageDirectory();

          const hardcopyFile = `storage/miner-health-${Date.now()}.txt`;

          // Create hardcopy of screen session with timeout
          await this.execCommand(
            `screen -S ${MINER_SCREEN_SESSION} -X hardcopy ${hardcopyFile}`,
            10000,
          );

          // Wait for file to be written
          await new Promise((resolve) => setTimeout(resolve, 1000));

          if (await this.fileExists(hardcopyFile)) {
            output = await fs.promises.readFile(hardcopyFile, 'utf8');
            this.loggingService.log(
              `✅ Successfully captured miner output via file method (${output.length} chars)`,
              'DEBUG',
              'miner-manager',
            );
            await this.safeUnlink(hardcopyFile);
          } else {
            this.loggingService.log(
              `⚠️ Hardcopy file was not created: ${hardcopyFile}`,
              'WARN',
              'miner-manager',
            );
          }
        } catch (fileError) {
          this.loggingService.log(
            `⚠️ File-based hardcopy method failed: ${fileError instanceof Error ? fileError.message : String(fileError)}`,
            'WARN',
            'miner-manager',
          );
        }
      }

      // If file-based also failed, try final alternative approach with timeout
      if (!output) {
        this.loggingService.log(
          '⚠️ Primary methods failed, trying final alternative hardcopy approach',
          'DEBUG',
          'miner-manager',
        );

        try {
          // Alternative: Try to capture output to a temporary file with explicit timeout command
          const altHardcopyFile = `storage/miner-alt-${Date.now()}.txt`;
          await this.execCommand(
            `timeout 5 screen -S ${MINER_SCREEN_SESSION} -X hardcopy ${altHardcopyFile} 2>/dev/null`,
            10000,
          );

          // Wait a bit longer for the file
          await new Promise((resolve) => setTimeout(resolve, 1500));

          if (await this.fileExists(altHardcopyFile)) {
            output = await fs.promises.readFile(altHardcopyFile, 'utf8');
            this.loggingService.log(
              `✅ Successfully captured miner output with alternative approach (${output.length} chars)`,
              'DEBUG',
              'miner-manager',
            );
            await this.safeUnlink(altHardcopyFile);
          }
        } catch (altError) {
          this.loggingService.log(
            `⚠️ Alternative hardcopy method failed: ${altError instanceof Error ? altError.message : String(altError)}`,
            'DEBUG',
            'miner-manager',
          );
        }
      }

      // Final fallback: Check if we can at least detect the session is responsive
      if (!output) {
        this.loggingService.log(
          '⚠️ Could not capture miner output, checking session responsiveness',
          'DEBUG',
          'miner-manager',
        );

        // Check if the screen session is responsive by sending a simple command
        try {
          await this.execCommand(
            `screen -S ${MINER_SCREEN_SESSION} -X info`,
            5000,
          );
          // If we get here, the session exists but we can't read output
          // This is not necessarily an error, so return false (no errors detected)
          return false;
        } catch {
          // Session is not responsive, this might indicate a problem
          this.loggingService.log(
            '⚠️ Screen session appears unresponsive',
            'WARN',
            'miner-manager',
          );
          return true; // Consider this an error condition
        }
      }

      // If we have output, analyze it for errors
      if (output) {
        return await this.analyzer.analyzeOutput(output, minerSoftware);
      }

      return false;
    } catch (error) {
      this.loggingService.log(
        `❌ Error checking miner output: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'miner-manager',
      );
      return false;
    }
  }

  private async fileExists(filePath: string): Promise<boolean> {
    return fileExistsUtil(filePath);
  }

  private async safeUnlink(filePath: string): Promise<void> {
    try {
      await fs.promises.unlink(filePath);
    } catch {
      // Ignore cleanup errors
    }
  }

  public async shouldBeMining(): Promise<boolean> {
    const config = await this.configService.getConfig();
    if (!config) {
      this.loggingService.log(
        'ℹ️ No config available, defaulting to always mining',
        'DEBUG',
        'miner-manager',
      );
      return true;
    }

    // If benchmark is active, bypass all scheduling and always mine.
    // NOTE: this is a pure predicate. It must not start the miner as a side
    // effect — callers that need to ensure the miner is running (health check,
    // bootstrap) do so explicitly. Previously this fired startMiner() from a
    // setTimeout, which meant even a GET /status or GET /health query could
    // launch the miner.
    if (config.benchmark === true) {
      this.loggingService.log(
        '🚀 Benchmark mode active - bypassing schedules and ensuring mining',
        'DEBUG',
        'miner-manager',
      );
      return true;
    }

    if (!config.schedules.scheduledMining.enabled) {
      this.loggingService.log(
        'ℹ️ Scheduled mining disabled, mining allowed at any time',
        'DEBUG',
        'miner-manager',
      );
      return true;
    }

    const now = new Date();
    const currentDay = now
      .toLocaleString('en-US', { weekday: 'long' })
      .toLowerCase();
    const currentTime = now.toTimeString().split(' ')[0].substring(0, 5);

    this.loggingService.log(
      `🕒 Checking if mining should run at ${currentTime} on ${currentDay}`,
      'DEBUG',
      'miner-manager',
    );

    // No periods configured means no mining allowed
    if (
      !config.schedules.scheduledMining.periods ||
      config.schedules.scheduledMining.periods.length === 0
    ) {
      this.loggingService.log(
        '⚠️ No mining periods configured, mining not allowed',
        'DEBUG',
        'miner-manager',
      );
      return false;
    }

    const shouldMine = config.schedules.scheduledMining.periods.some(
      (period) => {
        // Skip if period doesn't have required properties
        if (
          !period.days ||
          !Array.isArray(period.days) ||
          !period.startTime ||
          !period.endTime
        ) {
          this.loggingService.log(
            `⚠️ Invalid period configuration: ${JSON.stringify(period)}`,
            'WARN',
            'miner-manager',
          );
          return false;
        }

        const inDay = period.days.includes(currentDay);
        const inTimeRange = this.isTimeInRange(
          currentTime,
          period.startTime,
          period.endTime,
        );

        if (inDay && inTimeRange) {
          this.loggingService.log(
            `✅ Current time ${currentTime} is within schedule ${period.startTime}-${period.endTime} on ${currentDay}`,
            'DEBUG',
            'miner-manager',
          );
          return true;
        }
        return false;
      },
    );

    if (!shouldMine) {
      this.loggingService.log(
        `❌ Current time ${currentTime} is outside of all scheduled mining periods`,
        'DEBUG',
        'miner-manager',
      );
    }

    return shouldMine;
  }

  public isMinerRunning(): boolean {
    const cached = this.getCachedMinerRunning();
    if (cached !== undefined) {
      return cached;
    }
    return false;
  }

  private async execCommand(
    command: string,
    timeout: number = 5000,
  ): Promise<string> {
    if (process.platform === 'win32' && command.includes('screen')) {
      this.loggingService.log(
        `⚠️ Skipping screen command on Windows: ${command}`,
        'DEBUG',
        'miner-manager',
      );
      return '';
    }

    if (
      command.includes('screen') &&
      !(await this.screenService.isScreenAvailable())
    ) {
      this.loggingService.log(
        `⚠️ Screen not available, skipping command: ${command}`,
        'DEBUG',
        'miner-manager',
      );
      return '';
    }

    return execCommandUtil(command, { timeout });
  }

  public async isMinerRunningAsync(): Promise<boolean> {
    try {
      if (process.platform === 'win32') {
        const isRunning =
          !!this.minerProcess && this.minerProcess.exitCode === null;
        this.updateMinerRunningCache(isRunning);
        return isRunning;
      }

      if (!(await this.screenService.isScreenAvailable())) {
        this.updateMinerRunningCache(false);
        return false;
      }

      const screenOutput = await this.execCommand('screen -ls', 5000);

      const sessionExists = screenOutput.includes(MINER_SCREEN_SESSION);

      if (!sessionExists) {
        this.loggingService.log(
          `📋 No screen session '${MINER_SCREEN_SESSION}' found`,
          'DEBUG',
          'miner-manager',
        );
        this.updateMinerRunningCache(false);
        return false;
      }

      const sessionLines = screenOutput.split('\n');
      for (const line of sessionLines) {
        if (line.includes(MINER_SCREEN_SESSION)) {
          if (line.includes('(Dead)')) {
            this.loggingService.log(
              `💀 Screen session '${MINER_SCREEN_SESSION}' is dead, cleaning up`,
              'WARN',
              'miner-manager',
            );
            await this.screenService.cleanupAllMinerSessions();
            this.updateMinerRunningCache(false);
            return false;
          }

          this.loggingService.log(
            `✅ Screen session '${MINER_SCREEN_SESSION}' is running: ${line.trim()}`,
            'DEBUG',
            'miner-manager',
          );
          this.updateMinerRunningCache(true);
          return true;
        }
      }

      this.updateMinerRunningCache(false);
      return false;
    } catch (error) {
      this.loggingService.log(
        `❌ Error checking miner status (async): ${error instanceof Error ? error.message : String(error)}`,
        'DEBUG',
        'miner-manager',
      );
      this.updateMinerRunningCache(false);
      return false;
    }
  }

  private updateMinerRunningCache(value: boolean): void {
    this.minerRunningCache = { value, timestamp: Date.now() };
  }

  private getCachedMinerRunning(): boolean | undefined {
    if (!this.minerRunningCache) {
      return undefined;
    }

    if (
      Date.now() - this.minerRunningCache.timestamp >
      this.MINER_RUNNING_TTL
    ) {
      return undefined;
    }

    return this.minerRunningCache.value;
  }

  public async startMiner(): Promise<boolean> {
    try {
      const miner = await this.configService.getMinerSoftware();
      if (!miner) {
        const error = 'Cannot start miner: No miner found in flightsheet';
        this.loggingService.log(`❌ ${error}`, 'ERROR', 'miner-manager');
        void this.logMinerError(error);
        return false;
      }

      const configPath = `apps/${miner}/config.json`;
      const minerExecutableBase = `apps/${miner}/${miner}`;
      const minerExecutable =
        process.platform === 'win32'
          ? `${minerExecutableBase}.exe`
          : minerExecutableBase;

      const configExists = await this.fileExists(configPath);
      const execExists = await this.fileExists(minerExecutable);

      if (!configExists || !execExists) {
        this.loggingService.log(
          `⚠️ Miner ${miner} not found. Attempting automatic installation...`,
          'WARN',
          'miner-manager',
        );
        this.loggingService.log(
          `  Initial check - Config: ${configPath} exists: ${configExists}`,
          'INFO',
          'miner-manager',
        );
        this.loggingService.log(
          `  Initial check - Executable: ${minerExecutable} exists: ${execExists}`,
          'INFO',
          'miner-manager',
        );

        // Attempt automatic installation
        const installSuccess = await this.installMinerIfMissing(miner);
        if (!installSuccess) {
          const error = `Cannot start miner: Failed to install ${miner}`;
          this.loggingService.log(`❌ ${error}`, 'ERROR', 'miner-manager');
          void this.logMinerError(error);
          return false;
        }

        // Check again after installation
        this.loggingService.log(
          `🔍 Post-installation verification for ${miner}...`,
          'INFO',
          'miner-manager',
        );
        const configExistsAfter = await this.fileExists(configPath);
        const execExistsAfter = await this.fileExists(minerExecutable);
        this.loggingService.log(
          `  Config path: ${configPath} - exists: ${configExistsAfter}`,
          'INFO',
          'miner-manager',
        );
        this.loggingService.log(
          `  Executable path: ${minerExecutable} - exists: ${execExistsAfter}`,
          'INFO',
          'miner-manager',
        );

        if (!configExistsAfter || !execExistsAfter) {
          const error = `Cannot start miner: Missing files at ${configPath} or ${minerExecutable} after installation`;
          this.loggingService.log(`❌ ${error}`, 'ERROR', 'miner-manager');
          void this.logMinerError(error);
          return false;
        }
      }

      // Clean up any existing miner sessions before starting a new one
      await this.screenService.cleanupAllMinerSessions();

      if (process.platform === 'win32') {
        this.minerProcess = spawn(minerExecutable, ['-c', configPath], {
          detached: true,
          stdio: 'ignore',
        });
        this.minerProcess.unref();
      } else {
        await this.execCommand(`chmod +x "${minerExecutable}"`);
        // Await the screen launch (previously fire-and-forget, so a failed
        // spawn was silently treated as success) and verify the session was
        // actually created before claiming the miner is running.
        await this.execCommand(
          `screen -dmS ${MINER_SCREEN_SESSION} "${minerExecutable}" -c "${configPath}"`,
        );

        const sessionCount = await this.screenService.waitForMinerSession();
        if (sessionCount === 0) {
          const error = `Miner session "${MINER_SCREEN_SESSION}" was not created by screen`;
          this.loggingService.log(`❌ ${error}`, 'ERROR', 'miner-manager');
          void this.logMinerError(error);
          return false;
        }
        // Session exists now: drop any stale availability cache.
        this.screenService.invalidateScreenAvailabilityCache();

        // If the miner dies right after launch (e.g. a broken libcurl on
        // Termux, issue #1), the restart loop would hide the real cause.
        // Give it a moment; if the session is already gone, capture the
        // miner's error output so it gets logged.
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if ((await this.screenService.getMinerSessionCountAsync()) === 0) {
          let minerOutput = '';
          try {
            // Run briefly in the foreground to capture the startup error.
            // `| head` keeps the exit code at 0 so the captured output
            // resolves instead of throwing. If the miner stays alive here
            // (direct run succeeds but the screen session died), the
            // timeout fires and its message is logged instead.
            minerOutput = await this.execCommand(
              `"${minerExecutable}" -c "${configPath}" 2>&1 | head -c 2000`,
              10000,
            );
          } catch (probeError) {
            minerOutput =
              probeError instanceof Error
                ? probeError.message
                : String(probeError);
          }
          const error = `Miner "${miner}" exited immediately after start. Output: ${minerOutput.trim() || '(no output captured)'}`;
          this.loggingService.log(`❌ ${error}`, 'ERROR', 'miner-manager');
          void this.logMinerError(error);
          return false;
        }
      }

      this.loggingService.log(
        `✅ Started miner: ${miner} with config ${configPath}`,
        'INFO',
        'miner-manager',
      );
      this.lastMinerStartAt = new Date().toISOString();
      this.updateMinerRunningCache(true);
      return true;
    } catch (error) {
      void this.logMinerError(
        `Failed to start miner: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack || '' : '',
      );
      return false;
    }
  }

  public async stopMiner(isManualStop: boolean = false): Promise<boolean> {
    try {
      if (process.platform === 'win32') {
        if (this.minerProcess?.pid) {
          try {
            process.kill(this.minerProcess.pid);
          } catch {
            try {
              await this.execCommand(
                `taskkill /PID ${this.minerProcess.pid} /T /F`,
                5000,
              );
            } catch {
              // Ignore taskkill errors
            }
          }
        }

        this.minerProcess = undefined;
        this.updateMinerRunningCache(false);

        if (isManualStop) {
          this.isManuallyStoppedByUser = true;
          this.manualStopTime = new Date();
          this.loggingService.log(
            '✋ Miner manually stopped by user',
            'INFO',
            'miner-manager',
          );
        } else {
          this.loggingService.log(
            '✅ Miner stopped successfully',
            'INFO',
            'miner-manager',
          );
        }

        return true;
      }

      if (!(await this.screenService.isScreenAvailable())) {
        this.loggingService.log(
          'ℹ️ Screen not available, skipping miner stop',
          'DEBUG',
          'miner-manager',
        );
        return true;
      }

      if (!(await this.isMinerRunningAsync())) {
        this.loggingService.log(
          'ℹ️ No miner session found to stop',
          'INFO',
          'miner-manager',
        );
        return true;
      }

      // Clean up all miner sessions instead of just trying to stop one
      await this.screenService.cleanupAllMinerSessions();
      this.updateMinerRunningCache(false);

      // Set the manual stop flag if applicable
      if (isManualStop) {
        this.isManuallyStoppedByUser = true;
        this.manualStopTime = new Date();
        this.loggingService.log(
          '✋ Miner manually stopped by user',
          'INFO',
          'miner-manager',
        );
      } else {
        this.loggingService.log(
          '✅ Miner stopped successfully',
          'INFO',
          'miner-manager',
        );
      }

      return true;
    } catch (error) {
      void this.logMinerError(
        `Failed to stop miner: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack || '' : '',
      );
      return false;
    }
  }

  getLastMinerStartAt(): string | undefined {
    return this.lastMinerStartAt;
  }

  public async restartMiner(): Promise<boolean> {
    this.loggingService.log('🔄 Restarting miner...', 'INFO', 'miner-manager');

    // Record restart time for cooldown tracking
    this.lastRestartTime = new Date();

    const stopped = await this.stopMiner();
    if (!stopped) {
      const error = 'Failed to restart: Could not stop miner';
      this.loggingService.log(`❌ ${error}`, 'ERROR', 'miner-manager');
      await this.logMinerError(error);
      return false;
    }

    const started = await this.startMiner();
    if (!started) {
      const error = 'Failed to restart: Could not start miner';
      this.loggingService.log(`❌ ${error}`, 'ERROR', 'miner-manager');
      await this.logMinerError(error);
      return false;
    }

    this.loggingService.log(
      '✅ Miner restarted successfully',
      'INFO',
      'miner-manager',
    );
    return true;
  }

  async fetchAndUpdateFlightsheet(): Promise<boolean> {
    try {
      // Add timeout protection for flightsheet update to prevent hanging
      const updated = await withTimeout(
        this.flightsheetService.updateFlightsheet(),
        25000,
        'Flightsheet update timeout after 25 seconds',
      );

      const miner = await this.configService.getMinerSoftware();

      if (!miner) {
        await this.logMinerError('No miner found from flightsheet.');
        return false;
      }

      return updated;
    } catch (error: any) {
      if (error.message?.includes('timeout')) {
        this.loggingService.log(
          '⏰ Flightsheet update timed out after 25 seconds',
          'WARN',
          'miner-manager',
        );
      } else {
        await this.logMinerError(
          `Failed to update flightsheet: ${error.message}`,
          error.stack,
        );
      }
      return false;
    }
  }

  /**
   * Call this after successful registration to trigger initial flightsheet fetch and start miner
   */
  public async triggerInitialFlightsheetFetchAndStart(): Promise<void> {
    try {
      this.loggingService.log(
        '📡 Triggering initial flightsheet fetch after registration...',
        'INFO',
        'miner-manager',
      );

      // Mark that initial startup is complete and future monitoring should include flightsheet checks
      this.isInitialStartup = false;

      const updated = await this.fetchAndUpdateFlightsheet();
      if (updated) {
        this.loggingService.log(
          '✅ Flightsheet fetched successfully, attempting to start miner...',
          'INFO',
          'miner-manager',
        );

        const miner = await this.configService.getMinerSoftware();
        if (miner) {
          void this.startMiner();
        } else {
          this.loggingService.log(
            '❌ No miner found in flightsheet after fetch',
            'ERROR',
            'miner-manager',
          );
        }
      } else {
        this.loggingService.log(
          '⚠️ Flightsheet fetch did not result in updates',
          'WARN',
          'miner-manager',
        );
        // Ensure miner is started after bootstrap, even if flightsheet did not change.
        // Refresh first: a cold cache would otherwise report "not running" and
        // double-start a miner that is already up.
        if (!(await this.refreshMinerRunning())) {
          this.loggingService.log(
            'No miner running after bootstrap, starting miner...',
            'INFO',
            'miner-manager',
          );
          void this.startMiner();
        }
      }
    } catch (error) {
      await this.logMinerError(
        `Failed to trigger initial flightsheet fetch: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack || '' : '',
      );
    }
  }

  private async checkSchedules() {
    // First check if benchmark mode is active - if so, skip all schedule logic
    const config = await this.configService.getConfig();
    if (config && config.benchmark === true) {
      this.loggingService.log(
        '🚀 Benchmark mode active - skipping schedule checks',
        'DEBUG',
        'miner-manager',
      );
      return;
    }

    // Optimize schedule checking by caching config and only checking when necessary
    const now = new Date();
    const currentTime = now.toTimeString().split(' ')[0].substring(0, 5);

    // Only check schedules if we haven't checked recently (unless it's a schedule boundary time)
    if (this.lastScheduleCheck) {
      const timeSinceLastCheck =
        now.getTime() - this.lastScheduleCheck.getTime();
      const isScheduleBoundary =
        currentTime.endsWith(':00') || currentTime.endsWith(':30'); // Check on hour/half-hour boundaries

      if (timeSinceLastCheck < 60000 && !isScheduleBoundary) {
        // Less than 1 minute and not a boundary
        return; // Skip this check to reduce config reads
      }
    }

    this.lastScheduleCheck = now;

    if (!config) {
      this.loggingService.log(
        '⚠️ Cannot check schedules: No config found',
        'WARN',
        'miner-manager',
      );
      return;
    }

    const currentDay = now
      .toLocaleString('en-US', { weekday: 'long' })
      .toLowerCase();

    // Check for multiple sessions and log warning (only every 5 minutes to reduce noise)
    const sessionCount = await this.screenService.getMinerSessionCountAsync();
    if (sessionCount > 1 && currentTime.endsWith(':00')) {
      // Only log on hour boundaries
      this.loggingService.log(
        `⚠️ Multiple miner sessions detected (${sessionCount}). This may indicate session cleanup issues.`,
        'WARN',
        'miner-manager',
      );
    }

    // Only log detailed schedule checks in DEBUG and on boundary times to reduce log noise
    if (currentTime.endsWith(':00') || currentTime.endsWith(':30')) {
      this.loggingService.log(
        `🕒 Checking schedules at ${currentTime} on ${currentDay} (${sessionCount} sessions)`,
        'DEBUG',
        'miner-manager',
      );
    }

    // Check scheduled mining periods
    if (config.schedules?.scheduledMining?.enabled) {
      const periods = config.schedules.scheduledMining.periods || [];

      let shouldMine = false;
      let isRunning = await this.isMinerRunningAsync();

      // First check if we're in any mining period
      for (const period of periods) {
        // Safety check for period properties
        if (
          !period.days ||
          !Array.isArray(period.days) ||
          !period.startTime ||
          !period.endTime
        ) {
          this.loggingService.log(
            `⚠️ Invalid period configuration: ${JSON.stringify(period)}`,
            'WARN',
            'miner-manager',
          );
          continue;
        }

        if (period.days.includes(currentDay)) {
          if (
            this.isTimeInRange(currentTime, period.startTime, period.endTime)
          ) {
            shouldMine = true;
            if (!isRunning) {
              this.loggingService.log(
                `⏰ Starting miner for scheduled period: ${period.startTime} - ${period.endTime} on ${currentDay}`,
                'INFO',
                'miner-manager',
              );
              // Use async start to ensure it completes
              const started = await this.startMiner();
              if (!started) {
                this.loggingService.log(
                  `❌ Failed to start miner for scheduled period on ${currentDay}`,
                  'ERROR',
                  'miner-manager',
                );
              } else {
                isRunning = true;
              }
            } else {
              this.loggingService.log(
                `✅ Miner already running as scheduled: ${period.startTime} - ${period.endTime} on ${currentDay}`,
                'DEBUG',
                'miner-manager',
              );
            }
            break;
          }
        }
      }

      // If we shouldn't be mining but miner is running, stop it
      if (!shouldMine && isRunning) {
        this.loggingService.log(
          `⏰ Stopping miner outside scheduled periods on ${currentDay} at ${currentTime}`,
          'INFO',
          'miner-manager',
        );
        await this.stopMiner();
        isRunning = false;
      }
    } else {
      // If scheduling is disabled, make sure miner is running
      const isRunning = await this.isMinerRunningAsync();
      if (!isRunning) {
        this.loggingService.log(
          'ℹ️ Schedule disabled, ensuring miner is running',
          'INFO',
          'miner-manager',
        );
        const started = await this.startMiner();
        if (!started) {
          this.loggingService.log(
            '❌ Failed to start miner when scheduling is disabled',
            'ERROR',
            'miner-manager',
          );
        }
      }
    }

    // Check scheduled restarts - independent of mining schedule
    const restarts = config.schedules?.scheduledRestarts || [];
    for (const restart of restarts) {
      let restartTime: string;
      let restartDays: string[] | undefined;

      // Support both string format (from config) and object format (from API)
      if (typeof restart === 'string') {
        // Simple string format: "03:00"
        restartTime = restart;
        restartDays = undefined; // Apply to all days
      } else if (restart && typeof restart === 'object' && restart.time) {
        // Object format: { time: "03:00", days: ["monday", "tuesday"] }
        restartTime = restart.time;
        restartDays = restart.days;
      } else {
        this.loggingService.log(
          `⚠️ Invalid restart configuration (expected string or object with time property): ${JSON.stringify(restart)}`,
          'WARN',
          'miner-manager',
        );
        continue;
      }

      // Check if restart applies to current day (if days are specified)
      const appliesToday = !restartDays || restartDays.includes(currentDay);

      // Fire once per scheduled time per day, within a small window, so a
      // missed 60s tick doesn't skip the restart. Exact HH:MM equality was
      // easily missed (tick drift / startup timing).
      const fireKey = `${now.toDateString()}|${restartTime}`;
      if (
        appliesToday &&
        !this.firedScheduledRestarts.has(fireKey) &&
        isWithinRestartWindow(now, restartTime, this.RESTART_MATCH_WINDOW_MS)
      ) {
        this.firedScheduledRestarts.add(fireKey);
        this.loggingService.log(
          `⏰ Restarting miner for scheduled restart at ${restartTime} on ${currentDay}`,
          'INFO',
          'miner-manager',
        );
        // Use void to silence the unhandled promise warning
        void this.restartMiner();
      }
    }

    // Drop fire-keys from previous days so the set can't grow unbounded.
    const todayKey = now.toDateString();
    for (const key of this.firedScheduledRestarts) {
      if (!key.startsWith(todayKey)) {
        this.firedScheduledRestarts.delete(key);
      }
    }
  }

  private isTimeInRange(
    currentTime: string,
    startTime: string,
    endTime: string,
  ): boolean {
    // Convert all times to minutes for easier comparison
    const current = timeToMinutes(currentTime);
    const start = timeToMinutes(startTime);
    let end = timeToMinutes(endTime);

    // Special case: if end time is 00:00, treat it as end of day (24:00 = 1440 minutes)
    // This handles schedules like "08:00-00:00" (8 AM to midnight)
    if (endTime === '00:00' && startTime !== '00:00') {
      end = 1440; // 24:00 in minutes
    }

    // Log the comparison for debugging
    this.loggingService.log(
      `⏱️ Time comparison - Current: ${currentTime}(${current}), Start: ${startTime}(${start}), End: ${endTime}(${end})`,
      'DEBUG',
      'miner-manager',
    );

    // Normal time range (including 08:00-24:00 cases)
    if (start <= end) {
      return current >= start && current < end; // Use < for end to exclude exact end time
    }
    // True overnight time range (e.g., 22:00-06:00)
    else {
      return current >= start || current < end; // Use < for end time
    }
  }

  private async logMinerError(message: string, stack?: string): Promise<void> {
    try {
      const config = await this.configService.getConfig();
      if (!config?.minerId) {
        this.loggingService.log(
          '❌ Cannot log error: No minerId found',
          'ERROR',
          'miner-manager',
        );
        return;
      }

      const additionalInfo = {
        minerSoftware: await this.configService.getMinerSoftware(),
        wasRunning: this.isMinerRunning(),
        crashCount: this.crashCount,
        lastCrashTime: this.lastCrashTime?.toISOString(),
        timestamp: new Date().toISOString(),
      };

      await this.apiService.logMinerError(
        config.minerId,
        message,
        stack || '',
        additionalInfo,
      );

      this.lastCrashTime = new Date();
      this.loggingService.log(
        '✅ Miner error logged to API',
        'INFO',
        'miner-manager',
      );
    } catch (error) {
      this.loggingService.log(
        `❌ Failed to log miner error to API: ${error.message}`,
        'ERROR',
        'miner-manager',
      );
    }
  }

  /**
   * Debug function to dump current schedule status
   */
  private async dumpScheduleStatus(): Promise<void> {
    try {
      const config = await this.configService.getConfig();
      if (!config) {
        this.loggingService.log(
          'No config available for schedule status',
          'DEBUG',
          'miner-manager',
        );
        return;
      }

      const now = new Date();
      const currentDay = now
        .toLocaleString('en-US', { weekday: 'long' })
        .toLowerCase();
      const currentTime = now.toTimeString().split(' ')[0].substring(0, 5);

      const schedulingEnabled =
        config.schedules?.scheduledMining?.enabled || false;
      const periods = config.schedules?.scheduledMining?.periods || [];
      const restarts = config.schedules?.scheduledRestarts || [];

      this.loggingService.log(
        `📊 SCHEDULE STATUS - Day: ${currentDay}, Time: ${currentTime}, Enabled: ${schedulingEnabled}, Periods: ${periods.length}, Restarts: ${restarts.length}`,
        'INFO',
        'miner-manager',
      );

      if (periods.length > 0) {
        periods.forEach((period, index) => {
          const inDay = period.days?.includes(currentDay);
          const inTimeRange =
            period.startTime && period.endTime
              ? this.isTimeInRange(
                  currentTime,
                  period.startTime,
                  period.endTime,
                )
              : false;

          this.loggingService.log(
            `📆 Period #${index + 1}: ${period.startTime}-${period.endTime}, Days: ${period.days?.join(',')}, ` +
              `Active: ${inDay && inTimeRange}`,
            'INFO',
            'miner-manager',
          );
        });
      }
    } catch (error) {
      this.loggingService.log(
        `Error dumping schedule status: ${error.message}`,
        'ERROR',
        'miner-manager',
      );
    }
  }

  /**
   * Get current schedule status for debugging
   * @returns Schedule status information
   */
  public async getScheduleStatus(): Promise<any> {
    try {
      const config = await this.configService.getConfig();
      if (!config) {
        return {
          status: 'error',
          message: 'No config available',
        };
      }

      const now = new Date();
      const currentDay = now
        .toLocaleString('en-US', { weekday: 'long' })
        .toLowerCase();
      const currentTime = now.toTimeString().split(' ')[0].substring(0, 5);
      const currentMinutes = timeToMinutes(currentTime);

      const schedulingEnabled =
        config.schedules?.scheduledMining?.enabled || false;
      const periods = config.schedules?.scheduledMining?.periods || [];
      const restarts = config.schedules?.scheduledRestarts || [];

      // Check each period and determine active status
      const periodStatuses = periods.map((period, index) => {
        const inDay = period.days?.includes(currentDay) || false;
        const start = timeToMinutes(period.startTime);
        const end = timeToMinutes(period.endTime);

        let inTimeRange = false;
        if (start <= end) {
          // Normal time range
          inTimeRange = currentMinutes >= start && currentMinutes <= end;
        } else {
          // Overnight time range
          inTimeRange = currentMinutes >= start || currentMinutes <= end;
        }

        const isActive = inDay && inTimeRange;

        return {
          id: index + 1,
          startTime: period.startTime,
          endTime: period.endTime,
          days: period.days,
          inDay,
          inTimeRange,
          isActive,
        };
      });

      // Next restart time
      let nextRestart = null;
      if (restarts.length > 0) {
        // Find the next restart time
        const futureRestarts = restarts
          .map((restart) => {
            // Only support new object format from backend API
            if (!restart || typeof restart !== 'object' || !restart.time) {
              return null; // Invalid format
            }

            const restartTime = restart.time;
            const timeMinutes = timeToMinutes(restartTime);
            return {
              time: restartTime,
              minutes: timeMinutes,
              isToday: timeMinutes > currentMinutes,
              timeUntil:
                timeMinutes > currentMinutes
                  ? timeMinutes - currentMinutes
                  : 24 * 60 - currentMinutes + timeMinutes,
            };
          })
          .filter(
            (restart): restart is NonNullable<typeof restart> =>
              restart !== null,
          ) // Remove invalid entries
          .sort((a, b) => a.timeUntil - b.timeUntil);

        nextRestart = futureRestarts.length > 0 ? futureRestarts[0] : null;
      }

      return {
        currentDay,
        currentTime,
        schedulingEnabled,
        activePeriod: periodStatuses.find((p) => p.isActive) || null,
        allPeriods: periodStatuses,
        nextRestart,
        restartTimes: restarts,
        shouldMine: await this.shouldBeMining(),
        isRunning: await this.refreshMinerRunning(),
      };
    } catch (error) {
      return {
        status: 'error',
        message: `Failed to get schedule status: ${error.message}`,
      };
    }
  }

  async onApplicationShutdown() {
    if (this.isShuttingDown) {
      return;
    }
    this.isShuttingDown = true;

    this.clearIntervals();
    MinerManagerService.isInitialized = false;
    await this.stopMiner();
    this.loggingService.log(
      '🛑 MinerManager shutdown complete',
      'INFO',
      'miner-manager',
    );
  }

  /**
   * Automatically install miner if it's missing
   */
  private async installMinerIfMissing(minerName: string): Promise<boolean> {
    try {
      this.loggingService.log(
        `🔧 Starting automatic installation for ${minerName}...`,
        'INFO',
        'miner-manager',
      );

      // Check system compatibility first with timeout protection
      const compatibility = (await withTimeout(
        this.minerSoftwareService.checkCPUCompatibility(),
        15000,
        'CPU compatibility check timeout after 15 seconds',
      )) as any;

      this.loggingService.log(
        `📋 System compatibility - OS: ${compatibility.os}, Arch: ${compatibility.architecture}, Termux: ${compatibility.isTermux}, AES: ${compatibility.hasAES}`,
        'INFO',
        'miner-manager',
      );

      if (process.platform === 'win32' && !compatibility.is64Bit) {
        this.loggingService.log(
          '❌ Windows 32-bit is not supported by ccminer/XMRig. Please use 64-bit Windows.',
          'ERROR',
          'miner-manager',
        );
        return false;
      }

      if (minerName === 'xmrig') {
        if (process.platform === 'win32') {
          this.loggingService.log(
            '📥 Downloading XMRig Windows binary...',
            'INFO',
            'miner-manager',
          );

          const success =
            await this.minerSoftwareService.downloadXmrigBinary(compatibility);
          if (success) {
            this.loggingService.log(
              '🎉 XMRig Windows download completed successfully!',
              'INFO',
              'miner-manager',
            );
          } else {
            this.loggingService.log(
              '❌ XMRig Windows download failed',
              'ERROR',
              'miner-manager',
            );
          }

          return success;
        }

        // For XMRig, check prerequisites and compile
        this.loggingService.log(
          '🔍 Checking XMRig compilation prerequisites...',
          'INFO',
          'miner-manager',
        );

        const prerequisites =
          await this.minerSoftwareService.checkXmrigPrerequisites(
            compatibility,
          );

        if (!prerequisites.canCompile) {
          this.loggingService.log(
            `❌ Cannot compile XMRig. Issues: ${prerequisites.issues.join(', ')}`,
            'ERROR',
            'miner-manager',
          );

          if (prerequisites.recommendations.length > 0) {
            this.loggingService.log(
              `💡 Recommendations: ${prerequisites.recommendations.join(', ')}`,
              'INFO',
              'miner-manager',
            );
          }

          return false;
        }

        this.loggingService.log(
          '✅ Prerequisites met. Starting XMRig compilation...',
          'INFO',
          'miner-manager',
        );

        const success =
          await this.minerSoftwareService.compileAndInstallXmrig(compatibility);

        if (success) {
          this.loggingService.log(
            '🎉 XMRig compilation and installation completed successfully!',
            'INFO',
            'miner-manager',
          );
        } else {
          this.loggingService.log(
            '❌ XMRig compilation failed',
            'ERROR',
            'miner-manager',
          );
        }

        return success;
      } else if (minerName === 'ccminer') {
        // For ccminer, download pre-compiled binary
        this.loggingService.log(
          '📥 Downloading optimal ccminer binary...',
          'INFO',
          'miner-manager',
        );

        const success =
          await this.minerSoftwareService.downloadOptimalCcminer(compatibility);

        if (success) {
          this.loggingService.log(
            '🎉 CCMiner download and installation completed successfully!',
            'INFO',
            'miner-manager',
          );
        } else {
          this.loggingService.log(
            '❌ CCMiner download failed',
            'ERROR',
            'miner-manager',
          );
        }

        return success;
      } else {
        this.loggingService.log(
          `❌ Unsupported miner for automatic installation: ${minerName}`,
          'ERROR',
          'miner-manager',
        );
        return false;
      }
    } catch (error) {
      this.loggingService.log(
        `❌ Error during automatic installation of ${minerName}: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'miner-manager',
      );
      return false;
    }
  }
}
