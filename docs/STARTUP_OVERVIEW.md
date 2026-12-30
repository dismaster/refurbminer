# Startup Overview

Date: 2026-01-28

This document describes the application startup sequence, the order of module initialization, and when bootstrap begins.

## High-level sequence (by lifecycle)

1) **Process entry + Nest app creation**
- Creates the Nest app, installs global exception filter, enables shutdown hooks and CORS, starts listening.
- Source: [src/main.ts](../src/main.ts)

2) **App module initialization (global startup log)**
- Logs “Application startup” and basic system info.
- Source: [src/app.module.ts](../src/app.module.ts)

3) **Module initialization order (import order in AppModule)**
Nest initializes modules in the order listed in [src/app.module.ts](../src/app.module.ts). That order matters for `onModuleInit()` calls.

Import order:
1. LoggingModule
2. ApiCommunicationModule
3. ConfigModule
4. BootstrapModule  ⟵ **Bootstrap starts here**
5. MinerManagerModule
6. MinerSoftwareModule
7. DeviceMonitoringModule
8. NetworkMonitoringModule
9. TelemetryModule
10. FlightsheetModule
11. ActionsModule
12. MinerDataModule
13. WebModule
14. ServeStaticModule

## Detailed module behaviors at startup

### ConfigModule → ConfigService.onModuleInit()
- Ensures config directory exists and validates config.
- **Does not** sync with API yet. Sync is triggered after registration by bootstrap.
- Source: [src/modules/config/config.service.ts](../src/modules/config/config.service.ts)

### BootstrapModule → BootstrapService.onModuleInit()  ✅ **Bootstrap starts here**
- Ensures config exists and `.env` has required defaults.
- Installs dependencies and ensures executables.
- Registration loop until `minerId` is assigned (blocks next steps until success).
- After registration:
  - Triggers config sync.
  - Triggers initial flightsheet fetch + miner start.
  - Runs CPU compatibility checks.
  - Termux-only cleanup + ADB optimizations.
- Source: [src/modules/bootstrap/bootstrap.service.ts](../src/modules/bootstrap/bootstrap.service.ts)

### MinerManagerModule → MinerManagerService.onModuleInit()
- Initializes monitoring timers and startup grace period.
- **Does not start miner here**; bootstrap triggers miner start.
- Source: [src/modules/miner-manager/miner-manager.service.ts](../src/modules/miner-manager/miner-manager.service.ts)

### NetworkMonitoringModule → NetworkMonitoringService.onModuleInit()
- Runs initial connectivity check and starts periodic monitoring.
- Source: [src/modules/device-monitoring/network-monitoring/network-monitoring.service.ts](../src/modules/device-monitoring/network-monitoring/network-monitoring.service.ts)

### TelemetryModule → EnhancedTelemetryService.onModuleInit()
- Starts telemetry collection immediately and then on interval.
- Source: [src/modules/telemetry/enhanced-telemetry.service.ts](../src/modules/telemetry/enhanced-telemetry.service.ts)

### ActionsModule → ActionsService.onModuleInit()
- Starts actions polling interval and initial check after 5 seconds.
- Source: [src/modules/actions/actions.service.ts](../src/modules/actions/actions.service.ts)

### MinerDataModule → MinerDataService.onModuleInit()
- Sends telemetry immediately and then every 60s **only if** `minerId` and `rigToken` are available.
- Source: [src/modules/miner-data/miner-data.service.ts](../src/modules/miner-data/miner-data.service.ts)

### MonitoringModule → ProcessMonitorService.onModuleInit() (if wired)
- Starts watchdog heartbeat checks.
- Source: [src/modules/monitoring/process-monitor.service.ts](../src/modules/monitoring/process-monitor.service.ts)

## Startup sequence diagram

```mermaid
sequenceDiagram
  participant Proc as main.ts
  participant App as AppModule
  participant Config as ConfigService
  participant Boot as BootstrapService
  participant Miner as MinerManagerService
  participant Net as NetworkMonitoringService
  participant Tele as EnhancedTelemetryService
  participant Act as ActionsService
  participant Data as MinerDataService

  Proc->>App: NestFactory.create(AppModule)
  Proc->>Proc: enable shutdown hooks + CORS
  Proc->>Proc: app.listen()
  App->>App: onModuleInit() log system info
  App->>Config: onModuleInit()
  Config->>Config: validate config (no API sync yet)
  App->>Boot: onModuleInit()
  Boot->>Boot: ensure config + .env
  Boot->>Boot: install deps + ensure executables
  Boot->>Boot: register miner (loop until minerId)
  Boot->>Config: triggerConfigSyncAfterRegistration()
  Boot->>Miner: triggerInitialFlightsheetFetchAndStart()
  Boot->>Boot: CPU compatibility + Termux optimizations
  App->>Miner: onModuleInit() set monitoring timers
  App->>Net: onModuleInit() start connectivity monitor
  App->>Tele: onModuleInit() start telemetry collection
  App->>Act: onModuleInit() start actions polling
  App->>Data: onModuleInit() start telemetry send (if IDs present)
```

## Manual bootstrap entrypoint
- `/bootstrap/restart` calls `BootstrapService.onModuleInit()` again.
- Source: [src/modules/bootstrap/bootstrap.controller.ts](../src/modules/bootstrap/bootstrap.controller.ts)
