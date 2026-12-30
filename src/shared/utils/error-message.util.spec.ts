import { errMessage } from './error-message.util';

describe('errMessage', () => {
  it('extracts the message from an Error', () => {
    expect(errMessage(new Error('boom'))).toBe('boom');
  });

  it('stringifies non-Error values', () => {
    expect(errMessage('plain string')).toBe('plain string');
    expect(errMessage(42)).toBe('42');
    expect(errMessage(null)).toBe('null');
    expect(errMessage(undefined)).toBe('undefined');
    expect(errMessage({ code: 'X' })).toBe('[object Object]');
  });
});
