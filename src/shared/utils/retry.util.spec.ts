import { withRetry, isTimeoutError } from './retry.util';

describe('withRetry (G4)', () => {
  it('returns on first success without retrying', async () => {
    const fn = jest.fn().mockResolvedValue('ok');
    const warn = jest.fn();
    const result = await withRetry(fn, {
      label: 'test',
      baseDelayMs: 1,
      warn,
    });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('retries up to maxRetries and returns when a later attempt succeeds', async () => {
    const fn = jest
      .fn<Promise<string>, [number]>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue('ok');
    const warn = jest.fn();
    const result = await withRetry(fn, {
      label: 'test',
      maxRetries: 3,
      baseDelayMs: 1,
      warn,
    });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('attempt 1 failed: boom'),
    );
  });

  it('gives up after maxRetries and rethrows the last error', async () => {
    const fn = jest.fn().mockRejectedValue(new Error('always fails'));
    const error = jest.fn();
    await expect(
      withRetry(fn, { label: 'test', maxRetries: 2, baseDelayMs: 1, error }),
    ).rejects.toThrow('always fails');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('failed after 2 attempts'),
    );
  });

  it('logs the timeout variant for abort errors', async () => {
    const abortError = new Error('This operation was aborted');
    const fn = jest.fn().mockRejectedValue(abortError);
    const error = jest.fn();
    await expect(
      withRetry(fn, { label: 'test', maxRetries: 1, error }),
    ).rejects.toThrow('aborted');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('timeout'));
  });

  it('backoff delays grow linearly (base * attempt)', async () => {
    const fn = jest.fn().mockRejectedValue(new Error('x'));
    const start = Date.now();
    await expect(
      withRetry(fn, {
        label: 't',
        maxRetries: 3,
        baseDelayMs: 20,
        warn: jest.fn(),
      }),
    ).rejects.toThrow();
    const elapsed = Date.now() - start;
    // waits: 20 + 40 = 60ms minimum
    expect(elapsed).toBeGreaterThanOrEqual(55);
  });
});

describe('isTimeoutError', () => {
  it('detects timeout and abort messages', () => {
    expect(isTimeoutError(new Error('request timeout'))).toBe(true);
    expect(isTimeoutError(new Error('operation aborted'))).toBe(true);
    expect(isTimeoutError(new Error('connect failed'))).toBe(false);
    expect(isTimeoutError('plain string')).toBe(false);
  });
});
