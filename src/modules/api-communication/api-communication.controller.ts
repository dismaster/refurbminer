import { Controller, Get, Post, Put, Body, Param } from '@nestjs/common';
import { ApiCommunicationService } from './api-communication.service';
import {
  ActionIdParamDto,
  MinerIdParamDto,
  RegisterMinerDto,
  UpdateActionStatusDto,
} from '../../shared/dto/common.dto';

@Controller('api')
export class ApiCommunicationController {
  constructor(private readonly apiService: ApiCommunicationService) {}

  @Post('register-miner')
  async registerMiner(@Body() body: RegisterMinerDto) {
    return this.apiService.registerMiner(body.metadata, body.minerIp);
  }

  @Get('miner-config')
  async getMinerConfig() {
    return this.apiService.getMinerConfig();
  }

  @Get('flightsheet')
  async getFlightsheet() {
    return this.apiService.getFlightsheet();
  }

  @Get('miner-actions/:minerId/pending')
  async getPendingMinerActions(@Param() params: MinerIdParamDto) {
    return this.apiService.getPendingMinerActions(params.minerId);
  }

  @Put('miner-actions/:actionId/complete')
  async updateMinerActionStatus(
    @Param() params: ActionIdParamDto,
    @Body() body: UpdateActionStatusDto,
  ) {
    return this.apiService.updateMinerActionStatus(
      params.actionId,
      body.status,
      body.error,
    );
  }
}
