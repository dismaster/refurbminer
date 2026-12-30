import { Response } from 'express';
import { join } from 'path';
import { AppController } from './app.controller';

describe('AppController', () => {
  let controller: AppController;
  let res: Partial<Response>;
  const mockServices = {
    configService: { getLastSyncSuccessAt: jest.fn().mockReturnValue(null) },
    minerManagerService: {
      isMinerRunningAsync: jest.fn().mockResolvedValue(true),
      getLastMinerStartAt: jest.fn().mockReturnValue(123),
    },
    minerDataService: {
      getLastTelemetrySentAt: jest.fn().mockReturnValue(456),
    },
    telemetryService: {
      getLastTelemetryGeneratedAt: jest.fn().mockReturnValue(789),
    },
  };

  beforeEach(() => {
    controller = new AppController(
      mockServices.configService as never,
      mockServices.minerManagerService as never,
      mockServices.minerDataService as never,
      mockServices.telemetryService as never,
    );
    res = { sendFile: jest.fn() };
  });

  describe('root', () => {
    it('serves dist/public/index.html', () => {
      controller.root(res as Response);
      expect(res.sendFile).toHaveBeenCalledWith(
        join(process.cwd(), 'dist', 'public', 'index.html'),
      );
    });
  });

  describe('health', () => {
    it('returns aggregated health info', async () => {
      const health = await controller.health();
      expect(health).toMatchObject({
        status: 'ok',
        minerRunning: true,
        lastMinerStartAt: 123,
        lastTelemetrySentAt: 456,
        lastTelemetryGeneratedAt: 789,
      });
      expect(health.timestamp).toBeTruthy();
    });
  });
});
