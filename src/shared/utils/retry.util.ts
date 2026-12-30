import { errMessage } from './error-message.util';

/**
 * Generic retry helper (G4): linear backoff `baseDelayMs * attempt` between
 * attempts, caller-provided warning/error hooks, last error rethrown so the
 * caller can apply its own fallback (e.g. default miner data).
 *
 * Extracted from the identical AbortController+retry loops in
 * miner-pool/miner-summary/miner-threads utils.
 */
export interface RetryOptions {
  /** Human-readable context for log messages, e.g. 'XMRig summary'. */
  label: string;
  /** Total attempts (including the first). Default 3. */
  maxRetries?: number;
  /** Backoff base in ms; attempt n waits `baseDelayMs * n`. Default 1000. */
  baseDelayMs?: number;
  warn?: (message: string) => void;
  error?: (message: string) => void;
}

export function isTimeoutError(error: unknown): boolean {
  const message = errMessage(error);
  return message.includes('timeout') || message.includes('aborted');
}

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const {
    label,
    maxRetries = 3,
    baseDelayMs = 1000,
    warn = (m) => console.warn(m),
    error = (m) => console.error(m),
  } = options;

  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      const message = errMessage(err);

      if (attempt < maxRetries) {
        warn(`⚠️ ${label} attempt ${attempt} failed: ${message} - retrying...`);
        await new Promise((resolve) =>
          setTimeout(resolve, baseDelayMs * attempt),
        );
        continue;
      }

      error(
        isTimeoutError(err)
          ? `🕐 ${label} timeout after ${maxRetries} attempts - API may be slow`
          : `❌ ${label} failed after ${maxRetries} attempts: ${message}`,
      );
    }
  }

  throw lastError;
}
