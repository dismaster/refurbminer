import * as fs from 'fs';

/**
 * Resolve to true if `filePath` exists and is accessible, false otherwise.
 *
 * Shared replacement for the identical private fileExists() helpers that were
 * duplicated across miner-manager, config, bootstrap, os-detection,
 * miner-software, miner-manager.controller and hardware-info.util.
 */
export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}
