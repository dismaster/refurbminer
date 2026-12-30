import { Injectable } from '@nestjs/common';
import { LoggingService } from '../../logging/logging.service';
import { ConfigService } from '../../config/config.service';
import { NetworkMonitoringService } from '../../device-monitoring/network-monitoring/network-monitoring.service';
import { MinerErrorTrackerService } from './miner-error-tracker.service';

/**
 * Miner-output analysis (G1a extraction from MinerManagerService):
 * detects miner software from output, classifies network/critical error
 * lines, and checks for recent mining activity.
 */
@Injectable()
export class MinerOutputAnalyzerService {
  constructor(
    private readonly loggingService: LoggingService,
    private readonly configService: ConfigService,
    private readonly networkMonitoringService: NetworkMonitoringService,
    private readonly errorTracker: MinerErrorTrackerService,
  ) {}

  /**
   * Analyze miner output for errors and issues
   */
  async analyzeOutput(
    output: string,
    minerSoftware?: string,
  ): Promise<boolean> {
    try {
      // Detect miner software if not provided
      if (!minerSoftware) {
        minerSoftware =
          this.detectMinerFromOutput(output) ||
          (await this.getMinerSoftwareFromConfig());
      }

      this.loggingService.log(
        `🔍 Analyzing output for ${minerSoftware || 'unknown'} miner`,
        'DEBUG',
        'miner-manager',
      );

      // Check current network status
      const isNetworkDown = this.networkMonitoringService.isNetworkDown();

      // Get both network and critical error patterns
      const networkErrorPatterns = this.getNetworkErrorPatterns();
      const criticalErrorPatterns =
        this.getCriticalErrorPatterns(minerSoftware);

      let hasCriticalErrors = false;
      let hasNetworkErrors = false;
      const lines = output.split('\n').slice(-50); // Check last 50 lines

      for (const line of lines) {
        // First check if it's a network error
        let isNetworkError = false;
        for (const pattern of networkErrorPatterns) {
          if (pattern.test(line)) {
            isNetworkError = true;
            hasNetworkErrors = true;
            const errorKey = line.trim();

            if (isNetworkDown) {
              // Network is down - this is expected, don't treat as an error
              this.loggingService.log(
                `ℹ️ Network error detected but network is down (expected): ${errorKey}`,
                'DEBUG',
                'miner-manager',
              );
            } else {
              // Network should be up but miner reports connection issues
              this.loggingService.log(
                `🔍 Detected ${minerSoftware} network error: ${errorKey}`,
                'WARN',
                'miner-manager',
              );
              this.errorTracker.trackAndReportError(
                errorKey,
                `${minerSoftware} network error: ${errorKey}`,
              );
            }
            break;
          }
        }

        // If not a network error, check if it's a critical error
        if (!isNetworkError) {
          for (const pattern of criticalErrorPatterns) {
            if (pattern.test(line)) {
              const errorKey = line.trim();
              this.loggingService.log(
                `🔍 Detected ${minerSoftware} critical error: ${errorKey}`,
                'WARN',
                'miner-manager',
              );
              this.errorTracker.trackAndReportError(
                errorKey,
                `${minerSoftware} critical error: ${errorKey}`,
              );
              hasCriticalErrors = true;
              break;
            }
          }
        }

        if (hasCriticalErrors) break;
      }

      // Only consider it an error requiring restart if:
      // 1. There are critical errors (always restart), OR
      // 2. There are network errors AND network is NOT down (unexpected connection issue)
      const hasErrors =
        hasCriticalErrors || (hasNetworkErrors && !isNetworkDown);

      // Check for recent activity using miner-specific patterns
      const now = new Date();
      const recentActivity = this.checkForRecentMinerActivity(
        lines,
        now,
        minerSoftware,
      );

      if (!recentActivity) {
        this.loggingService.log(
          `⚠️ No recent ${minerSoftware} activity detected (possible connection issue or pool difficulty adjustment)`,
          'DEBUG',
          'miner-manager',
        );
        // Don't treat lack of activity as an error unless combined with other issues
        // This is especially important for XMRig which may have longer intervals between activities
        // hasErrors = true; // Commented out to be less aggressive
      }

      if (hasErrors) {
        this.loggingService.log(
          `✅ Output analysis completed for ${minerSoftware} miner (critical: ${hasCriticalErrors}, network: ${hasNetworkErrors && !isNetworkDown})`,
          'DEBUG',
          'miner-manager',
        );
      } else if (hasNetworkErrors && isNetworkDown) {
        this.loggingService.log(
          `✅ Output analysis completed for ${minerSoftware} miner (network errors ignored - network is down)`,
          'DEBUG',
          'miner-manager',
        );
      } else {
        this.loggingService.log(
          `✅ Output analysis completed for ${minerSoftware} miner (errors: false)`,
          'DEBUG',
          'miner-manager',
        );
      }

      return hasErrors;
    } catch (error) {
      this.loggingService.log(
        `❌ Error analyzing miner output: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'miner-manager',
      );
      return false; // Return false to avoid triggering restarts on analysis errors
    }
  }

  /**
   * Resolve the configured miner software name (was getMinerFromFlightsheet
   * in MinerManagerService; it only ever read the config).
   */
  private async getMinerSoftwareFromConfig(): Promise<string | undefined> {
    try {
      // Get the miner software from main config
      const minerSoftware = await this.configService.getMinerSoftware();
      if (minerSoftware) {
        this.loggingService.log(
          `🔍 Using miner from config: ${minerSoftware}`,
          'DEBUG',
          'miner-manager',
        );
        return minerSoftware;
      }

      this.loggingService.log(
        '⚠️ No minerSoftware found in config',
        'WARN',
        'miner-manager',
      );
      return undefined;
    } catch (error) {
      this.loggingService.log(
        `❌ Error getting miner from config: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'miner-manager',
      );
      return undefined;
    }
  }

  /**
   * Detect miner software from output patterns
   */
  private detectMinerFromOutput(output: string): string | null {
    // XMRig patterns
    if (
      output.includes('XMRig/') ||
      output.includes('randomx') ||
      output.includes('new job from') ||
      output.includes('algo rx/')
    ) {
      return 'xmrig';
    }

    // CCMiner patterns
    if (
      output.includes('ccminer') ||
      output.includes('stratum+tcp') ||
      output.includes('accepted') ||
      output.includes('kH/s')
    ) {
      return 'ccminer';
    }

    return null;
  }

  /**
   * Get network-related error patterns that should be ignored when network is down
   */
  private getNetworkErrorPatterns(): RegExp[] {
    return [
      /stratum connection interrupted/i,
      /connection failed/i,
      /pool timeout/i,
      /failed to connect/i,
      /socket error/i,
      /network error/i,
      /pool rejected/i,
      /no response from pool/i,
      /disconnected from pool/i,
      /pool connection error/i,
      /tls handshake failed/i,
      /job timeout/i,
      /connect error/i,
      /connection lost/i,
      /stratum.* timeout/i,
      /stratum.* disconnect/i,
    ];
  }

  /**
   * Get critical error patterns that indicate miner software problems
   */
  private getCriticalErrorPatterns(minerSoftware?: string): RegExp[] {
    const criticalPatterns = [
      /authentication failed/i,
      /stratum authentication failed/i,
      /login failed/i,
      /bind failed/i,
    ];

    if (minerSoftware === 'ccminer') {
      return [
        ...criticalPatterns,
        /cuda error/i,
        /opencl error/i,
        /gpu error/i,
        /device error/i,
      ];
    } else if (minerSoftware === 'xmrig') {
      return [
        ...criticalPatterns,
        /randomx init failed/i,
        /backend error/i,
        /donate pool.*error/i,
        /thread.*error/i,
        /opencl.*error/i,
        /cuda.*error/i,
      ];
    }

    // Default: return critical patterns
    return [
      ...criticalPatterns,
      /cuda error/i,
      /opencl error/i,
      /randomx init failed/i,
      /backend error/i,
    ];
  }

  /**
   * Check if there's recent mining activity in the output
   */
  private checkForRecentMinerActivity(
    lines: string[],
    now: Date,
    minerSoftware?: string,
  ): boolean {
    // Look for recent timestamps in the output - support both ccminer and XMRig formats
    const timestampPatterns = [
      /\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\]/, // XMRig format: [2025-07-11 21:27:13]
      /\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\]/, // XMRig with milliseconds
      /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/, // ccminer format without brackets
    ];

    for (const line of lines.reverse()) {
      // Check most recent lines first
      let logTime: Date | null = null;

      // Try different timestamp patterns
      for (const pattern of timestampPatterns) {
        const match = line.match(pattern);
        if (match) {
          try {
            // Handle both formats - with and without milliseconds
            const timeStr = match[1];
            if (timeStr.includes('.')) {
              // XMRig format with milliseconds
              logTime = new Date(timeStr);
            } else {
              // Standard format without milliseconds
              logTime = new Date(timeStr);
            }
            break;
          } catch {
            // Ignore date parsing errors and try next pattern
          }
        }
      }

      if (logTime) {
        const timeDiff = now.getTime() - logTime.getTime();

        // Allow up to 20 minutes of inactivity to account for pool difficulty adjustments
        // Mining pools can adjust difficulty causing longer periods between shares
        if (timeDiff < 20 * 60 * 1000) {
          // Check if it's meaningful activity using miner-specific patterns
          const activityPatterns = this.getActivityPatterns(minerSoftware);

          for (const pattern of activityPatterns) {
            if (pattern.test(line)) {
              this.loggingService.log(
                `✅ Recent ${minerSoftware} activity detected: ${line.trim()}`,
                'DEBUG',
                'miner-manager',
              );
              return true;
            }
          }
        }
      }
    }

    return false;
  }

  /**
   * Get activity patterns specific to each miner
   */
  private getActivityPatterns(minerSoftware?: string): RegExp[] {
    if (minerSoftware === 'ccminer') {
      return [
        /accepted/i,
        /kH\/s/i,
        /yes!/i,
        /stratum/i,
        /difficulty/i,
        /target/i,
        /share/i,
        /submit/i,
      ];
    } else if (minerSoftware === 'xmrig') {
      return [
        /new job from/i,
        /speed/i,
        /H\/s/i,
        /use pool/i,
        /net/i,
        /miner/i,
        /randomx/i,
        /cpu/i,
        /accepted/i,
        /job/i,
        /diff/i,
        /algo/i,
      ];
    }

    // Default: return all patterns
    return [
      /accepted/i,
      /kH\/s/i,
      /H\/s/i,
      /yes!/i,
      /stratum/i,
      /difficulty/i,
      /target/i,
      /new job from/i,
      /speed/i,
      /use pool/i,
      /net/i,
      /miner/i,
      /randomx/i,
      /cpu/i,
      /job/i,
      /diff/i,
      /algo/i,
    ];
  }
}
