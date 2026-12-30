# Crash Triage Runbook

Date: 2026-01-28

## Quick Triage Steps
1) Capture time of crash/hang and last 100 log lines.
2) Check if crash is a hard exit vs. unresponsive hang.
3) Identify whether a miner action or telemetry update ran immediately before failure.

## Evidence to Collect
- logs/app.log (last 200 lines)
- Node version and OS
- Active miner software and flightsheet
- Last telemetry update time
- Any recent actions from API

## Indicators of Root Cause
- Sudden exit without log entry: likely `unhandledRejection`/`uncaughtException`.
- Stalls with watchdog warnings: blocking `execSync` or long-running I/O.
- Repeated error bursts: interval overlap or retry storms.

## Suggested Diagnostic Enhancements
- Add a crash marker file on fatal errors.
- Log `process.memoryUsage()` on every watchdog timeout.
- Log in-flight interval flags and duration.

## Recovery Steps
- Restart app and verify first 2 minutes of logs.
- Validate config JSON and telemetry JSON are parseable.
- Verify miner binaries exist and are executable.
