import { Injectable } from '@nestjs/common';
import { exec } from 'child_process';
import * as fs from 'fs';
import { LoggingService } from '../../logging/logging.service';
import { fileExists as fileExistsUtil } from '../../../shared/utils/file-exists.util';

/** Name of the screen session running the miner. */
export const MINER_SCREEN_SESSION = 'miner-session';

/**
 * Screen-session lifecycle for the miner (G1a extraction from
 * MinerManagerService): availability cache, session counting, launch wait,
 * and cleanup of miner/orphaned sessions.
 */
@Injectable()
export class MinerScreenService {
  private screenAvailabilityCache?: { value: boolean; timestamp: number };
  private readonly SCREEN_AVAILABILITY_TTL = 60000; // 60 seconds

  constructor(private readonly loggingService: LoggingService) {}

  /**
   * Exec with the same guards MinerManagerService uses for screen commands:
   * skip on win32, skip when screen is unavailable.
   */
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

    if (command.includes('screen') && !(await this.isScreenAvailable())) {
      this.loggingService.log(
        `⚠️ Screen not available, skipping command: ${command}`,
        'DEBUG',
        'miner-manager',
      );
      return '';
    }

    return new Promise((resolve, reject) => {
      const child = exec(
        command,
        { timeout, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (error) {
            reject(error);
            return;
          }
          if (stderr && stderr.trim().length > 0) {
            // Treat stderr as non-fatal; return stdout for compatibility
            resolve(stdout ?? '');
            return;
          }
          resolve(stdout ?? '');
        },
      );

      child.on('error', (err) => reject(err));
    });
  }

  private isScreenAvailabilityCacheValid(): boolean {
    if (!this.screenAvailabilityCache) {
      return false;
    }

    return (
      Date.now() - this.screenAvailabilityCache.timestamp <
      this.SCREEN_AVAILABILITY_TTL
    );
  }

  async isScreenAvailable(): Promise<boolean> {
    if (this.isScreenAvailabilityCacheValid()) {
      return this.screenAvailabilityCache?.value ?? false;
    }

    const available = await new Promise<boolean>((resolve) => {
      exec('command -v screen', { timeout: 2000 }, (error, stdout) => {
        resolve(!error && !!stdout?.trim());
      });
    });

    this.screenAvailabilityCache = { value: available, timestamp: Date.now() };
    return available;
  }

  async getMinerSessionCountAsync(): Promise<number> {
    try {
      const output = await this.execCommand('screen -ls', 5000);

      if (!output.trim()) {
        return 0;
      }

      const lines = output.split('\n');
      let count = 0;

      const sessionPattern = new RegExp(`^\\s*\\d+\\.${MINER_SCREEN_SESSION}`);
      for (const line of lines) {
        if (sessionPattern.test(line)) {
          count++;
        }
      }

      return count;
    } catch {
      return 0;
    }
  }

  /**
   * Poll briefly for the miner screen session to appear after launch.
   * screen -dmS registers the session before returning, but we retry a few
   * times to avoid a false negative from a transient race.
   */
  async waitForMinerSession(attempts = 3, delayMs = 400): Promise<number> {
    for (let i = 0; i < attempts; i++) {
      const count = await this.getMinerSessionCountAsync();
      if (count > 0) {
        return count;
      }
      if (i < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    return 0;
  }

  /**
   * Clean up all miner sessions (useful when multiple sessions exist)
   */
  async cleanupAllMinerSessions(): Promise<void> {
    try {
      if (!(await this.isScreenAvailable())) {
        this.loggingService.log(
          'ℹ️ Screen not available, skipping session cleanup',
          'DEBUG',
          'miner-manager',
        );
        return;
      }

      const output = await this.execCommand(
        `screen -ls | grep ${MINER_SCREEN_SESSION}`,
        5000,
      );

      if (output.trim()) {
        // Extract session IDs from screen -ls output
        const lines = output.split('\n');
        const sessionIds: string[] = [];

        for (const line of lines) {
          const match = line.match(
            new RegExp(`^\\s*(\\d+)\\.${MINER_SCREEN_SESSION}`),
          );
          if (match) {
            sessionIds.push(match[1]);
          }
        }

        if (sessionIds.length > 0) {
          this.loggingService.log(
            `🧹 Found ${sessionIds.length} miner sessions to clean up: ${sessionIds.join(', ')}`,
            'INFO',
            'miner-manager',
          );

          // Kill all miner sessions
          for (const sessionId of sessionIds) {
            try {
              await this.execCommand(
                `screen -X -S ${sessionId}.${MINER_SCREEN_SESSION} quit`,
                5000,
              );
              this.loggingService.log(
                `✅ Cleaned up session: ${sessionId}.${MINER_SCREEN_SESSION}`,
                'DEBUG',
                'miner-manager',
              );
            } catch (error) {
              this.loggingService.log(
                `⚠️ Failed to clean up session ${sessionId}.${MINER_SCREEN_SESSION}: ${error instanceof Error ? error.message : String(error)}`,
                'WARN',
                'miner-manager',
              );

              // If screen command failed, try to remove the session file manually
              await this.cleanupOrphanedSessionFile(sessionId);
            }
          }
        }
      }
    } catch {
      // No sessions found or other error - this is expected when no sessions exist
      this.loggingService.log(
        'No miner sessions found to clean up',
        'DEBUG',
        'miner-manager',
      );
    } finally {
      // Sessions changed: force a fresh availability probe next time.
      this.invalidateScreenAvailabilityCache();
    }
  }

  /** Drop the availability cache so the next check probes for real. */
  invalidateScreenAvailabilityCache(): void {
    this.screenAvailabilityCache = undefined;
  }

  /**
   * Manually remove orphaned screen session files when screen command fails
   */
  private async cleanupOrphanedSessionFile(sessionId: string): Promise<void> {
    try {
      // Screen session files are typically stored in /tmp/uscreens/S-username/ or /var/run/screen/S-username/
      // We'll try common locations
      const username = process.env.USER || process.env.USERNAME || 'root';
      const sessionFileName = `${sessionId}.${MINER_SCREEN_SESSION}`;

      const possiblePaths = [
        `/tmp/uscreens/S-${username}/${sessionFileName}`,
        `/var/run/screen/S-${username}/${sessionFileName}`,
        `/tmp/screens/S-${username}/${sessionFileName}`,
        `/run/screen/S-${username}/${sessionFileName}`,
      ];

      let removed = false;
      for (const sessionPath of possiblePaths) {
        try {
          if (await this.fileExists(sessionPath)) {
            await this.safeUnlink(sessionPath);
            this.loggingService.log(
              `🗑️ Manually removed orphaned session file: ${sessionPath}`,
              'INFO',
              'miner-manager',
            );
            removed = true;
            break;
          }
        } catch {
          // Continue trying other paths
          continue;
        }
      }

      if (!removed) {
        // If we couldn't find the file in common locations, try using find command
        try {
          const findResult = await this.execCommand(
            `find /tmp /var/run /run -name "${sessionFileName}" 2>/dev/null || true`,
            3000,
          );

          const foundPaths = findResult
            .trim()
            .split('\n')
            .filter((path) => path.trim());

          for (const foundPath of foundPaths) {
            try {
              if (await this.fileExists(foundPath)) {
                await this.safeUnlink(foundPath);
                this.loggingService.log(
                  `🗑️ Manually removed orphaned session file: ${foundPath}`,
                  'INFO',
                  'miner-manager',
                );
                removed = true;
              }
            } catch {
              continue;
            }
          }
        } catch {
          // Find command failed, that's okay
        }
      }

      if (!removed) {
        this.loggingService.log(
          `⚠️ Could not locate session file for cleanup: ${sessionFileName}`,
          'WARN',
          'miner-manager',
        );
      }
    } catch (error) {
      this.loggingService.log(
        `❌ Error during manual session file cleanup: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'miner-manager',
      );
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
}
