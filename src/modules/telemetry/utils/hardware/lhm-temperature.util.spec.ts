import { parseLhmSensorJson, parseWmiSensorJson } from './lhm-temperature.util';

describe('parseLhmSensorJson', () => {
  it('prefers the CPU Package sensor', () => {
    const json = [
      {
        Text: 'CPU Package',
        Type: 'Temperature',
        Value: 55,
      },
      { Text: 'Core (T0)', Type: 'Temperature', Value: 52 },
      { Text: 'GPU Core', Type: 'Temperature', Value: 40 },
    ];
    expect(parseLhmSensorJson(json)).toBe(55);
  });

  it('falls back to max of CPU core sensors', () => {
    const json = [
      { Text: 'Core (T0)', Type: 'Temperature', Value: 52 },
      { Text: 'Core (T1)', Type: 'Temperature', Value: 61 },
    ];
    expect(parseLhmSensorJson(json)).toBe(61);
  });

  it('walks nested Children nodes', () => {
    const json = [
      {
        Text: 'CPU',
        Type: 'Motherboard',
        Children: [{ Text: 'CPU Package', Type: 'Temperature', Value: 48 }],
      },
    ];
    expect(parseLhmSensorJson(json)).toBe(48);
  });

  it('returns null without CPU temperature sensors', () => {
    const json = [
      { Text: 'GPU Core', Type: 'Temperature', Value: 40 },
      { Text: 'CPU Total', Type: 'Load', Value: 12 },
    ];
    expect(parseLhmSensorJson(json)).toBeNull();
  });

  it('returns null for malformed input', () => {
    expect(parseLhmSensorJson(null)).toBeNull();
    expect(parseLhmSensorJson('nonsense')).toBeNull();
  });
});

describe('parseWmiSensorJson', () => {
  it('reads ConvertTo-Json array rows', () => {
    const rows = [
      { Name: 'CPU Package', SensorType: 'Temperature', Value: 55 },
      { Name: 'Core (T0)', SensorType: 'Temperature', Value: 52 },
      { Name: 'CPU Total', SensorType: 'Load', Value: 12 },
    ];
    expect(parseWmiSensorJson(rows)).toBe(55);
  });

  it('handles a single object row', () => {
    const row = { Name: 'CPU Package', SensorType: 'Temperature', Value: 49 };
    expect(parseWmiSensorJson(row)).toBe(49);
  });

  it('returns null for empty or malformed input', () => {
    expect(parseWmiSensorJson([])).toBeNull();
    expect(parseWmiSensorJson(null)).toBeNull();
  });
});
