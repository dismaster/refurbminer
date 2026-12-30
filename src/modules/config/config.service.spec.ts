import { ConfigService } from './config.service';
import { LoggingService } from '../logging/logging.service';
import { HttpService } from '@nestjs/axios';

describe('ConfigService', () => {
  let service: ConfigService;
  let mockLogging: { log: jest.Mock };

  beforeEach(() => {
    mockLogging = { log: jest.fn() };
    service = new ConfigService(
      mockLogging as unknown as LoggingService,
      {} as HttpService,
    );
  });

  describe('cleanupConfig', () => {
    it('preserves the benchmark flag (regression: it was silently dropped before)', async () => {
      const input = {
        minerId: 'm1',
        rigId: 'r1',
        name: 'Rig',
        benchmark: true,
        thresholds: { maxCpuTemp: 90 },
        schedules: {
          scheduledMining: { enabled: true, periods: [] },
          scheduledRestarts: [],
        },
      };
      jest
        .spyOn(service, 'getConfig' as never)
        .mockResolvedValue(input as never);
      const saveSpy = jest
        .spyOn(service, 'saveConfig' as never)
        .mockResolvedValue(true as never);

      const result = await service.cleanupConfig();

      expect(result).toBe(true);
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({ benchmark: true }),
      );
    });

    it('defaults benchmark to false when absent', async () => {
      jest.spyOn(service, 'getConfig' as never).mockResolvedValue({
        minerId: 'm1',
        rigId: 'r1',
        name: 'Rig',
      } as never);
      const saveSpy = jest
        .spyOn(service, 'saveConfig' as never)
        .mockResolvedValue(true as never);

      await service.cleanupConfig();

      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({ benchmark: false }),
      );
    });

    it('applies threshold defaults', async () => {
      jest.spyOn(service, 'getConfig' as never).mockResolvedValue({
        minerId: 'm1',
        rigId: 'r1',
        name: 'Rig',
      } as never);
      const saveSpy = jest
        .spyOn(service, 'saveConfig' as never)
        .mockResolvedValue(true as never);

      await service.cleanupConfig();

      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          thresholds: expect.objectContaining({
            maxCpuTemp: 85,
            maxBatteryTemp: 45,
            maxStorageUsage: 90,
            minHashrate: 0,
            shareRatio: 0.5,
          }),
        }),
      );
    });

    it('returns false when no config file exists', async () => {
      jest
        .spyOn(service, 'getConfig' as never)
        .mockResolvedValue(null as never);

      await expect(service.cleanupConfig()).resolves.toBe(false);
    });
  });
});
