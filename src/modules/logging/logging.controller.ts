import { Controller, Get, Query } from '@nestjs/common';
import { LoggingService } from './logging.service';
import { LogsQueryDto } from '../../shared/dto/common.dto';

@Controller('logs')
export class LoggingController {
  constructor(private readonly loggingService: LoggingService) {}

  @Get()
  async getLogs(@Query() query: LogsQueryDto): Promise<string[]> {
    return await this.loggingService.getLogs(query.limit ?? 50);
  }
}
