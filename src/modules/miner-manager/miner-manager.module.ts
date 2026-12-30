import { Module } from '@nestjs/common';
import { MinerManagerService } from './miner-manager.service';
import { MinerManagerController } from './miner-manager.controller';
import { MinerErrorTrackerService } from './services/miner-error-tracker.service';
import { MinerOutputAnalyzerService } from './services/miner-output-analyzer.service';
import { MinerScreenService } from './services/miner-screen.service';
import { LoggingModule } from '../logging/logging.module';
import { ApiCommunicationModule } from '../api-communication/api-communication.module';
import { FlightsheetModule } from '../flightsheet/flightsheet.module';
import { ConfigModule } from '../config/config.module';
import { MinerSoftwareModule } from '../miner-software/miner-software.module';
import { NetworkMonitoringModule } from '../device-monitoring/network-monitoring/network-monitoring.module';

@Module({
  imports: [
    LoggingModule,
    ApiCommunicationModule,
    FlightsheetModule,
    ConfigModule,
    MinerSoftwareModule,
    NetworkMonitoringModule,
  ],
  providers: [
    MinerManagerService,
    MinerErrorTrackerService,
    MinerOutputAnalyzerService,
    MinerScreenService,
  ],
  controllers: [MinerManagerController],
  exports: [MinerManagerService],
})
export class MinerManagerModule {}
