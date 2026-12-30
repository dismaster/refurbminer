import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';
// Type-only imports: these are erased at compile time, so they do NOT create a
// runtime require. This breaks the circular require chain
// (logging.service → api-communication.service → logging.service) that would
// otherwise leave LoggingService undefined when ApiCommunicationService's
// decorator metadata is evaluated. The services are resolved at runtime via
// ModuleRef.get() using their string tokens (see getApiService/getConfigService).
import type { ApiCommunicationService } from '../api-communication/api-communication.service';
import type { ConfigService } from '../config/config.service';
import { withTimeout } from '../../shared/utils/async-timeout.util';
import { errMessage } from '../../shared/utils/error-message.util';

// Load environment variables
dotenv.config();

// Define log file paths
const LOGS_DIR = path.resolve(process.cwd(), 'logs');
const LOG_FILE_PATH = path.join(LOGS_DIR, 'app.log');
const MAX_LOG_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_LOG_ROTATIONS = 3;
const DEFAULT_LOG_LEVEL = 'INFO';

// Log levels for backend sending
type LogLevel = 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'SUCCESS' | 'VERBOSE';

interface PendingLog {
  message: string;
  level: LogLevel;
  module: string;
  timestamp: Date;
  stack?: string;
  metadata?: Record<string, any>;
}

@Injectable()
export class LoggingService implements OnApplicationShutdown {
  private logLevel: string;
  private logToConsole: boolean;

  // Rate limiting for debug logs to prevent I/O overload
  private logCache = new Map<string, number>();
  private readonly LOG_RATE_LIMIT = 30000; // 30 seconds for duplicate debug logs

  // In-memory buffer for batch writes
  private logBuffer: string[] = [];
  private bufferTimer?: NodeJS.Timeout;
  private readonly BUFFER_SIZE = 10;
  private readonly BUFFER_TIMEOUT = 5000; // 5 seconds
  private flushQueue: Promise<void> = Promise.resolve();

  // Backend logging configuration
  private sendToBackend: boolean;
  private backendLogLevel: string;
  private pendingLogs: PendingLog[] = [];
  private backendSendTimer?: NodeJS.Timeout;
  private readonly BACKEND_BATCH_SIZE = 5;
  private readonly BACKEND_BATCH_TIMEOUT = 30000; // 30 seconds
  private readonly MAX_PENDING_LOGS = 500; // bound the retry queue
  private readonly IMMEDIATE_SEND_LEVELS: LogLevel[] = ['ERROR', 'WARN'];

  // API/config services resolved lazily via ModuleRef to break the
  // LoggingService ↔ ApiCommunicationService / ConfigService circular
  // dependency (LoggingService is the bottom of the dependency chain).
  private apiService?: ApiCommunicationService;
  private configService?: ConfigService;

  constructor(private readonly moduleRef: ModuleRef) {
    this.logLevel = (process.env.LOG_LEVEL || DEFAULT_LOG_LEVEL)
      .toUpperCase()
      .trim();
    this.logToConsole = process.env.LOG_TO_CONSOLE === 'true';

    // Backend logging configuration
    this.sendToBackend = process.env.SEND_LOGS_TO_BACKEND === 'true';
    this.backendLogLevel = (process.env.BACKEND_LOG_LEVEL || 'WARN')
      .toUpperCase()
      .trim();

    void this.ensureLogFileExists();
  }

  /**
   * Lazily resolve ApiCommunicationService / ConfigService via ModuleRef.
   *
   * LoggingService sits at the bottom of the dependency chain, so injecting
   * these directly would create a circular dependency. Resolving them on
   * first use (they're only needed for backend log shipping, at runtime)
   * breaks the cycle without forwardRef.
   */
  private getApiService(): ApiCommunicationService | undefined {
    if (!this.apiService) {
      try {
        // Resolve by string token (not the class) so this file doesn't need a
        // runtime import of ApiCommunicationService — that would recreate the
        // circular require chain.
        this.apiService = this.moduleRef.get('ApiCommunicationService', {
          strict: false,
        });
      } catch {
        return undefined;
      }
    }
    return this.apiService;
  }

  private getConfigService(): ConfigService | undefined {
    if (!this.configService) {
      try {
        this.configService = this.moduleRef.get('ConfigService', {
          strict: false,
        });
      } catch {
        return undefined;
      }
    }
    return this.configService;
  }

  /** ✅ Ensure logs directory and file exist */
  private async ensureLogFileExists(): Promise<void> {
    try {
      await fs.promises.mkdir(LOGS_DIR, { recursive: true });
      try {
        await fs.promises.access(LOG_FILE_PATH);
      } catch {
        await fs.promises.writeFile(LOG_FILE_PATH, '', { flag: 'w' });
      }
    } catch (error) {
      console.error(
        `[ERROR] LoggingService failed to initialize log file: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** ✅ Log message with level & module name */
  log(
    message: string,
    level: string = 'INFO',
    module: string = 'General',
    metadata?: Record<string, any>,
  ): void {
    const levels = ['ERROR', 'WARN', 'INFO', 'DEBUG', 'VERBOSE', 'SUCCESS'];
    const normalizedLevel = level.toUpperCase();
    const currentLevelIndex = levels.indexOf(this.logLevel);
    const messageLevelIndex = levels.indexOf(normalizedLevel);
    if (messageLevelIndex > currentLevelIndex) return; // Skip lower-level logs

    // Rate limit debug logs to prevent excessive I/O
    if (normalizedLevel === 'DEBUG') {
      const key = `${module}:${message.substring(0, 50)}`; // Use first 50 chars as key
      const now = Date.now();
      const lastLog = this.logCache.get(key);

      if (lastLog && now - lastLog < this.LOG_RATE_LIMIT) {
        return; // Skip duplicate debug logs
      }

      this.logCache.set(key, now);

      // Clean old cache entries periodically
      if (this.logCache.size > 100) {
        const oldKeys = Array.from(this.logCache.entries())
          .filter(([, timestamp]) => now - timestamp > this.LOG_RATE_LIMIT * 2)
          .map(([key]) => key);
        oldKeys.forEach((key) => this.logCache.delete(key));
      }
    }

    const timestamp = new Date();
    const metadataSuffix = metadata
      ? ` | meta=${JSON.stringify(metadata)}`
      : '';
    const logEntry = `${timestamp.toISOString()} [${normalizedLevel}] [${module}] ${message}${metadataSuffix}`;

    // Add to buffer for batch write
    this.addToBuffer(logEntry);

    // Print to console if enabled
    if (this.logToConsole) {
      this.printToConsole(logEntry, normalizedLevel);
    }

    // Send to backend if enabled and level qualifies
    if (this.sendToBackend && this.shouldSendToBackend(normalizedLevel)) {
      this.addToBackendQueue({
        message,
        level: normalizedLevel as LogLevel,
        module,
        timestamp,
        metadata,
      });
    }
  }

  /**
   * Enhanced log methods with metadata support
   */
  error(
    message: string,
    module: string = 'General',
    metadata?: Record<string, any>,
  ): void {
    this.log(message, 'ERROR', module, metadata);
  }

  warn(
    message: string,
    module: string = 'General',
    metadata?: Record<string, any>,
  ): void {
    this.log(message, 'WARN', module, metadata);
  }

  info(
    message: string,
    module: string = 'General',
    metadata?: Record<string, any>,
  ): void {
    this.log(message, 'INFO', module, metadata);
  }

  debug(
    message: string,
    module: string = 'General',
    metadata?: Record<string, any>,
  ): void {
    this.log(message, 'DEBUG', module, metadata);
  }

  success(
    message: string,
    module: string = 'General',
    metadata?: Record<string, any>,
  ): void {
    this.log(message, 'SUCCESS', module, metadata);
  }

  /** ✅ Add log to buffer for batch writing */
  private addToBuffer(logEntry: string): void {
    this.logBuffer.push(logEntry);

    // Write immediately if buffer is full
    if (this.logBuffer.length >= this.BUFFER_SIZE) {
      void this.flushBuffer();
    } else {
      // Set timer to flush buffer after timeout
      if (!this.bufferTimer) {
        this.bufferTimer = setTimeout(() => {
          void this.flushBuffer();
        }, this.BUFFER_TIMEOUT);
      }
    }
  }

  /** ✅ Flush buffer to file */
  private async flushBuffer(): Promise<void> {
    this.flushQueue = this.flushQueue
      .then(() => this.flushBufferInternal())
      .catch((error) => {
        console.error(
          `[ERROR] LoggingService failed to write to log file: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });

    return this.flushQueue;
  }

  private async flushBufferInternal(): Promise<void> {
    if (this.logBuffer.length === 0) return;

    // Append buffered logs to avoid read-modify-write on every flush
    try {
      await fs.promises.access(LOG_FILE_PATH);
    } catch {
      await fs.promises.writeFile(LOG_FILE_PATH, '', { flag: 'w' });
    }

    const payload = this.logBuffer.join('\n') + '\n';
    await this.rotateLogsIfNeeded(Buffer.byteLength(payload, 'utf8'));
    await fs.promises.appendFile(LOG_FILE_PATH, payload, 'utf8');

    // Clear buffer and timer
    this.logBuffer = [];
    if (this.bufferTimer) {
      clearTimeout(this.bufferTimer);
      this.bufferTimer = undefined;
    }
  }

  private async rotateLogsIfNeeded(nextWriteBytes: number): Promise<void> {
    try {
      const stats = await fs.promises.stat(LOG_FILE_PATH);
      if (stats.size + nextWriteBytes < MAX_LOG_SIZE_BYTES) {
        return;
      }
    } catch {
      return;
    }

    for (let i = MAX_LOG_ROTATIONS; i >= 1; i -= 1) {
      const source = `${LOG_FILE_PATH}.${i}`;
      const target = `${LOG_FILE_PATH}.${i + 1}`;
      if (i === MAX_LOG_ROTATIONS) {
        try {
          await fs.promises.unlink(source);
        } catch {
          // ignore
        }
        continue;
      }
      try {
        await fs.promises.rename(source, target);
      } catch {
        // ignore missing files
      }
    }

    try {
      await fs.promises.rename(LOG_FILE_PATH, `${LOG_FILE_PATH}.1`);
    } catch {
      // ignore
    }

    await fs.promises.writeFile(LOG_FILE_PATH, '', { flag: 'w' });
  }

  /** ✅ Print logs to console with error handling */
  private printToConsole(logEntry: string, level: string): void {
    try {
      switch (level) {
        case 'ERROR':
          console.error(logEntry);
          break;
        case 'WARN':
          console.warn(logEntry);
          break;
        default:
          console.log(logEntry);
          break;
      }
    } catch (error) {
      // Silently ignore console write errors (e.g., during shutdown or when stdout is closed)
      // This prevents cascading errors during graceful shutdown when update process is running
      const errorMsg = error instanceof Error ? error.message : String(error);
      if (
        !errorMsg.includes('EIO') &&
        !errorMsg.includes('EPIPE') &&
        !errorMsg.includes('EBADF')
      ) {
        // Only ignore I/O related errors, re-throw others if needed
        // But for shutdown scenarios, it's better to fail silently than crash
      }
    }
  }

  /** ✅ Retrieve last N logs */
  async getLogs(limit: number = 50): Promise<string[]> {
    // Flush any pending logs first
    await this.flushBuffer();

    try {
      await fs.promises.access(LOG_FILE_PATH);
    } catch {
      return [];
    }

    const contents = await fs.promises.readFile(LOG_FILE_PATH, 'utf8');
    return contents.split('\n').filter(Boolean).slice(-limit);
  }

  /** ✅ Clean up resources on shutdown */
  async onApplicationShutdown(): Promise<void> {
    await this.flushBuffer();
    if (this.bufferTimer) {
      clearTimeout(this.bufferTimer);
    }

    // Send any pending backend logs
    await this.flushBackendLogs();
    if (this.backendSendTimer) {
      clearTimeout(this.backendSendTimer);
    }
  }

  /** ✅ Clear rate limiting cache manually if needed */
  clearCache(): void {
    this.logCache.clear();
  }

  /**
   * Check if log level should be sent to backend
   * Supports both hierarchical (e.g., "WARN") and explicit list (e.g., "ERROR,SUCCESS,INFO")
   */
  private shouldSendToBackend(level: string): boolean {
    // Check if backendLogLevel contains comma (explicit list mode)
    if (this.backendLogLevel.includes(',')) {
      const allowedLevels = this.backendLogLevel
        .split(',')
        .map((l) => l.trim().toUpperCase())
        .filter((l) => l.length > 0);
      return allowedLevels.includes(level.toUpperCase());
    }

    // Traditional hierarchical mode
    const backendLevels = ['ERROR', 'WARN', 'INFO', 'DEBUG', 'SUCCESS'];
    const backendLevelIndex = backendLevels.indexOf(
      this.backendLogLevel.toUpperCase(),
    );
    const messageLevelIndex = backendLevels.indexOf(level.toUpperCase());

    // If backendLogLevel is not found, default to ERROR only
    if (backendLevelIndex === -1) {
      return level.toUpperCase() === 'ERROR';
    }

    return messageLevelIndex <= backendLevelIndex;
  }

  /**
   * Add log to backend sending queue
   */
  private addToBackendQueue(logData: PendingLog): void {
    this.pendingLogs.push(logData);

    // Bound the queue: if it grows past the cap (e.g. backend persistently
    // unreachable), drop the oldest entries so memory can't grow without bound.
    if (this.pendingLogs.length > this.MAX_PENDING_LOGS) {
      this.pendingLogs = this.pendingLogs.slice(-this.MAX_PENDING_LOGS);
    }

    // Send immediately for critical levels
    if (this.IMMEDIATE_SEND_LEVELS.includes(logData.level)) {
      void this.flushBackendLogs();
    } else {
      // Batch send for other levels
      if (this.pendingLogs.length >= this.BACKEND_BATCH_SIZE) {
        void this.flushBackendLogs();
      } else if (!this.backendSendTimer) {
        this.backendSendTimer = setTimeout(() => {
          void this.flushBackendLogs();
        }, this.BACKEND_BATCH_TIMEOUT);
      }
    }
  }

  /**
   * Send all pending logs to backend
   */
  private async flushBackendLogs(): Promise<void> {
    if (this.pendingLogs.length === 0) return;
    const apiService = this.getApiService();
    const configService = this.getConfigService();
    if (!apiService || !configService) return;

    const logsToSend = [...this.pendingLogs];
    this.pendingLogs = [];

    // Clear timer
    if (this.backendSendTimer) {
      clearTimeout(this.backendSendTimer);
      this.backendSendTimer = undefined;
    }

    try {
      const config = await configService.getConfig();
      if (!config?.minerId) return;

      // Send each log individually to match your backend's expected format
      const failedLogs: PendingLog[] = [];
      for (const logData of logsToSend) {
        try {
          await withTimeout(
            this.sendLogToBackend(config.minerId, logData),
            10000,
            'Log send timeout after 10 seconds',
          );
        } catch (error) {
          // Re-queue this log for the next flush instead of dropping it.
          // (Don't log the failure here to avoid an infinite log-loop.)
          failedLogs.push(logData);
        }
      }
      // Re-queue failures (oldest last) so they retry on the next flush.
      if (failedLogs.length > 0) {
        this.pendingLogs.unshift(...failedLogs);
      }
    } catch (error) {
      // Re-queue logs for retry on next flush
      this.pendingLogs.unshift(...logsToSend);
      console.error(`Backend log flush failed: ${errMessage(error)}`);
    }
  }

  /**
   * Send individual log to backend using existing error endpoint
   */
  private async sendLogToBackend(
    minerId: string,
    logData: PendingLog,
  ): Promise<void> {
    try {
      const additionalInfo = {
        level: logData.level.toLowerCase(),
        module: logData.module,
        timestamp: logData.timestamp.toISOString(),
        ...logData.metadata,
      };

      // Use the existing logMinerError method with correct parameters
      const apiService = this.getApiService();
      if (!apiService) return;
      await withTimeout(
        apiService.logMinerError(
          minerId,
          logData.message,
          logData.stack || 'No stack trace',
          additionalInfo,
        ),
        10000,
        'Log API call timeout after 10 seconds',
      );
    } catch (error) {
      throw new Error(`API call failed: ${errMessage(error)}`);
    }
  }
}
