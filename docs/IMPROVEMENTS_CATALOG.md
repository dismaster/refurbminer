# Improvements Catalog

Date: 2026-01-28

This catalog enumerates all notable stability improvements, grouped by risk area, with file references for implementation.

## 1) Global crash handling
- Add `process.on('uncaughtException')` and `process.on('unhandledRejection')` handlers to log and shut down gracefully.
  - Files: src/main.ts
- Add a Nest global exception filter for uniform error logging.
  - Files: src/main.ts (bootstrap), new filter file

## 2) Interval overlap prevention
- Guard every async interval to avoid overlapping runs.
  - Files: src/modules/miner-manager/miner-manager.service.ts
  - Files: src/modules/miner-data/miner-data.service.ts
  - Files: src/modules/telemetry/enhanced-telemetry.service.ts
  - Files: src/modules/actions/actions.service.ts

## 3) Async error containment
- Ensure all async interval callbacks are wrapped in try/catch.
- Use `Promise.allSettled` for concurrent tasks to prevent rejection propagation.
  - Files: src/modules/miner-manager/miner-manager.service.ts
  - Files: src/modules/actions/actions.service.ts

## 4) Blocking I/O (high risk)
- Replace synchronous `execSync` calls in periodic paths with async versions.
- Add timeouts and OS guards around command execution.
  - Files: src/modules/miner-manager/miner-manager.service.ts
  - Files: src/modules/miner-software/miner-software.service.ts
  - Files: src/modules/telemetry/utils/*

## 5) File I/O robustness
- Replace read-modify-write log flush with append-only async logs + rotation.
- Make telemetry/config writes atomic (write to temp, rename).
- Add write locks to avoid concurrent writes.
  - Files: src/modules/logging/logging.service.ts
  - Files: src/modules/telemetry/enhanced-telemetry.service.ts
  - Files: src/modules/config/config.service.ts

## 6) Shutdown safety
- Ensure all services that create timers implement `OnApplicationShutdown`.
- Stop timers and flush buffers on shutdown.
  - Files: src/modules/logging/logging.service.ts
  - Files: src/modules/actions/actions.service.ts
  - Files: src/modules/config/config.service.ts

## 7) Platform safety
- Guard Linux/Termux commands on Windows.
  - Files: src/modules/miner-manager/miner-manager.service.ts
  - Files: src/modules/miner-software/miner-software.service.ts
  - Files: src/modules/telemetry/utils/*

## 8) API resilience
- Add retry/backoff and circuit breaker for API calls.
- Standardize timeouts and error mapping.
  - Files: src/modules/api-communication/api-communication.service.ts
  - Files: src/modules/miner-data/miner-data.service.ts

## 9) Observability
- Add cycle IDs to monitoring loops.
- Persist last-success times for telemetry/config sync/miner start.
  - Files: src/modules/miner-manager/miner-manager.service.ts
  - Files: src/modules/miner-data/miner-data.service.ts
  - Files: src/modules/telemetry/enhanced-telemetry.service.ts

## 10) Data validation
- Validate config and telemetry JSON structure before use.
  - Files: src/modules/config/config.service.ts
  - Files: src/modules/telemetry/enhanced-telemetry.service.ts
