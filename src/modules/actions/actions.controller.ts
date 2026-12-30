import {
  Controller,
  Post,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ActionsService } from './actions.service';
import { ConfigService } from '../config/config.service';

@Controller('actions')
@UseGuards(ThrottlerGuard)
export class ActionsController {
  constructor(
    private readonly actionsService: ActionsService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Manually trigger a check for pending actions
   */
  @Post('check')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async checkActions() {
    await this.actionsService.checkForPendingActions();
    return { success: true, message: 'Action check triggered' };
  }

  /**
   * Manually trigger miner restart
   */
  @Post('restart-miner')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async restartMiner() {
    if (await this.configService.getBenchmarkFlag()) {
      throw new BadRequestException(
        'Cannot restart miner during benchmark mode',
      );
    }
    await this.actionsService.restartMiner();
    return { success: true, message: 'Miner restart initiated' };
  }

  /**
   * Manually trigger config reload
   */
  @Post('reload-config')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async reloadConfig() {
    await this.actionsService.reloadConfig();
    return { success: true, message: 'Config reload initiated' };
  }

  /**
   * Manually stop mining
   */
  @Post('stop')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async stopMining() {
    if (await this.configService.getBenchmarkFlag()) {
      throw new BadRequestException('Cannot stop mining during benchmark mode');
    }
    await this.actionsService.stopMining();
    return { success: true, message: 'Mining stopped' };
  }

  /**
   * Manually start mining
   */
  @Post('start')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async startMining() {
    if (await this.configService.getBenchmarkFlag()) {
      throw new BadRequestException(
        'Cannot start mining during benchmark mode',
      );
    }
    await this.actionsService.startMining();
    return { success: true, message: 'Mining started' };
  }
}
