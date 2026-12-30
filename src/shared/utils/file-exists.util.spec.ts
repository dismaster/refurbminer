import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileExists } from './file-exists.util';

describe('fileExists', () => {
  let tmpFile: string;

  beforeEach(() => {
    tmpFile = path.join(os.tmpdir(), `file-exists-test-${Date.now()}.txt`);
  });

  afterEach(async () => {
    await fs.promises.rm(tmpFile, { force: true });
  });

  it('returns true for an existing file', async () => {
    await fs.promises.writeFile(tmpFile, 'x');
    await expect(fileExists(tmpFile)).resolves.toBe(true);
  });

  it('returns false for a missing file', async () => {
    await expect(fileExists(tmpFile)).resolves.toBe(false);
  });

  it('returns false for a path that is not accessible', async () => {
    await expect(
      fileExists(path.join(tmpFile, 'nested', 'file.txt')),
    ).resolves.toBe(false);
  });
});
