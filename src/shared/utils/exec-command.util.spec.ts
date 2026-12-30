import * as os from 'os';
import * as path from 'path';
import { execCommand } from './exec-command.util';

describe('execCommand', () => {
  it('returns stdout of a successful command', async () => {
    const out = await execCommand('node -e "console.log(\'hello\')"');
    expect(out.trim()).toBe('hello');
  });

  it('rejects when the command fails', async () => {
    await expect(execCommand('node -e "process.exit(3)"')).rejects.toThrow();
  });

  it('passes options through (cwd)', async () => {
    const out = await execCommand('node -e "console.log(process.cwd())"', {
      cwd: os.tmpdir(),
    });
    expect(path.resolve(out.trim())).toBe(path.resolve(os.tmpdir()));
  });
});
