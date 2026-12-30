import { Injectable } from '@nestjs/common';
import { LoggingService } from '../../logging/logging.service';

interface ErrorTrackingEntry {
  count: number;
  firstSeen: Date;
  lastSeen: Date;
  lastReported?: Date;
}

/**
 * Smart error tracking to prevent API spam (G1a extraction from
 * MinerManagerService). Only reports an error once it occurred
 * ERROR_REPORT_THRESHOLD times, then enforces a cooldown between reports.
 *
 * The actual API report is delegated via `setReporter` — the orchestrator
 * supplies its `logMinerError` because that needs lifecycle state
 * (crashCount, isMinerRunning) which stays in MinerManagerService.
 */
@Injectable()
export class MinerErrorTrackerService {
  private errorTracker = new Map<string, ErrorTrackingEntry>();
  private readonly ERROR_REPORT_THRESHOLD = 3; // Report after 3 consecutive
  private readonly ERROR_REPORT_COOLDOWN = 5 * 60 * 1000; // 5 minutes between
  private readonly ERROR_TRACKER_CLEANUP_INTERVAL = 30 * 60 * 1000; // Clean
  private reporter?: (message: string) => void;

  constructor(private readonly loggingService: LoggingService) {}

  setReporter(reporter: (message: string) => void): void {
    this.reporter = reporter;
  }

  trackAndReportError(errorKey: string, fullMessage: string): void {
    const now = new Date();

    // Clean up old error entries periodically
    if (Math.random() < 0.1) {
      // 10% chance on each call
      this.cleanupOldErrorEntries(now);
    }

    // Get or create error tracking entry
    let errorEntry = this.errorTracker.get(errorKey);
    if (!errorEntry) {
      errorEntry = {
        count: 0,
        firstSeen: now,
        lastSeen: now,
      };
      this.errorTracker.set(errorKey, errorEntry);
    }

    // Update error tracking
    errorEntry.count++;
    errorEntry.lastSeen = now;

    // Log locally for debugging
    this.loggingService.log(
      `📊 Error tracking: "${errorKey}" - Count: ${errorEntry.count}/${this.ERROR_REPORT_THRESHOLD}`,
      'DEBUG',
      'miner-manager',
    );

    // Check if we should report to API
    const shouldReport = this.shouldReportError(errorEntry, now);

    if (shouldReport) {
      this.loggingService.log(
        `📤 Reporting error to API after ${errorEntry.count} occurrences: ${errorKey}`,
        'INFO',
        'miner-manager',
      );

      errorEntry.lastReported = now;
      // Don't await to avoid blocking health checks
      void this.reporter?.(fullMessage);
    } else {
      this.loggingService.log(
        `⏳ Error not yet reported (${errorEntry.count}/${this.ERROR_REPORT_THRESHOLD}): ${errorKey}`,
        'DEBUG',
        'miner-manager',
      );
    }
  }

  /**
   * Determine if error should be reported to API based on tracking rules
   */
  private shouldReportError(
    errorEntry: ErrorTrackingEntry,
    now: Date,
  ): boolean {
    // Report if we've reached the threshold
    if (errorEntry.count >= this.ERROR_REPORT_THRESHOLD) {
      // Check cooldown if already reported before
      if (errorEntry.lastReported) {
        const timeSinceLastReport =
          now.getTime() - errorEntry.lastReported.getTime();
        if (timeSinceLastReport < this.ERROR_REPORT_COOLDOWN) {
          return false; // Still in cooldown period
        }
      }
      return true; // Ready to report
    }

    return false; // Haven't reached threshold yet
  }

  /**
   * Clean up old error entries to prevent memory leaks
   */
  private cleanupOldErrorEntries(now: Date): void {
    for (const [errorKey, errorEntry] of this.errorTracker.entries()) {
      const timeSinceLastSeen = now.getTime() - errorEntry.lastSeen.getTime();
      if (timeSinceLastSeen > this.ERROR_TRACKER_CLEANUP_INTERVAL) {
        this.errorTracker.delete(errorKey);
        this.loggingService.log(
          `🧹 Cleaned up old error entry: ${errorKey}`,
          'DEBUG',
          'miner-manager',
        );
      }
    }
  }
}
