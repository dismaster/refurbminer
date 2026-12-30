import { execCommand as execCommandUtil } from './exec-command.util';

/**
 * Root (su) availability check (G1c extraction from HardwareInfoUtil).
 */
export async function isSuAvailable(systemType: string): Promise<boolean> {
  if (systemType !== 'termux') return false;
  try {
    return (await execCommandUtil('su -c "echo rooted" 2>/dev/null')).includes(
      'rooted',
    );
  } catch {
    return false;
  }
}

/** ✅ Run a command with fallback to `su` in Termux */
