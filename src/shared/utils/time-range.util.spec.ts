import { timeToMinutes, isWithinRestartWindow } from './time-range.util';

describe('timeToMinutes', () => {
  it('converts HH:MM to minutes', () => {
    expect(timeToMinutes('00:00')).toBe(0);
    expect(timeToMinutes('08:30')).toBe(510);
    expect(timeToMinutes('23:59')).toBe(1439);
  });
});

describe('isWithinRestartWindow', () => {
  const base = new Date('2026-12-30T10:00:00');

  it('is true inside the window after the scheduled time', () => {
    const now = new Date(base);
    now.setMinutes(now.getMinutes() + 1);
    expect(isWithinRestartWindow(now, '10:00', 120000)).toBe(true);
  });

  it('is false before the scheduled time', () => {
    const now = new Date(base);
    now.setMinutes(now.getMinutes() - 5);
    expect(isWithinRestartWindow(now, '10:00', 120000)).toBe(false);
  });

  it('is false beyond the window', () => {
    const now = new Date(base);
    now.setMinutes(now.getMinutes() + 5);
    expect(isWithinRestartWindow(now, '10:00', 120000)).toBe(false);
  });

  it('is false for malformed HH:MM', () => {
    expect(isWithinRestartWindow(base, 'abc', 120000)).toBe(false);
  });
});
