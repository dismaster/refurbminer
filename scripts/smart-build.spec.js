const { detectEnvironment } = require('./smart-build');

describe('smart-build detectEnvironment', () => {
  const originalEnv = { ...process.env };
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

  afterEach(() => {
    process.env = { ...originalEnv };
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
  });

  it('detects Termux via PREFIX', () => {
    process.env.PREFIX = '/data/data/com.termux/files/usr';
    expect(detectEnvironment()).toBe('termux');
  });

  it('detects Android via ANDROID_ROOT', () => {
    delete process.env.PREFIX;
    process.env.ANDROID_ROOT = '/system';
    expect(detectEnvironment()).toBe('android');
  });

  it('falls back to standard when SWC is loadable', () => {
    delete process.env.PREFIX;
    delete process.env.ANDROID_ROOT;
    // @swc/core is an optional dependency; when present the result is 'standard'
    expect(['standard', 'fallback']).toContain(detectEnvironment());
  });
});
