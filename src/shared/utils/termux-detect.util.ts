import { exec } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';

const execAsync = promisify(exec);

/**
 * Termux device detection (G1b extraction from ActionsService).
 */
export async function isTermuxDevice(): Promise<boolean> {
  try {
    // Check for Termux-specific paths
    try {
      await fs.promises.access('/data/data/com.termux');
      return true;
    } catch {
      // Continue to command check
    }

    // Or try running a Termux-specific command
    try {
      await execAsync('termux-info >/dev/null 2>&1');
      return true;
    } catch {
      // Command not found, not Termux
    }

    return false;
  } catch (error) {
    return false;
  }
}
