# Implementation Log

Date: 2026-01-28

## Phase 1 — Crash Guardrails (Implemented)

### Global crash handling
- Added global exception filter to log uncaught errors and respond safely.
- Added process-level handlers for `uncaughtException` and `unhandledRejection`.
- Enabled Nest shutdown hooks and unified shutdown path with timeout.

Files:
- src/main.ts
- src/shared/filters/global-exception.filter.ts

### Interval overlap prevention
- Added in-flight guards and error handling to interval loops.

Files:
- src/modules/actions/actions.service.ts
- src/modules/miner-data/miner-data.service.ts
- src/modules/telemetry/enhanced-telemetry.service.ts
- src/modules/miner-manager/miner-manager.service.ts

### Shutdown safety
- Added cleanup hooks for services with timers.

Files:
- src/modules/actions/actions.service.ts
- src/modules/config/config.service.ts
- src/modules/logging/logging.service.ts

## Remaining Phases
None. All stabilization phases are implemented as of 2026-01-28.

## Phase 2 — Blocking I/O (Implemented)

### Async miner status checks in health loop
- Added non-blocking `screen -ls` path for the high-frequency health check.

### Async screen output capture
- Replaced blocking `screen -X hardcopy` and `screen -X info` calls in health checks with async execution.

### Telemetry I/O throttling
- Added short-lived caches for network and battery info to reduce synchronous system calls.

### Async schedule checks
- Replaced blocking session count and miner status checks in schedule logic with async helpers.

### Async session cleanup
- Added async screen session cleanup for dead session detection in health checks.

### Platform guard for screen commands
- Added Windows guard to avoid executing `screen` commands on unsupported platforms.

### Platform guard for telemetry commands
- Added Windows guards in network and battery info utilities to avoid unsupported shell commands.

### Network monitoring async commands
- Replaced blocking `execSync` usage in network monitoring with async command execution and non-blocking delays.

### Hardware info async commands
- Converted hardware info collection to async execution to avoid blocking telemetry and bootstrap flows.

### Battery info async commands
- Converted battery info collection to async execution to reduce blocking in telemetry collection.

### Network info async commands
- Converted network info collection to async execution to reduce blocking in telemetry collection.

### OS detection async commands
- Converted OS detection shell calls to async execution to avoid blocking bootstrap and system info collection.

### Miner software async commands
- Converted miner software shell calls (compatibility checks, downloads, installs) to async execution.

### Miner manager async lifecycle helpers
- Converted miner status checks, session cleanup, and stop/start prep steps to async execution.

### Miner telemetry utils async commands
- Converted miner summary, pool, and thread stats utilities to async exec.
- Converted miner API endpoint discovery to async exec with cached results.

### Bootstrap async commands
- Converted bootstrap package checks, repo setup, ADB diagnostics/optimizations, and screen cleanup to async exec.

### Environment detection async commands
- Converted flightsheet environment detection (root/huge pages checks) to async exec and updated endpoints.

### Miner output file I/O async
- Converted miner output capture file reads/writes in miner-manager service and controller to async fs operations.

### Network monitoring async file read
- Converted network restored logging to async config read to avoid blocking.

### Telemetry storage async writes
- Converted telemetry storage directory setup, stale data clearing, and atomic writes to async fs operations.
- Converted previous telemetry read/repair path to async fs operations.

### Telemetry/config write locks
- Added serialized write queues for telemetry and config atomic writes to prevent concurrent write races.

### Logging rotation
- Added size-based log rotation and serialized flushes to avoid concurrent log writes.

### Startup baseline logging
- Logged Node version, platform, arch, and OS release at startup.

### Config service async file I/O
- Converted config reads/writes, backups, and validation to async fs operations.
- Made config accessors async and updated call sites to await config access.

### Bootstrap async file I/O
- Converted config and .env initialization, apt sources validation, and screen socket cleanup to async fs operations.

## Phase 4 — API Resilience (Implemented)

### Retry wrapper for API calls
- Added retry logic for config fetch, telemetry update, and flightsheet fetch.

## Phase 5 — Observability (Implemented)

### Telemetry cycle markers
- Added telemetry cycle debug logs and `updatedAt` field in telemetry output.

### Structured log metadata
- Added structured metadata (cycle IDs, miner IDs, action IDs) to key logs.

### Dependency updates
- Updated dependencies and devDependencies to latest versions.
- Re-ran `npm run build` successfully after upgrades.
- Bumped @nestjs/config to v4 and rebuilt successfully.

### Phase 10 schema validation
- Added deeper config schema validation when reading config files.
- Added telemetry schema validation for cached snapshots and previous telemetry reads.

### Config sync timestamps
- Added last successful config sync timestamp logging.

### Miner/telemetry timestamps
- Added last miner start and telemetry send/generated timestamps for health reporting.

### Health endpoint
- Added /health endpoint with miner status and last-success timestamps.

## Phase 6 — Data Validation (Implemented)

### Flightsheet validation
- Validate flightsheet structure (pools, threads/cpu settings) before applying updates.

### API config validation
- Added basic API config payload validation before applying updates.

## Phase 7 — Telemetry Blocking Reduction (Implemented)

### Hardware info caching
- Added short-lived cache for hardware info to reduce repeated execSync calls.
### Hardware log throttling
- Throttled Termux temperature/lshw debug logs to reduce noise.

### Miner telemetry caching
- Added short-lived caches for miner summary, pool stats, and thread performance.
- Reordered cache checks to avoid process detection when cached values are fresh.

### Screen availability caching
- Added cached screen availability checks to avoid repeated errors before `screen` is installed.

### Shutdown idempotency
- Removed manual signal handlers to avoid duplicate shutdown hooks.
- Added shutdown guards in miner-manager and network monitoring to prevent duplicate cleanup/logs.

### Screen guard extensions
- Added screen-availability guards to session cleanup and session count helpers.

### Startup grace for health checks
- Added a 2-minute startup grace period to prevent false error reporting immediately after restart.

### Benchmark error suppression
- Skip logging flightsheet-change errors to the API while benchmark mode is active.

## Build Verification
- Installed dependencies and ran `npm run build` successfully.
- Re-ran `npm run build` after shutdown fixes successfully.
- Re-ran `npm run build` after observability/validation changes successfully.
- Re-ran `npm run build` after miner telemetry caching successfully.
- Re-ran `npm run build` after cache reordering successfully.
- Re-ran `npm run build` after hardware log throttling successfully.
- Re-ran `npm run build` after config/bootstrap/miner-manager async updates successfully.
- Re-ran `npm run build` after API circuit breaker and log rotation changes successfully.

## Phase 3 — File I/O Robustness (Implemented)

### Atomic telemetry writes
- Switched telemetry and historical data writes to atomic temp-file renames to prevent partial writes.

### Atomic config writes
- Switched config saves to atomic temp-file renames to prevent partial writes.

### Log flush optimization
- Switched log buffer flush to append-first with trimming, reducing read-modify-write overhead.

Files:
- src/modules/miner-manager/miner-manager.service.ts
- src/modules/miner-data/miner-data.service.ts
- src/modules/config/config.service.ts
- src/modules/telemetry/utils/miner/miner-summary.util.ts
- src/modules/telemetry/utils/miner/miner-pool.util.ts
- src/modules/telemetry/utils/miner/miner-threads.util.ts
- src/modules/telemetry/enhanced-telemetry.service.ts
- src/modules/telemetry/utils/hardware/hardware-info.util.ts
- src/modules/flightsheet/flightsheet.service.ts
- src/app.controller.ts
- src/modules/device-monitoring/network-monitoring/network-monitoring.service.ts
- src/main.ts
- src/modules/telemetry/utils/network-info.util.ts
- src/modules/telemetry/utils/battery-info.util.ts
- src/modules/telemetry/enhanced-telemetry.service.ts
- src/modules/config/config.service.ts
- src/modules/logging/logging.service.ts
- src/modules/api-communication/api-communication.service.ts
