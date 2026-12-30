# Stabilization Plan

Date: 2026-01-28

## Goal
Reduce crashes and hangs by addressing top-risk stability issues (blocking I/O, unhandled async errors, and interval overlap), while improving shutdown safety and observability.

## Scope
Backend (NestJS) runtime stability, telemetry/monitoring loops, miner management process control, logging/IO reliability.

## Phases

### Phase 0 — Evidence & Baseline (Immediate)
- Capture crash symptoms: timestamps, last log entries, platform, and active miner.
- Confirm Node version and OS type in logs at startup.
- Identify whether crash is a hard exit, unhandled rejection, or event-loop stall.

### Phase 1 — Crash Guardrails (Highest priority)
- Add global handlers for `uncaughtException` and `unhandledRejection` in app bootstrap.
- Add a global Nest exception filter for consistent logging.
- Ensure all intervals wrap async work with try/catch and set `inFlight` guards to prevent overlap.
- Ensure all services with timers implement `OnApplicationShutdown` and clear timers.

### Phase 2 — Blocking I/O & External Processes
- Replace hot-path `execSync` with async `exec`/`spawn` + timeouts.
- Gate OS-specific commands by platform and feature detection.
- Add timeouts and circuit breakers to repeated external process calls.

### Phase 3 — File I/O Safety
- Switch logging to append-only async writes and rotate logs.
- Make telemetry/config writes atomic and guard against concurrent writes.

### Phase 4 — Observability
- Add structured context to logs (cycle IDs, action IDs, miner IDs).
- Persist last-success timestamps for telemetry, config sync, and miner start.

## Acceptance Criteria
- No process exit from unhandled promise rejections.
- No overlapping interval execution.
- All timers cleared on shutdown.
- Telemetry and miner loops do not block the event loop.
- Logs show consistent lifecycle and error context.
