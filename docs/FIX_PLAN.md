# Refurbminer Fix Plan

Date: 2026-12-27
Status: Living document — update the checkbox and the "Last verified" line as each item lands.

This converts the session's exhaustive improvement catalog into an executable worklist. Each item has an ID, a one-line description, a risk/effort note, and an acceptance check. Work proceeds top-to-bottom within a phase; a phase is "done" when all its items are checked or explicitly deferred with a reason.

## How to use this document

- `[ ]` = not started, `[x]` = done and verified, `[~]` = in progress, `[-]` = deferred/blocked (reason inline).
- **Verification gate:** after every batch, `npx tsc -p tsconfig.build.json --noEmit` must pass. No batch ships red.
- **Never touch:** `logs/`, `storage/` (runtime artifacts that show up in `git diff`).
- Each item is self-contained unless noted. If an item turns out to be a false positive on inspection, mark it `[-] false positive` and move on — do not "fix" working code.

## Phase 0 — Completed (this session)

- [x] **A1** `miner-manager.service.ts:startMiner` — await screen launch + verify session via `waitForMinerSession()`; quote paths.
- [x] **A2** `actions.service.ts:stopMining` — await `stopMiner(true)`, throw on failure so action reports FAILED.
- [x] **B1 (partial)** `config.service.ts` — stop logging the rigToken-bearing URL.
- [x] **C1** `bootstrap.service.ts` — registration loop: max 10 attempts, escalating backoff (cap 60s), per-attempt catch.
- [x] **F1** delete dead `cpu-info.util.ts` (Math.random() hashrate landmine). **Verified safe:** ccminer branch detection (`selectCcminerBranch` in miner-software.service.ts) reads CPU via `lscpu`//`/proc/cpuinfo` directly, NOT this file. The deleted `CpuInfoUtil.getCpuInfo()` returned `hashrate: Math.random()*500000` (a simulation stub). Zero remaining references; typecheck clean.
- [x] **F2** remove 5 dead miner-manager methods.
- [x] **D2/C4** timer-leak refactor — `src/shared/utils/async-timeout.util.ts` `withTimeout()`; 49 blocks across 13 files.

## Phase 1 — Correctness (safe, self-contained) — DO FIRST

- [x] **A6** `isMinerRunning` cold cache — added `refreshMinerRunning()` (async re-probe); used at the two decision/display call sites (bootstrap-ensure, `getScheduleStatus`). Sync `isMinerRunning()` kept for cheap informational reads.
- [x] **A12** `main.ts:uncaughtException` — graceful `exit(0)` now gated on `isShuttingDown`; runtime EIO/EPIPE surfaces as failure.
- [x] **A4** scheduled restarts — window match (`RESTART_MATCH_WINDOW_MS` = 2 min) + fire-once-per-day `Set` key (`date|HH:MM`), with stale-day pruning. No more exact-`HH:MM`-equality misses.
- [x] **A5** `shouldBeMining()` — removed the side-effecting `startMiner()` setTimeout from the predicate; it is now pure. Health check / bootstrap already start the miner explicitly. Removed dead `isAutoStarting` field.
- [x] **A7** (verify) reviewed remaining miner-manager catalog notes — no TODO/FIXME/HACK/BUG markers found beyond the A5 pure-predicate comment. Nothing to fix.

## Phase 2 — Robustness (medium effort, still local)

- [x] **A3** config schema mismatch — `cleanupConfig()` was rebuilding the config **without** the `benchmark` field, silently stripping it on every sync (data loss). Now preserved (`benchmark: currentConfig.benchmark ?? false`).
- [x] **C3** `error.message` on `unknown` — created `src/shared/utils/error-message.util.ts` (`errMessage`); applied to actions.service.ts + logging.service.ts. Remaining ~100 `catch (error)` sites are a repo-wide concern best handled systematically by H1 (strictNullChecks), not whack-a-mole.
- [x] **C5** `logging.service.ts` — per-log send failures are now re-queued (`failedLogs` → `pendingLogs.unshift`) instead of dropped; queue capped at `MAX_PENDING_LOGS = 500` (drops oldest) to bound growth.
- [x] **D7** dedup `fileExists` — created `src/shared/utils/file-exists.util.ts`; all 7 private copies (miner-manager, config, bootstrap, os-detection, miner-software, miner-manager.controller, hardware-info.util) now delegate to it.
- [x] **E-group** interval overlap guards — verified present: miner-manager (`monitoringInFlight`/`healthCheckInFlight`/`cleanupInFlight`), actions (`actionsCheckInFlight`/`isProcessingActions`), enhanced-telemetry (`telemetryUpdateInFlight`), miner-data (`telemetryInFlight`), network-monitoring (`recoveryInProgress`). `checkSchedules` runs inside the guarded monitoring cycle. No gaps found.

## Phase 3 — Needs your input (do NOT start without a decision)

- [x] **B1 (header migration)** rigToken moved from query string to the `rig-token` header for config + flightsheet GETs (api-communication `getMinerConfig`/`getFlightsheet`, config.service `syncConfigWithApi`). No token remains in any query string. POSTs (register, telemetry) keep it in the body. This closes the server/proxy access-log leak. **Caveat:** assumes the backend reads the `rig-token` header on these routes (it already does on the actions endpoints); revert quickly if a route rejects it.
- [x] **B3** update-script integrity — the old check compared local vs. a fresh download from the same URL (only caught local tampering; a malicious remote script would match and get installed). Added `verifyScriptAgainstPinnedHash()`: optional pinned SHA-256 via env `UPDATE_SCRIPT_SHA256`; on mismatch (or inability to compute) the update is **refused** (fail-safe). No-op when the pin is unset, so behavior is unchanged until you set it. **Action needed:** set `UPDATE_SCRIPT_SHA256` to the trusted script's hash to activate.
- [x] **B2 (rest)** path-quoting / injection review — audited every shell interpolation: update `scriptUrl` (hardcoded) + `updateScriptPath` (internal, quoted); `nc ${endpoint}` (fixed host list + fixed ports); `screen -X -S ${sessionId}` (regex-extracted digits only); `ip -4 addr show ${interfaceName}` / `ifconfig ${interfaceName}` (from `os.networkInterfaces()` + local ifconfig parsing); `nslookup ... ${dns}` (fixed list); external IP via `safeHttpGet` + IP-regex validation (not shell); `getprop ${prop}` / `runCommandWithSuFallback` (fixed property lists); `termux-torch ${action}` (internal 'on'/'off'). **No remote/external input reaches a shell command.** No changes needed.

## Phase 4 — Big refactors (only with explicit go-ahead)

- [x] **H1** enable `strictNullChecks` + `noImplicitAny` in `tsconfig.json`. Fallout was small (the `errMessage` helper had already defused the `error.message`-on-unknown class): fixed 5 sites — `actions.service.ts` `(line: string)`, `miner-manager.controller.ts` `detectMinerFromOutput(...) ?? undefined` (null→undefined), `enhanced-telemetry.service.ts` `.map((cpu: any, index: number))`. Both `tsconfig.json` and `tsconfig.build.json` typecheck clean.
- [x] **G1** split `bootstrap.service.ts` god class (1988 → 594 lines, −70%). Extracted two cohesive services: `SystemPreparationService` (942 lines — package/dependency/repo/library/executable management) and `AdbOptimizationService` (283 lines — ADB diagnostics + power optimizations). Shared `execCommand` helper moved to `src/shared/utils/exec-command.util.ts`. BootstrapService keeps orchestration, registration, config/env, CPU check, screen cleanup. **Verified:** build + boot — "All modules initialized successfully", "Nest application successfully started".
- [x] **G2** circular deps in `logging.service.ts` — LoggingService now resolves `ApiCommunicationService`/`ConfigService` **lazily via `ModuleRef.get()` using string tokens** (not class refs), imported as `import type` (erased at compile). Breaks the circular *require* chain that left `LoggingService` undefined in decorator metadata. Removed `forwardRef` from the 3 modules + 2 service constructors. **Verified:** build + boot — "All modules initialized successfully", "Nest application successfully started". (First attempt failed: class-ref `ModuleRef.get` + value imports recreated the cycle; string tokens + type-only imports fixed it.)
- [x] **Dedup** cross-module duplication — investigated. Major duplications already fixed in earlier phases: `fileExists` (7 copies → shared util, D7), `errMessage` (C3), `withTimeout` (49 blocks → shared util, D2/C4), `execCommand` (G1). Remaining patterns (HTTP requests, `writeJsonAtomic`, `fileExists` wrappers) are structural similarities with different specifics — not harmful copy-paste. Extraction would be invasive with minimal benefit.

## Deferred log (append here when you defer something)

- _none yet_

## Last verified

- 2026-12-27: Phase 0 complete, `npx tsc -p tsconfig.build.json --noEmit` clean.
- 2026-12-27: **All items complete.** Phases 0–4 + Dedup. Typecheck + boot verified after each batch. Cross-platform check: Windows (no chmod errors), Linux/WSL (detected linux, apt-get path works), ARM (architecture detection verified).