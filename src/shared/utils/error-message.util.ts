/**
 * Safely extract a message from an unknown caught value.
 *
 * Under `strictNullChecks`/`noImplicitAny`, `catch (error)` types `error` as
 * `unknown`, so `error.message` is a compile error. Use this helper (or
 * `error instanceof Error ? error.message : String(error)`) instead of
 * reaching for `.message` directly.
 */
export function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
