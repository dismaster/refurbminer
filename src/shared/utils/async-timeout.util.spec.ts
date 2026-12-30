import { withTimeout } from './async-timeout.util';

describe('withTimeout', () => {
  it('resolves with the promise value when it settles in time', async () => {
    await expect(
      withTimeout(Promise.resolve('ok'), 1000, 'too slow'),
    ).resolves.toBe('ok');
  });

  it('rejects with the given message when the timeout fires first', async () => {
    const never = new Promise(() => {});
    await expect(withTimeout(never, 50, 'too slow')).rejects.toThrow(
      'too slow',
    );
  });

  it('does not leave a pending timer after success (no leak)', async () => {
    jest.useFakeTimers();
    try {
      const result = withTimeout(Promise.resolve('ok'), 5000, 'too slow');
      await expect(result).resolves.toBe('ok');
      // After settling, the timeout timer must have been cleared
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('swallows a late rejection from the losing operation (no unhandled rejection)', async () => {
    let rejectLate: (e: Error) => void = () => {};
    const late = new Promise<string>((_, reject) => {
      rejectLate = reject;
    });
    await expect(withTimeout(late, 20, 'timeout wins')).rejects.toThrow(
      'timeout wins',
    );
    // Late rejection arrives after the race settled — must not crash the process
    expect(() => rejectLate(new Error('late'))).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });
});
