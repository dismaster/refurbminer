/**
 * Pure time-range helpers extracted from MinerManagerService (G1a).
 */

/** Convert HH:MM to minutes since midnight. */
export function timeToMinutes(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

/**
 * True if `now` is within `windowMs` after the given HH:MM schedule time.
 */
export function isWithinRestartWindow(
  now: Date,
  hhmm: string,
  windowMs: number,
): boolean {
  const [h, m] = hhmm.split(':').map((part) => parseInt(part, 10));
  if (Number.isNaN(h) || Number.isNaN(m)) {
    return false;
  }
  const scheduled = new Date(now);
  scheduled.setHours(h, m, 0, 0);
  const diff = now.getTime() - scheduled.getTime();
  return diff >= 0 && diff <= windowMs;
}
