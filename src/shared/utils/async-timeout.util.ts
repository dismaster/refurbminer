/**
 * Races a promise against a timeout and clears the timer as soon as the
 * promise settles.
 *
 * Replaces the copy-pasted `Promise.race([op, new Promise((_, rej) =>
 * setTimeout(...))])` pattern used across the codebase, which leaked a
 * pending timer on every successful call (the timer was never cleared).
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });

  // Ensure a late rejection from the losing operation does not surface as an
  // unhandled rejection once the race has already settled.
  promise.catch(() => {});

  return Promise.race([promise, timeout]).finally(() =>
    clearTimeout(timer),
  ) as Promise<T>;
}
