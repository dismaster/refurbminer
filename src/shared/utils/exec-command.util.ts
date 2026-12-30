import { exec, ExecOptionsWithStringEncoding } from 'child_process';
import { promisify } from 'util';

export type ExecOptionsString = Omit<
  ExecOptionsWithStringEncoding,
  'encoding'
> & {
  encoding?: BufferEncoding;
  stdio?: any;
};

const execAsync = promisify(exec) as (
  command: string,
  options?: ExecOptionsWithStringEncoding,
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Execute a shell command and return stdout.
 * Shared across bootstrap services (system-preparation, ADB optimization, etc.).
 */
export const execCommand = async (
  command: string,
  options: ExecOptionsString = {},
): Promise<string> => {
  const { stdout } = await execAsync(command, {
    encoding: 'utf8',
    ...options,
  } as ExecOptionsWithStringEncoding);
  return stdout ?? '';
};
