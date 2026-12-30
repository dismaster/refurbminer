# Changelog — 2026-01-28

## Fixed
- Telemetry now uses the async miner-running check to prevent stale “stopped” status when miners are actively running.
- Telemetry snapshot reads no longer trigger extra cycles on frontend refresh.
- Prevented false miner restarts from pool name-only flightsheet changes.
- App version now resolves correctly from package.json when running from dist and updates telemetry snapshots.
- Added schema validation for config and cached telemetry snapshots.
- Added log rotation and serialized writes for log/config/telemetry files.
- Added API retry + circuit breaker protections.
- Added structured log metadata (cycle IDs, miner IDs, action IDs).
- Updated dependencies to latest versions.

## Files Updated
- [src/modules/telemetry/enhanced-telemetry.service.ts](src/modules/telemetry/enhanced-telemetry.service.ts)
- [src/modules/telemetry/telemetry.controller.ts](src/modules/telemetry/telemetry.controller.ts)
- [src/modules/flightsheet/flightsheet.service.ts](src/modules/flightsheet/flightsheet.service.ts)
- [src/modules/miner-manager/miner-manager.service.ts](src/modules/miner-manager/miner-manager.service.ts)
- [src/modules/miner-data/miner-data.service.ts](src/modules/miner-data/miner-data.service.ts)
- [src/modules/actions/actions.service.ts](src/modules/actions/actions.service.ts)
- [src/modules/logging/logging.service.ts](src/modules/logging/logging.service.ts)
- [src/modules/config/config.service.ts](src/modules/config/config.service.ts)
- [src/modules/api-communication/api-communication.service.ts](src/modules/api-communication/api-communication.service.ts)
- [src/main.ts](src/main.ts)
- [package.json](package.json)
