import { Controller, Get } from '@nestjs/common';
import { EnhancedTelemetryService } from '../telemetry/enhanced-telemetry.service';
import { TelemetryData } from '../telemetry/utils/network-info.util';
import { withTimeout } from '../../shared/utils/async-timeout.util';

@Controller()
export class WebController {
  constructor(private readonly telemetryService: EnhancedTelemetryService) {}

  @Get('api/telemetry')
  async getTelemetry(): Promise<TelemetryData | null> {
    return await withTimeout(
      this.telemetryService.getTelemetryData(),
      15000,
      'Telemetry fetch timeout after 15 seconds',
    );
  }
}
