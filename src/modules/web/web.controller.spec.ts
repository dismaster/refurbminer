import { WebController } from './web.controller';

describe('WebController', () => {
  it('returns telemetry from the injected service', async () => {
    const telemetry = { miner: 'x' };
    const mockService = {
      getTelemetryData: jest.fn().mockResolvedValue(telemetry),
    };
    const controller = new WebController(mockService as never);

    await expect(controller.getTelemetry()).resolves.toBe(telemetry);
    expect(mockService.getTelemetryData).toHaveBeenCalledTimes(1);
  });

  it('propagates service errors', async () => {
    const mockService = {
      getTelemetryData: jest.fn().mockRejectedValue(new Error('boom')),
    };
    const controller = new WebController(mockService as never);

    await expect(controller.getTelemetry()).rejects.toThrow('boom');
  });
});
