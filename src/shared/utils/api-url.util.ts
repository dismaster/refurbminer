/**
 * Single source of truth for the cloud API base URL (C6).
 * Previously hardcoded in api-communication, config and bootstrap services.
 */
export const DEFAULT_API_URL = 'https://api.refurbminer.de';

export function getApiUrl(): string {
  return process.env.API_URL || DEFAULT_API_URL;
}
