import * as fs from 'fs';
import * as path from 'path';

/**
 * Rig token resolution shared by api-communication and config services.
 *
 * Order: environment variable first, then `config/rig-token.txt` as fallback.
 * The file path is resolved against the app root (3 levels up from this
 * file — true for both `src/` and `dist/` layouts), NOT against
 * `process.cwd()`, so the token is found regardless of the working
 * directory the app was started from.
 */
const APP_ROOT = path.resolve(__dirname, '..', '..', '..');

function readTokenFile(): string | null {
  try {
    const tokenPath = path.join(APP_ROOT, 'config', 'rig-token.txt');
    if (!fs.existsSync(tokenPath)) {
      return null;
    }
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    return token || null;
  } catch {
    return null;
  }
}

export function getRigToken(): string | null {
  return process.env.RIG_TOKEN || readTokenFile();
}
