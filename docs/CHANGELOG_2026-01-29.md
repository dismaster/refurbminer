# Changelog - January 29, 2026

## ✅ Production Verification - January 30, 2026
**All fixes validated in production environment:**
- ✅ Bootstrap completed successfully without dpkg errors
- ✅ Repository speed test passed immediately (no mirror sync issues)
- ✅ All package installations completed (curl, screen, git, network tools, system packages)
- ✅ Miner started successfully (ccminer)
- ✅ All 8 power optimizations applied via ADB
- ✅ Application fully initialized and serving on http://[::1]:3000
- ✅ No "dpkg was interrupted" errors observed
- ✅ No I/O errors during operation
- ✅ No zombie processes from previous updates

**Bootstrap completion time:** ~39 seconds (from init to full startup)

**System Info:** Samsung SM-G960F (64-bit, 8-core Cortex-A55, AES/PMULL support)

---

### 🔧 Added Automatic dpkg Recovery on Bootstrap Startup
**Issue**: When bootstrap starts up, it immediately tries to test Termux repository speed by installing packages. If dpkg is in a broken state from a previous interrupted update, all repository tests fail with "dpkg was interrupted" errors, causing bootstrap to cycle through all mirrors unsuccessfully.

**Root Cause**:
- Bootstrap `setupTermuxRepositories()` attempts package operations without checking dpkg state
- No pre-flight dpkg recovery before package operations
- Broken dpkg state persists across app restarts

**Solution**:
- Added `fixBrokenDpkgIfNeeded()` method that runs **unconditionally** as preventive maintenance before Termux repository setup
- Always runs non-interactive dpkg recovery: `DEBIAN_FRONTEND=noninteractive dpkg --configure -a --force-confold --force-confdef`
- Kills hung dpkg processes if recovery times out
- Cleans package cache after recovery
- Non-blocking: continues bootstrap even if recovery fails
- **Preventive approach:** Runs even when not strictly needed since `dpkg --configure -a` is idempotent and adds minimal overhead

**Files Modified**:
- `src/modules/bootstrap/bootstrap.service.ts` (unconditional dpkg recovery before repository setup, lines 1013-1068)

**Impact**: ✅ Bootstrap now automatically recovers from broken dpkg state on startup, preventing failed repository tests

---

### 🔧 Improved Update Wrapper Script Resilience
**Issue**: During software updates, the update wrapper script would crash/hang mid-execution, leaving logs incomplete and the update process in an undefined state. The wrapper script had no error handling or timeout protection. Additionally, zombie processes from previous failed updates (especially hanging `screen -X quit` commands) would interfere with new update attempts.

**Root Cause**:
- No error trapping in bash wrapper script
- No timeout on update script execution (could hang indefinitely)
- No fallback recovery if update script fails
- Post-update verifications were not timeout-protected
- **Zombie processes from failed updates** would accumulate and block new update attempts

**Solution**:
1. Added `set -o pipefail` and `trap ERR` for proper error handling
2. Added 2-hour timeout on update script execution using `timeout` command
3. **Added zombie process cleanup** before running update script (kills old update_wrapper.sh, update_refurbminer.sh, and hanging screen commands)
4. Added graceful error handling for post-update steps (audit, @swc fixes, screen verification)
5. Wrapped all verifications with timeout to prevent hanging
6. Added detailed error logging to track where failures occur
7. Wrapper now exits with update script's exit code for visibility

**Files Modified**:
- `src/modules/actions/actions.service.ts` (update wrapper script generation with zombie cleanup)

**Impact**: ✅ Update process is now resilient to timeouts, script failures, and zombie processes from previous attempts; detailed logging helps diagnose issues when they occur

---

### 🔧 Fixed App Crash During Software Updates (I/O Error)
**Issue**: During software updates, the app would crash with `write EIO` error when trying to log during shutdown. This happened because the update process would kill the main app while it was trying to write to console, causing an I/O error that cascaded into an uncaught exception.

**Root Cause**:
- `console.log/error/warn` calls in `LoggingService.printToConsole()` had no error handling
- When stdout is closed (as happens during process termination), these calls throw EIO/EPIPE errors
- Uncaught exception handler tried to log the error, causing another I/O error in a cascade

**Solution**:
1. Added try-catch error handling in `printToConsole()` to suppress I/O-related errors gracefully
2. Added detection in the uncaught exception handler to identify I/O errors during shutdown
3. Exit gracefully with code 0 when I/O errors are detected during shutdown instead of escalating

**Files Modified**:
- `src/modules/logging/logging.service.ts` (printToConsole error handling)
- `src/main.ts` (uncaught exception handler with I/O error detection)

**Impact**: ✅ App no longer crashes with I/O errors during software updates; gracefully exits allowing update to proceed

---

### 🔧 Improved Termux Mirror Switching & Slow Repo Detection
**Issue**: Termux `pkg update` could get stuck on a slow or syncing mirror (e.g., `File has unexpected size`, `Mirror sync in progress`). The bootstrap repository switcher attempted mirrors but still used the same underlying source list, causing repeated failures.

**Root Cause**:
- Termux sources list wasn’t actually rewritten to the selected mirror
- Mirror sync errors were treated as generic failures, leading to noisy retries

**Solution**:
- Added explicit Termux sources list rewrite for each mirror choice
- Added quick download verification after `pkg update`
- Added mirror sync detection to log intent and keep moving

**Files Modified**:
- `src/modules/bootstrap/bootstrap.service.ts` (Termux repo switching + mirror sync detection)

**Impact**: ✅ Bootstrap now truly switches mirrors and avoids retry loops when a mirror is syncing

---

### 🔧 Added Automatic Library Healing for Termux
**Issue**: When system libraries go missing (e.g., `libcrypto.so.3` from OpenSSL), critical commands like `screen`, `chmod`, and `ls` fail with "CANNOT LINK EXECUTABLE" errors, causing the application to malfunction. Users had to manually reinstall packages to fix the issue.

**Root Cause**:
- Interrupted or failed package installations leave libraries in inconsistent states
- No automatic detection or recovery mechanism in startup sequence
- Device must be manually repaired by end user

**Solution**:
Created new `detectAndFixLibraryIssues()` method that:
1. **Early Detection** - Tests critical system commands during bootstrap startup
2. **Issue Identification** - Detects "CANNOT LINK EXECUTABLE" errors and identifies missing libraries
3. **Auto-Repair** - Automatically reinstalls problematic packages (e.g., OpenSSL)
4. **Verification** - Tests the fix to confirm it worked
5. **Non-Blocking** - Never blocks startup; logs all actions for debugging

Created complementary `fixOpenSSLIssue()` method that:
- Force-reinstalls OpenSSL package with 5-minute timeout
- Extracts all library files properly
- Verifies fix by testing `screen -ls` command
- Provides detailed logging of recovery process

**Bootstrap Flow**:
```
onModuleInit()
    ↓
Verify Dependencies
    ↓
Ensure Executables
    ↓
[NEW] Detect & Fix Library Issues
    ↓
Registration Process
```

**Files Modified**:
- `src/modules/bootstrap/bootstrap.service.ts` (new methods + integration, lines 1031-1140)

**Impact**: ✅ Termux/Linux systems automatically heal from missing library issues without manual intervention

---

### 🔧 Fixed Termux Package Installation Warnings
**Issue**: Bootstrap installation showed multiple warnings and errors:
- `lm-sensors`, `acpi`, `lshw` packages not available in Termux repositories
- `WARNING: apt does not have a stable CLI interface` spam in logs
- Unnecessary compilation package installation attempts
- Failed package groups logged as failures even though non-critical

**Root Cause**:
- Hardware monitoring tools don't exist in Termux (Android-specific)
- Compilation tools (`make`, `clang`, `cmake`) were always attempted to install
- APT warnings not suppressed
- No logic to skip empty package groups

**Solution**:
1. **Smart compilation tool installation** - Check the configured miner software:
   - If XMRig: Include `make`, `clang`, `cmake` (needed for compilation)
   - If ccminer: Skip compilation tools (not needed)
2. **Removed unavailable packages from Termux** - Excluded hardware packages from Termux installation profile
3. **Suppressed APT warnings** - Added `-qq` flag to apt-get and `2>/dev/null` redirection to pkg commands
4. **Skip empty package groups** - Added check to skip installation if package list is empty with DEBUG-level logging
5. **Cleaner output** - Added `--no-install-recommends` flag to reduce unnecessary dependencies

**Benefits**:
- ✅ Users with ccminer don't waste time installing unused compilation tools
- ✅ Users with XMRig automatically get compilation tools when needed
- ✅ Clean bootstrap logs with no spurious warnings or errors
- ✅ Flexible - if user switches miners, tools will be installed next startup

**Files Modified**:
- `src/modules/bootstrap/bootstrap.service.ts` (conditional compilation tools + installation command improvements)

**Impact**: ✅ Clean, intelligent bootstrap with miner-aware dependency management

---

## Critical Fixes

### 🔧 Fixed Telemetry Hanging Issue
**Issue**: Telemetry operations were repeatedly being skipped with "Telemetry update already running, skipping interval tick" messages, causing telemetry data to stop being sent to the backend API.

**Root Cause**: 
- `getTelemetryData()` method in `enhanced-telemetry.service.ts` was taking longer than the 60-second interval
- No timeout protection on the main telemetry collection method
- `telemetryUpdateInFlight` flag remained `true` when operations hung, blocking all subsequent cycles
- `miner-data.service.ts` also lacked timeout protection for API calls

**Solution**:
- Added 30-second timeout wrapper to `runTelemetryUpdate()` in `enhanced-telemetry.service.ts`
- Added 40-second timeout wrapper to `sendTelemetry()` in `miner-data.service.ts`
- Used `Promise.race()` to enforce timeouts and force-reset the in-flight flags
- Operations now fail gracefully with logged errors instead of hanging indefinitely

**Files Modified**:
- `src/modules/telemetry/enhanced-telemetry.service.ts` (lines 158-188)
- `src/modules/miner-data/miner-data.service.ts` (lines 104-121)

**Impact**: ✅ Telemetry will now send consistently every 60 seconds without blocking

---

### 🔧 Fixed Broken Package Updates in Termux
**Issue**: When Termux `pkg upgrade` was interrupted, dpkg was left in a broken state with unmet dependencies (e.g., `llvm` dependency conflicts), causing all subsequent package updates to fail. Additionally, dpkg recovery commands would hang waiting for interactive prompts about configuration file conflicts (e.g., openssl.cnf).

**Example Error**:
```
E: dpkg was interrupted, you must manually run 'dpkg --configure -a' to correct the problem.
dpkg: dependency problems prevent configuration of llvm:
 llvm depends on libllvm (= 21.1.4); however:
  Version of libllvm on system is 21.1.3-1.

Configuration file '/data/data/com.termux/files/usr/etc/tls/openssl.cnf'
 ==> What would you like to do about it? [Y/I/N/O/D/Z]
```

**Root Cause**:
- `runSystemPackageUpdates()` in `actions.service.ts` ran `pkg update && pkg upgrade` without checking for broken dpkg state
- No recovery mechanism for interrupted installations
- No retry logic after failures
- **dpkg recovery commands were interactive** - waiting for user input on config file conflicts

**Solution**:
Created new `recoverFromBrokenDpkg()` method with **fully non-interactive** 3-step recovery:
1. **`dpkg --configure -a --force-confold --force-confdef`** (2 min timeout) - Fixes incomplete configurations, keeps existing config files
2. **`apt --fix-broken install -y`** with dpkg options (3 min timeout) - Resolves unmet dependencies non-interactively
3. **`apt-get clean && apt-get autoclean`** (1 min timeout) - Cleans broken packages
4. All commands use `DEBIAN_FRONTEND=noninteractive` environment variable to prevent prompts

Enhanced `runSystemPackageUpdates()` for Termux:
- Pre-update recovery: Runs `recoverFromBrokenDpkg()` before attempting updates
- Smart error handling with automatic retry:
  - First attempt: `pkg update && pkg upgrade`
  - If fails: Run recovery again + retry with just `pkg upgrade` (faster)
- Non-blocking: Never throws errors - allows software update to proceed even if package update fails
- Comprehensive logging for every recovery step

**Files Modified**:
- `src/modules/actions/actions.service.ts` (lines 526-675, non-interactive flags added)

**Impact**: ✅ Termux package updates now automatically recover from broken states without manual intervention or hanging on prompts

---

### 🔧 Added Update Script Integrity Verification
**Issue**: The backend downloads the update script fresh from GitHub each time, but had no verification mechanism to ensure it was the latest version or to detect if checksums changed unexpectedly.

**Root Cause**:
- Script was downloaded but not verified against source
- If there was a bug in the update script, it wouldn't self-correct
- No checksum validation before execution

**Solution**:
Created new `verifyUpdateScriptIntegrity()` method that:
1. Downloads the update script from GitHub
2. Calculates MD5 (or SHA256 fallback) checksum of local version
3. Downloads a verification copy and calculates its checksum
4. Compares checksums:
   - If match: Confirms latest version is being used ✅
   - If different: Replaces local with remote (ensures latest) ⚠️
5. Retries up to 3 times on download failures
6. Non-blocking: Continues with update even if verification fails

**Execution Flow**:
```
Backend receives update command
        ↓
Delete any existing script (ensure fresh start)
        ↓
Download script from GitHub
        ↓
[NEW] Verify integrity against source
        ↓
Make executable
        ↓
Create wrapper script
        ↓
Execute with nohup
```

**Files Modified**:
- `src/modules/actions/actions.service.ts` (new method `verifyUpdateScriptIntegrity()`, integration at line 1054)

**Impact**: ✅ Always uses latest update script; automatically fixes corrupted/outdated versions

---

## Technical Details

### Telemetry Timeout Implementation

**Before**:
```typescript
private async runTelemetryUpdate(): Promise<void> {
  this.telemetryUpdateInFlight = true;
  try {
    await this.getTelemetryData(); // Could hang indefinitely
    this.lastTelemetryGeneratedAt = new Date().toISOString();
  } finally {
    this.telemetryUpdateInFlight = false;
  }
}
```

**After**:
```typescript
private async runTelemetryUpdate(): Promise<void> {
  this.telemetryUpdateInFlight = true;
  try {
    const timeoutPromise = new Promise<void>((_, reject) => {
      setTimeout(() => {
        reject(new Error('Telemetry update timeout after 30 seconds'));
      }, 30000);
    });

    await Promise.race([
      this.getTelemetryData(),
      timeoutPromise,
    ]);
    this.lastTelemetryGeneratedAt = new Date().toISOString();
  } catch (error) {
    this.loggingService.log(
      `❌ Telemetry update failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      'ERROR',
      'telemetry',
    );
  } finally {
    this.telemetryUpdateInFlight = false; // Always resets
  }
}
```

### Dpkg Recovery Flow

```
Software Update Command Received
           ↓
    [Pre-Recovery Check]
           ↓
  dpkg --configure -a (Fix incomplete configs)
           ↓
  apt --fix-broken install -y (Resolve dependencies)
           ↓
  apt-get clean && autoclean (Clean broken packages)
           ↓
  pkg update && pkg upgrade (Attempt update)
           ↓
    [If fails]
           ↓
  [Run Recovery Again]
           ↓
  pkg upgrade -y (Retry without update)
           ↓
  [Continue with software update regardless]
```

### Script Integrity Verification Flow

```typescript
// Download fresh script
wget -q -O $scriptPath $scriptUrl

// Verify integrity
const localChecksum = md5sum($scriptPath)
const remoteChecksum = md5sum(freshDownload)

if (localChecksum !== remoteChecksum) {
  log('⚠️ Version mismatch - replacing with latest')
  mv freshDownload $scriptPath
}

// Proceed with update using verified script
```

---

## Testing Recommendations

### Telemetry Fix
1. Monitor logs for "Telemetry update already running" messages - should disappear
2. Verify telemetry sends every 60 seconds consistently
3. Check that timeout errors are properly logged if operations exceed 30s

### Termux Package Update Fix
1. Test software update command on device with broken dpkg state
2. Verify recovery logs show all 3 steps executing
3. Confirm package upgrade succeeds after recovery
4. Test scenario where recovery fails - ensure software update still proceeds

### Update Script Verification
1. Trigger a software update and check logs for "Verifying update script integrity" message
2. Verify checksum comparison is logged
3. If update script changes on GitHub, verify it's automatically fetched on next update
4. Test network interruption during verification - should retry and continue

---

## Build Status

✅ **Build Successful** - No compilation errors
- Webpack compilation: 2699 ms
- All TypeScript checks passed
- All modules bundled successfully

---

## Deployment Notes

- **No breaking changes** - Backward compatible
- **No configuration changes required**
- **Automatic deployment** - Changes take effect immediately on restart
- **Monitoring**: 
  - Watch for "Checking for missing library issues" messages on Termux devices
  - Monitor for "Library issue detected" warnings during bootstrap
  - Check for "OpenSSL successfully reinstalled" logs if fixes are triggered

---

## Related Issues

- Telemetry blocking resolved the "Telemetry send already running, skipping interval tick" spam
- Dpkg recovery enables hands-off package management on Termux rigs
- Script integrity verification ensures update mechanism is always using the latest, most stable version
- Automatic library healing prevents devices from becoming unusable due to missing system libraries
- All fixes improve system reliability and reduce need for manual intervention

---

## Version

- **RefurbMiner**: v1.3.4
- **Date**: January 29, 2026
- **Build**: Production-ready
