import { Injectable } from '@nestjs/common';
import { exec } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import { LoggingService } from '../../logging/logging.service';
import { OsDetectionService } from '../../device-monitoring/os-detection/os-detection.service';
import { withTimeout } from '../../../shared/utils/async-timeout.util';
import { errMessage } from '../../../shared/utils/error-message.util';

const execAsync = promisify(exec);

/**
 * System update / package management actions (G1b extraction from
 * ActionsService): script integrity verification, dpkg recovery,
 * distribution-specific package updates and update notifications.
 */
@Injectable()
export class SystemUpdateService {
  constructor(
    private readonly loggingService: LoggingService,
    private readonly osDetectionService: OsDetectionService,
  ) {}

  /**
   * Verify the downloaded update script against a pinned SHA-256 hash.
   *
   * The previous "integrity check" compared the local file against a fresh
   * download from the same URL, which only detects local tampering — a
   * malicious/changed remote script would simply match and get installed.
   * This checks the file against a pinned hash instead.
   *
   * The pinned hash is optional (env UPDATE_SCRIPT_SHA256). When unset, this
   * is a no-op (legacy behavior). When set, a mismatch means the script is
   * NOT trusted and must not be executed.
   */
  private async verifyScriptAgainstPinnedHash(
    scriptPath: string,
  ): Promise<boolean> {
    const pinnedHash = (process.env.UPDATE_SCRIPT_SHA256 || '')
      .trim()
      .toLowerCase();
    if (!pinnedHash) {
      return true; // No pin configured — nothing to verify against.
    }

    let actualHash = '';
    try {
      const { stdout } = await execAsync(`sha256sum "${scriptPath}"`);
      actualHash = stdout.split(' ')[0].trim().toLowerCase();
    } catch {
      this.loggingService.log(
        '⚠️ Could not compute update script hash; cannot verify against pinned hash',
        'WARN',
        'actions',
      );
      return false; // Can't verify → don't run.
    }

    if (actualHash !== pinnedHash) {
      this.loggingService.log(
        `❌ Update script hash mismatch! Expected ${pinnedHash}, got ${actualHash}. Refusing to run the update script.`,
        'ERROR',
        'actions',
      );
      return false;
    }

    this.loggingService.log(
      '✅ Update script hash matches pinned value',
      'INFO',
      'actions',
    );
    return true;
  }

  /**
   * Verify update script integrity by comparing with GitHub source
   */
  private async verifyUpdateScriptIntegrity(
    localScriptPath: string,
    scriptUrl: string,
    maxRetries: number = 3,
  ): Promise<boolean> {
    try {
      this.loggingService.log(
        '🔐 Verifying update script integrity...',
        'DEBUG',
        'actions',
      );

      // Try to calculate MD5 checksum of local file
      let localChecksum = '';
      try {
        const { stdout } = await execAsync(`md5sum "${localScriptPath}"`);
        localChecksum = stdout.split(' ')[0].trim();
      } catch {
        // If md5sum fails, try sha256sum
        try {
          const { stdout } = await execAsync(`sha256sum "${localScriptPath}"`);
          localChecksum = stdout.split(' ')[0].trim();
        } catch {
          this.loggingService.log(
            '⚠️ Could not calculate local script checksum, skipping integrity check',
            'WARN',
            'actions',
          );
          return true; // Continue anyway
        }
      }

      // Download script again to a temp file for verification
      const tempScriptPath = `${localScriptPath}.verify`;
      let downloadSuccess = false;

      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          await withTimeout(
            execAsync(`wget -q -O ${tempScriptPath} "${scriptUrl}"`),
            30000,
            'Verification download timeout after 30 seconds',
          );
          downloadSuccess = true;
          break;
        } catch {
          if (attempt < maxRetries) {
            this.loggingService.log(
              `⚠️ Verification download attempt ${attempt}/${maxRetries} failed, retrying...`,
              'WARN',
              'actions',
            );
            await new Promise((resolve) => setTimeout(resolve, 2000));
          }
        }
      }

      if (!downloadSuccess) {
        this.loggingService.log(
          '⚠️ Could not download script for verification, continuing with local version',
          'WARN',
          'actions',
        );
        return true; // Continue with local version
      }

      // Calculate checksum of downloaded file
      let remoteChecksum = '';
      try {
        const { stdout } = await execAsync(`md5sum "${tempScriptPath}"`);
        remoteChecksum = stdout.split(' ')[0].trim();
      } catch {
        try {
          const { stdout } = await execAsync(`sha256sum "${tempScriptPath}"`);
          remoteChecksum = stdout.split(' ')[0].trim();
        } catch {
          this.loggingService.log(
            '⚠️ Could not calculate remote script checksum, replacing with downloaded version',
            'WARN',
            'actions',
          );
          // Replace with downloaded version if we can't verify
          await execAsync(`mv "${tempScriptPath}" "${localScriptPath}"`);
          return true;
        }
      }

      // Compare checksums
      if (localChecksum === remoteChecksum) {
        this.loggingService.log(
          '✅ Update script integrity verified - checksums match',
          'DEBUG',
          'actions',
        );
        await execAsync(`rm -f "${tempScriptPath}"`);
        return true;
      } else {
        this.loggingService.log(
          '⚠️ Update script integrity mismatch - local and remote versions differ. Replacing with latest version.',
          'WARN',
          'actions',
        );
        // Replace local with remote (latest version)
        await execAsync(`mv "${tempScriptPath}" "${localScriptPath}"`);
        return true;
      }
    } catch (error) {
      this.loggingService.log(
        `⚠️ Script integrity verification failed: ${error instanceof Error ? error.message : String(error)}`,
        'WARN',
        'actions',
      );
      // Don't fail the update, continue with what we have
      return true;
    }
  }

  /**
   * Recover from broken dpkg state in Termux/Debian systems
   */
  private async recoverFromBrokenDpkg(): Promise<void> {
    try {
      this.loggingService.log(
        '🔧 Attempting to recover from broken dpkg state...',
        'INFO',
        'actions',
      );

      // Set non-interactive environment to avoid prompts
      const nonInteractiveEnv = {
        ...process.env,
        DEBIAN_FRONTEND: 'noninteractive',
        NEEDRESTART_MODE: 'a', // Restart services automatically
      };

      // Step 1: Try dpkg --configure -a with non-interactive flags
      try {
        this.loggingService.log(
          '📋 Running: dpkg --configure -a (non-interactive)',
          'DEBUG',
          'actions',
        );
        // Use --force-confold to keep existing config files by default
        // This prevents interactive prompts about config file conflicts
        await execAsync(
          'DEBIAN_FRONTEND=noninteractive dpkg --configure -a --force-confold --force-confdef',
          { timeout: 120000, env: nonInteractiveEnv },
        );
        this.loggingService.log(
          '✅ dpkg configuration recovered',
          'DEBUG',
          'actions',
        );
      } catch (configError) {
        this.loggingService.log(
          `⚠️ dpkg --configure -a failed: ${configError instanceof Error ? configError.message : String(configError)}`,
          'WARN',
          'actions',
        );
      }

      // Step 2: Try apt --fix-broken install with non-interactive flags
      try {
        this.loggingService.log(
          '🔗 Running: apt --fix-broken install (non-interactive)',
          'DEBUG',
          'actions',
        );
        await execAsync(
          'DEBIAN_FRONTEND=noninteractive apt --fix-broken install -y -o Dpkg::Options::="--force-confold" -o Dpkg::Options::="--force-confdef"',
          { timeout: 180000, env: nonInteractiveEnv },
        );
        this.loggingService.log(
          '✅ Broken dependencies resolved',
          'DEBUG',
          'actions',
        );
      } catch (fixError) {
        this.loggingService.log(
          `⚠️ apt --fix-broken install failed: ${fixError instanceof Error ? fixError.message : String(fixError)}`,
          'WARN',
          'actions',
        );
      }

      // Step 3: Try apt-get clean and autoclean to free up space
      try {
        this.loggingService.log(
          '🧹 Running: apt-get clean && apt-get autoclean',
          'DEBUG',
          'actions',
        );
        await execAsync('apt-get clean && apt-get autoclean', {
          timeout: 60000,
        });
        this.loggingService.log(
          '✅ Cleaned up broken packages',
          'DEBUG',
          'actions',
        );
      } catch (cleanError) {
        this.loggingService.log(
          `⚠️ apt-get clean failed: ${cleanError instanceof Error ? cleanError.message : String(cleanError)}`,
          'WARN',
          'actions',
        );
      }

      this.loggingService.log(
        '✅ Completed dpkg recovery attempt',
        'INFO',
        'actions',
      );
    } catch (error) {
      this.loggingService.log(
        `❌ dpkg recovery failed: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'actions',
      );
      // Don't throw - continue with update attempt anyway
    }
  }

  /**
   * Run system package updates as pre-steps before software update
   */
  private async runSystemPackageUpdates(): Promise<void> {
    try {
      const osType = this.detectOSType();
      this.loggingService.log(
        `🔍 Detected OS type: ${osType}`,
        'INFO',
        'actions',
      );

      if (osType === 'termux') {
        // Termux environment - use pkg
        this.loggingService.log(
          '📱 Running Termux package updates (pkg update && pkg upgrade)...',
          'INFO',
          'actions',
        );

        // Attempt to recover from broken dpkg state before updating
        await this.recoverFromBrokenDpkg();

        // Now attempt the update with proper error handling and retry
        try {
          await execAsync('pkg update -y && pkg upgrade -y', {
            timeout: 300000,
          }); // 5 minute timeout

          this.loggingService.log(
            '✅ Termux packages updated successfully',
            'INFO',
            'actions',
          );
        } catch (updateError) {
          // If update fails, try recovery again and attempt one more time
          this.loggingService.log(
            `⚠️ First update attempt failed: ${updateError instanceof Error ? updateError.message : String(updateError)}`,
            'WARN',
            'actions',
          );

          this.loggingService.log(
            '🔄 Attempting recovery and retry...',
            'INFO',
            'actions',
          );

          await this.recoverFromBrokenDpkg();

          try {
            // Retry with just pkg upgrade (skip update to save time)
            await execAsync('pkg upgrade -y', { timeout: 300000 }); // 5 minute timeout
            this.loggingService.log(
              '✅ Termux packages upgraded successfully on retry',
              'INFO',
              'actions',
            );
          } catch (retryError) {
            this.loggingService.log(
              `⚠️ Termux package upgrade failed even after recovery: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
              'WARN',
              'actions',
            );
            // Continue anyway - don't block the software update
          }
        }
      } else if (osType && osType !== 'unknown') {
        // Linux distributions - detect package manager
        this.loggingService.log(
          `🐧 Running Linux package updates for ${osType}...`,
          'INFO',
          'actions',
        );

        // Try different package managers based on availability
        let updateCommand = '';
        let upgradeCommand = '';

        try {
          // Check for apt (Debian/Ubuntu) with timeout protection
          await withTimeout(
            execAsync('which apt-get'),
            5000,
            'Package manager check timeout after 5 seconds',
          );
          updateCommand = 'sudo apt-get update -y';
          upgradeCommand = 'sudo apt-get upgrade -y';
          this.loggingService.log(
            '📦 Using APT package manager',
            'INFO',
            'actions',
          );
        } catch {
          try {
            // Check for yum (RHEL/CentOS)
            await execAsync('which yum');
            updateCommand = 'sudo yum check-update';
            upgradeCommand = 'sudo yum update -y';
            this.loggingService.log(
              '📦 Using YUM package manager',
              'INFO',
              'actions',
            );
          } catch {
            try {
              // Check for dnf (Fedora)
              await execAsync('which dnf');
              updateCommand = 'sudo dnf check-update';
              upgradeCommand = 'sudo dnf upgrade -y';
              this.loggingService.log(
                '📦 Using DNF package manager',
                'INFO',
                'actions',
              );
            } catch {
              try {
                // Check for pacman (Arch Linux)
                await execAsync('which pacman');
                updateCommand = 'sudo pacman -Sy';
                upgradeCommand = 'sudo pacman -Su --noconfirm';
                this.loggingService.log(
                  '📦 Using Pacman package manager',
                  'INFO',
                  'actions',
                );
              } catch {
                try {
                  // Check for zypper (openSUSE)
                  await execAsync('which zypper');
                  updateCommand = 'sudo zypper refresh';
                  upgradeCommand = 'sudo zypper update -y';
                  this.loggingService.log(
                    '📦 Using Zypper package manager',
                    'INFO',
                    'actions',
                  );
                } catch {
                  this.loggingService.log(
                    '⚠️ No supported package manager found, skipping system updates',
                    'WARN',
                    'actions',
                  );
                  return;
                }
              }
            }
          }
        }

        if (updateCommand && upgradeCommand) {
          // Run update command
          this.loggingService.log(
            `🔄 Running: ${updateCommand}`,
            'INFO',
            'actions',
          );
          try {
            await execAsync(updateCommand, { timeout: 300000 }); // 5 minute timeout
            this.loggingService.log(
              '✅ Package index updated successfully',
              'INFO',
              'actions',
            );
          } catch (updateError) {
            this.loggingService.log(
              `⚠️ Package update command failed (continuing anyway): ${updateError instanceof Error ? updateError.message : String(updateError)}`,
              'WARN',
              'actions',
            );
          }

          // Run upgrade command
          this.loggingService.log(
            `⬆️ Running: ${upgradeCommand}`,
            'INFO',
            'actions',
          );
          try {
            await execAsync(upgradeCommand, { timeout: 600000 }); // 10 minute timeout
            this.loggingService.log(
              '✅ System packages upgraded successfully',
              'INFO',
              'actions',
            );
          } catch (upgradeError) {
            this.loggingService.log(
              `⚠️ Package upgrade command failed: ${upgradeError instanceof Error ? upgradeError.message : String(upgradeError)}`,
              'WARN',
              'actions',
            );
            // Don't throw here - continue with software update even if system update fails
          }
        }
      } else {
        this.loggingService.log(
          '⚠️ Unknown OS type, skipping system package updates',
          'WARN',
          'actions',
        );
      }
    } catch (error) {
      this.loggingService.log(
        `❌ System package update failed: ${error instanceof Error ? error.message : String(error)}`,
        'ERROR',
        'actions',
      );
      // Don't throw - continue with software update even if system update fails
      this.loggingService.log(
        '🔄 Continuing with RefurbMiner update despite system update failure...',
        'INFO',
        'actions',
      );
    }
  }

  async updateSoftware(): Promise<void> {
    this.loggingService.log(
      '⬆️ Executing update_software action',
      'INFO',
      'actions',
    );

    try {
      // STEP 1: Run system package updates as pre-steps
      this.loggingService.log(
        '🔄 Running system package updates before software update...',
        'INFO',
        'actions',
      );
      await this.runSystemPackageUpdates();

      // STEP 2: Proceed with RefurbMiner software update
      this.loggingService.log(
        '📦 System packages updated, proceeding with RefurbMiner update...',
        'INFO',
        'actions',
      );

      const osType = this.detectOSType();

      // Preflight check: the update script deletes node_modules before it
      // downloads anything, and its download uses git over HTTPS (which
      // links libcurl). If libcurl is broken (e.g. by a partial pkg
      // upgrade, issue #1), abort before touching the installation.
      if (osType === 'termux' || osType === 'linux') {
        try {
          await execAsync('curl --version', { timeout: 10000 });
          await execAsync('git --version', { timeout: 10000 });
        } catch (preflightError) {
          this.loggingService.log(
            `❌ Update aborted: curl/git cannot run (${errMessage(preflightError)}). This usually means a partial package upgrade broke libcurl. Repair it first with 'pkg upgrade -y' (Termux).`,
            'ERROR',
            'actions',
          );
          return;
        }
      }

      // Get the home directory properly
      const homeDir =
        process.env.HOME ||
        process.env.USERPROFILE ||
        '/data/data/com.termux/files/home';

      // Always download the latest update script from GitHub
      const updateScriptPath = `${homeDir}/update_refurbminer.sh`;
      const scriptUrl =
        'https://raw.githubusercontent.com/dismaster/refurbminer_tools/refs/heads/main/update_refurbminer.sh';

      this.loggingService.log(
        '⬇️ Downloading latest update script from GitHub...',
        'INFO',
        'actions',
      );

      // Remove existing script if it exists to ensure we get the latest version
      try {
        try {
          await fs.promises.access(updateScriptPath);
          await fs.promises.unlink(updateScriptPath);
          this.loggingService.log(
            '🗑️ Removed existing update script to ensure latest version',
            'DEBUG',
            'actions',
          );
        } catch {
          // No existing script
        }
      } catch (removeError) {
        this.loggingService.log(
          `⚠️ Could not remove existing script: ${removeError.message}`,
          'WARN',
          'actions',
        );
      }

      // Download the latest script from the repository
      try {
        await withTimeout(
          execAsync(`wget -q -O ${updateScriptPath} "${scriptUrl}"`),
          30000,
          'Script download timeout after 30 seconds',
        );
        this.loggingService.log(
          '✅ Downloaded latest update script successfully',
          'INFO',
          'actions',
        );
      } catch (downloadError) {
        this.loggingService.log(
          `❌ Failed to download update script: ${errMessage(downloadError)}`,
          'ERROR',
          'actions',
        );

        // Try curl as fallback
        try {
          this.loggingService.log(
            '🔄 Trying curl as fallback download method...',
            'DEBUG',
            'actions',
          );
          await withTimeout(
            execAsync(`curl -s -o ${updateScriptPath} "${scriptUrl}"`),
            30000,
            'Curl download timeout after 30 seconds',
          );
          this.loggingService.log(
            '✅ Downloaded update script using curl',
            'INFO',
            'actions',
          );
        } catch (curlError) {
          this.loggingService.log(
            `❌ Failed to download with curl: ${curlError.message}`,
            'ERROR',
            'actions',
          );
          throw new Error('Could not download update script with wget or curl');
        }
      }

      // Make the script executable
      try {
        await execAsync(`chmod +x ${updateScriptPath}`);
      } catch (chmodError) {
        this.loggingService.log(
          `⚠️ Could not make update script executable: ${chmodError.message}`,
          'WARN',
          'actions',
        );
        // Continue anyway, as the script might already be executable
      }

      // Verify script integrity against GitHub source
      this.loggingService.log(
        '🔐 Verifying update script integrity against source...',
        'INFO',
        'actions',
      );
      await this.verifyUpdateScriptIntegrity(updateScriptPath, scriptUrl);

      // Pinned-hash gate: if UPDATE_SCRIPT_SHA256 is set and the script doesn't
      // match, refuse to run it (fail-safe). No-op when the pin is unset.
      const scriptTrusted =
        await this.verifyScriptAgainstPinnedHash(updateScriptPath);
      if (!scriptTrusted) {
        this.loggingService.log(
          '🛑 Update aborted: update script failed integrity verification',
          'ERROR',
          'actions',
        );
        return;
      }

      // Execute the update script - use bash explicitly to ensure proper execution
      this.loggingService.log(
        `🚀 Running update script: ${updateScriptPath}`,
        'INFO',
        'actions',
      );
      // Detect OS environment and use appropriate execution method
      // (osType already detected above for the preflight check)

      if (osType === 'termux') {
        // On Termux, use a different approach that's more reliable
        this.loggingService.log(
          '📱 Detected Termux environment, using robust wrapper script execution',
          'INFO',
          'actions',
        );

        // Create a comprehensive wrapper script that handles the entire update process
        const wrapperPath = `${homeDir}/update_wrapper.sh`;
        const logPath = `${homeDir}/update_log.txt`;

        const wrapperContent = `#!/data/data/com.termux/files/usr/bin/bash
# RefurbMiner Termux Update Wrapper Script
# Generated at $(date)

# Set strict error handling
set -o pipefail

# Wait a bit for the current process to exit
sleep 5

# Create log file with timestamp
echo "=== RefurbMiner Update Started at $(date) ===" > ${logPath}

# Function to log with timestamp
log_message() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" | tee -a ${logPath}
}

# Function to handle errors gracefully
handle_error() {
    local error_msg="$1"
    log_message "❌ ERROR: $error_msg"
    log_message "Update process encountered an error, but will attempt recovery..."
}

# Trap errors to prevent script from silently failing
trap 'handle_error "Unexpected error at line $LINENO"' ERR

log_message "Starting RefurbMiner update process in Termux..."

# Set environment variables for better Termux compatibility
export npm_config_target_platform=android
export npm_config_target_arch=arm64
export npm_config_cache=/data/data/com.termux/files/home/.npm
export npm_config_prefer_offline=true

# Pre-cleanup: Kill any zombie update processes from previous failed updates
log_message "Checking for zombie update processes..."
pkill -f "update_refurbminer.sh" 2>/dev/null || true
pkill -f "update_wrapper.sh" 2>/dev/null || true
pkill -f "screen.*-X.*quit" 2>/dev/null || true
sleep 1
log_message "Zombie process cleanup completed"

# Pre-install known problematic packages with Termux-specific handling
log_message "Preparing Termux environment for update..."

# Clear npm cache to avoid potential conflicts
log_message "Clearing npm cache..."
npm cache clean --force >> ${logPath} 2>&1 || true

# Execute the update script with full bash environment and save output
log_message "Executing update script: ${updateScriptPath}"
log_message "------- UPDATE SCRIPT OUTPUT START -------"

# Kill any screen commands that might be hung from previous attempts
pkill -f "screen.*quit" 2>/dev/null || true
sleep 1

# Use timeout to prevent the update script from hanging indefinitely (2 hour limit)
if command -v timeout &>/dev/null; then
    timeout 7200 bash "${updateScriptPath}" >> ${logPath} 2>&1
    UPDATE_EXIT_CODE=$?
    if [ $UPDATE_EXIT_CODE -eq 124 ]; then
        handle_error "Update script timed out after 2 hours"
        UPDATE_EXIT_CODE=1
    fi
else
    bash "${updateScriptPath}" >> ${logPath} 2>&1
    UPDATE_EXIT_CODE=$?
fi

log_message "------- UPDATE SCRIPT OUTPUT END -------"
log_message "Update script completed with exit code: $UPDATE_EXIT_CODE"
# The update script handles everything (stopping/starting services, dependencies, notifications)
# We just need to verify the result and send a final status notification
if [ $UPDATE_EXIT_CODE -eq 0 ]; then
    log_message "✅ Update completed successfully!"
    
    # Additional Termux-specific post-update steps (with error handling)
    log_message "Running post-update Termux optimizations..."
    
    # Navigate to the refurbminer directory for post-update steps
    cd /data/data/com.termux/files/home/refurbminer 2>/dev/null || cd ~/refurbminer 2>/dev/null || true
    
    # Apply @swc/core fixes if needed (don't fail if this errors)
    if [ -d "node_modules/@swc/core" ] && [ ! -f "node_modules/@swc/core/.termux-fixed" ]; then
        log_message "Applying Termux compatibility fixes for @swc/core..."
        npm install @swc/wasm --save-optional >> ${logPath} 2>&1 || log_message "⚠️ @swc/wasm install failed, continuing anyway"
        touch "node_modules/@swc/core/.termux-fixed" 2>/dev/null || true
        log_message "Applied @swc/core compatibility fixes"
    fi
    
    # Run a quick dependency audit (don't fail if this errors)
    log_message "Running npm audit fix (non-breaking changes only)..."
    npm audit fix --only=prod >> ${logPath} 2>&1 || log_message "⚠️ npm audit fix failed, continuing anyway"
    
    # Verify that RefurbMiner is running in screen session (with timeout)
    log_message "Verifying RefurbMiner is running..."
    sleep 3
    
    if timeout 5 screen -list 2>/dev/null | grep -q "refurbminer"; then
        log_message "✅ RefurbMiner is running in screen session 'refurbminer'"
        termux-notification --title "RefurbMiner Update Complete" --content "Update successful - RefurbMiner is running" 2>/dev/null || true
    else
        log_message "⚠️ RefurbMiner screen session verification timed out or not found"
        # Don't consider this a fatal error - the app might still be starting
        log_message "Note: RefurbMiner may still be starting, check status manually"
        termux-notification --title "RefurbMiner Update" --content "Update completed, checking app status..." 2>/dev/null || true
    fi
else
    log_message "❌ Update failed with exit code $UPDATE_EXIT_CODE"
    
    # Try to provide helpful error information
    if grep -q "@swc/core" ${logPath} 2>/dev/null; then
        log_message "Note: @swc/core warnings are normal on Termux and don't prevent operation"
    fi
    
    # Check if the app is at least running despite the error
    if timeout 5 screen -list 2>/dev/null | grep -q "refurbminer"; then
        log_message "ℹ️  RefurbMiner is running despite update exit code"
        termux-notification --title "RefurbMiner Update" --content "Update had issues but app is running" 2>/dev/null || true
    else
        log_message "❌ RefurbMiner is not running after update failure"
        termux-notification --title "RefurbMiner Update Failed" --content "Update failed with code $UPDATE_EXIT_CODE - app not running" 2>/dev/null || true
    fi
fi

log_message "=== RefurbMiner Update Process Completed ==="

# Make log readable
chmod 644 ${logPath} 2>/dev/null || true

# Clean up wrapper script (ignore errors)
rm -f ${wrapperPath} 2>/dev/null || true

# Exit with the update script's exit code
exit $UPDATE_EXIT_CODE`;

        // Write wrapper script
        try {
          await fs.promises.writeFile(wrapperPath, wrapperContent);
          await execAsync(`chmod +x ${wrapperPath}`);

          this.loggingService.log(
            `📝 Created wrapper script at: ${wrapperPath}`,
            'DEBUG',
            'actions',
          );
        } catch (writeError) {
          this.loggingService.log(
            `❌ Failed to create wrapper script: ${writeError.message}`,
            'ERROR',
            'actions',
          );
          throw writeError;
        }

        // Create a visual indicator for the user that update is happening
        try {
          await execAsync(
            'termux-toast "RefurbMiner update starting, please wait..." 2>/dev/null || true',
          );
        } catch {
          // Toast might not be available, continue anyway
        }

        // Execute the wrapper using nohup to ensure it continues after we exit
        try {
          this.loggingService.log(
            `🚀 Launching update wrapper: ${wrapperPath}`,
            'INFO',
            'actions',
          );

          // Use a more robust execution method for Termux
          await execAsync(
            `nohup bash ${wrapperPath} </dev/null >/dev/null 2>&1 &`,
          );

          this.loggingService.log(
            '✅ Update wrapper launched successfully',
            'INFO',
            'actions',
          );
        } catch (execError) {
          this.loggingService.log(
            `❌ Failed to launch wrapper: ${execError.message}`,
            'ERROR',
            'actions',
          );

          // Fallback: try direct execution
          try {
            this.loggingService.log(
              '🔄 Trying fallback execution method...',
              'INFO',
              'actions',
            );
            await execAsync(`bash ${wrapperPath} &`);
            this.loggingService.log(
              '✅ Wrapper launched with fallback method',
              'INFO',
              'actions',
            );
          } catch (fallbackError) {
            this.loggingService.log(
              `❌ Fallback execution also failed: ${fallbackError.message}`,
              'ERROR',
              'actions',
            );
            throw fallbackError;
          }
        }

        this.loggingService.log(
          '🚀 Update will continue in background with output logged to ~/update_log.txt',
          'INFO',
          'actions',
        );
        this.loggingService.log(
          '⚠️ Service may restart shortly as part of the update process',
          'WARN',
          'actions',
        );
      } else if (osType && osType !== 'unknown') {
        // For Linux distributions, use enhanced wrapper with systemd/service management
        this.loggingService.log(
          `🐧 Detected Linux environment (${osType}), using enhanced execution method`,
          'INFO',
          'actions',
        );

        const wrapperPath = `${homeDir}/update_wrapper.sh`;
        const logPath = `${homeDir}/update_log.txt`;

        // Create enhanced wrapper script for Linux systems
        const wrapperContent = await this.createLinuxUpdateWrapper(
          updateScriptPath,
          homeDir,
          osType,
        );

        // Write wrapper script
        await fs.promises.writeFile(wrapperPath, wrapperContent);
        await execAsync(`chmod +x ${wrapperPath}`);

        // Launch wrapper with nohup to keep it running after our process exits
        this.loggingService.log(
          `📋 Creating update log at ${logPath}`,
          'INFO',
          'actions',
        );

        // Create a visual indicator for the user that update is happening
        try {
          await this.showLinuxUpdateNotification(osType, 'start');
        } catch {
          // Notification might not be available, continue anyway
        }

        // Execute the wrapper using nohup to ensure it continues after we exit
        try {
          this.loggingService.log(
            `📋 Attempting to execute wrapper: ${wrapperPath}`,
            'DEBUG',
            'actions',
          );
          await execAsync(`nohup bash ${wrapperPath} >/dev/null 2>&1 &`);
          this.loggingService.log(
            '✅ Wrapper script launched successfully',
            'DEBUG',
            'actions',
          );
        } catch (nohupError) {
          this.loggingService.log(
            `⚠️ nohup failed, trying alternative method: ${nohupError.message}`,
            'WARN',
            'actions',
          );
          // Fallback: try direct execution with bash
          try {
            await execAsync(`bash ${wrapperPath} &`);
            this.loggingService.log(
              '✅ Wrapper script launched with fallback method',
              'DEBUG',
              'actions',
            );
          } catch (fallbackError) {
            this.loggingService.log(
              `❌ Both execution methods failed: ${fallbackError.message}`,
              'ERROR',
              'actions',
            );
            // Try synchronous execution as last resort
            await execAsync(`bash ${wrapperPath}`);
          }
        }

        this.loggingService.log(
          '🚀 Update will continue in background with output logged to update_log.txt',
          'INFO',
          'actions',
        );
        this.loggingService.log(
          '⚠️ Service may restart shortly as part of the update process',
          'WARN',
          'actions',
        );
      } else {
        // Standard execution for unknown/other environments
        this.loggingService.log(
          '💻 Using standard execution method for current environment',
          'INFO',
          'actions',
        );
        const { stdout, stderr } = await execAsync(`bash ${updateScriptPath}`);

        // Log the output
        if (stdout)
          this.loggingService.log(
            `📝 Update script output: ${stdout}`,
            'INFO',
            'actions',
          );
        if (stderr)
          this.loggingService.log(
            `⚠️ Update script errors: ${stderr}`,
            'WARN',
            'actions',
          );
      }

      this.loggingService.log(
        '✅ Software update process initiated successfully',
        'INFO',
        'actions',
      );
    } catch (error) {
      this.loggingService.log(
        `❌ Software update failed: ${errMessage(error)}`,
        'ERROR',
        'actions',
      );
      throw error; // Re-throw to mark action as failed
    }
  }

  /**
   * Helper method to detect OS type using the OS detection service
   */
  private detectOSType(): string {
    try {
      return this.osDetectionService.detectOS();
    } catch (error) {
      this.loggingService.log(
        `Failed to detect OS type: ${errMessage(error)}`,
        'WARN',
        'actions',
      );
      return 'unknown';
    }
  }

  /**
   * Create enhanced Linux update wrapper script with distribution-specific package management
   */
  private async createLinuxUpdateWrapper(
    updateScriptPath: string,
    homeDir: string,
    osType: string,
  ): Promise<string> {
    const logPath = `${homeDir}/update_log.txt`;

    // Detect package manager and service management commands
    let packageUpdateCmd = '';
    let serviceRestartCmd = '';

    try {
      // Try to detect distribution-specific package managers
      const { stdout: lsbRelease } = await execAsync(
        'lsb_release -si 2>/dev/null || echo "unknown"',
      );
      const distro = lsbRelease.trim().toLowerCase();

      if (distro.includes('ubuntu') || distro.includes('debian')) {
        packageUpdateCmd = 'apt update && apt upgrade -y';
        serviceRestartCmd =
          'systemctl restart refurbminer || service refurbminer restart';
      } else if (
        distro.includes('centos') ||
        distro.includes('rhel') ||
        distro.includes('fedora')
      ) {
        packageUpdateCmd = 'yum update -y || dnf update -y';
        serviceRestartCmd =
          'systemctl restart refurbminer || service refurbminer restart';
      } else if (distro.includes('arch')) {
        packageUpdateCmd = 'pacman -Syu --noconfirm';
        serviceRestartCmd = 'systemctl restart refurbminer';
      } else {
        // Generic Linux fallback
        packageUpdateCmd =
          'echo "Generic Linux - package updates not automated"';
        serviceRestartCmd =
          'systemctl restart refurbminer 2>/dev/null || service refurbminer restart 2>/dev/null || echo "Service restart not available"';
      }
    } catch (error) {
      this.loggingService.log(
        `Could not detect Linux distribution: ${errMessage(error)}`,
        'WARN',
        'actions',
      );
      packageUpdateCmd = 'echo "Could not detect package manager"';
      serviceRestartCmd = 'echo "Could not detect service manager"';
    }

    const wrapperContent = `#!/bin/bash
# RefurbMiner Linux Update Wrapper Script
# Generated for ${osType} environment

# Wait for the current process to exit
sleep 5

# Create log file with timestamp
echo "=== RefurbMiner Update Started at $(date) ===" > ${logPath}

# Function to log with timestamp
log_message() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" | tee -a ${logPath}
}

log_message "Starting RefurbMiner update process..."

# Update system packages if running as root
if [ "$EUID" -eq 0 ]; then
    log_message "Running as root - updating system packages..."
    ${packageUpdateCmd} >> ${logPath} 2>&1
    PACKAGE_EXIT_CODE=$?
    if [ $PACKAGE_EXIT_CODE -eq 0 ]; then
        log_message "System packages updated successfully"
    else
        log_message "System package update failed with exit code $PACKAGE_EXIT_CODE"
    fi
else
    log_message "Not running as root - skipping system package updates"
fi

# Execute the main update script
log_message "Executing RefurbMiner update script: ${updateScriptPath}"
bash "${updateScriptPath}" >> ${logPath} 2>&1
UPDATE_EXIT_CODE=$?

# Check update result and handle service restart
if [ $UPDATE_EXIT_CODE -eq 0 ]; then
    log_message "RefurbMiner update completed successfully"
    
    # Try to restart the service
    log_message "Attempting to restart RefurbMiner service..."
    
    # Stop existing RefurbMiner processes
    if pgrep -f "node.*refurbminer" > /dev/null; then
        log_message "Stopping existing RefurbMiner processes..."
        pkill -f "node.*refurbminer"
        sleep 3
    fi
    
    # Stop any existing refurbminer screen session
    if screen -list | grep -q "refurbminer" 2>/dev/null; then
        log_message "Stopping existing RefurbMiner screen session..."
        screen -S refurbminer -X quit 2>/dev/null || true
        sleep 1
    fi
    
    # Try systemd/service restart first
    ${serviceRestartCmd} >> ${logPath} 2>&1
    SERVICE_EXIT_CODE=$?
    
    if [ $SERVICE_EXIT_CODE -eq 0 ]; then
        log_message "RefurbMiner service restarted successfully"
    else
        log_message "Service restart failed, attempting manual start in screen session..."
        cd ${homeDir}/refurbminer && screen -dmS refurbminer npm start
        log_message "RefurbMiner started in screen session 'refurbminer'"
    fi
    
    # Send success notification
    ${this.getLinuxNotificationCommand(osType, 'RefurbMiner Update Complete', 'Update completed successfully and service restarted')}
else
    log_message "RefurbMiner update failed with exit code $UPDATE_EXIT_CODE"
    # Send failure notification
    ${this.getLinuxNotificationCommand(osType, 'RefurbMiner Update Failed', 'Update failed with exit code $UPDATE_EXIT_CODE')}
fi

log_message "=== RefurbMiner Update Process Completed ==="

# Keep the log file readable
chmod 644 ${logPath} 2>/dev/null || true
`;

    return wrapperContent;
  }

  /**
   * Get Linux notification command based on the distribution
   */
  private getLinuxNotificationCommand(
    osType: string,
    title: string,
    message: string,
  ): string {
    // Try different notification systems in order of preference
    return `(
      notify-send "${title}" "${message}" 2>/dev/null ||
      zenity --info --title="${title}" --text="${message}" 2>/dev/null ||
      echo "${title}: ${message}" ||
      true
    ) >> /dev/null 2>&1 &`;
  }

  /**
   * Show Linux update notification using available notification systems
   */
  private async showLinuxUpdateNotification(
    osType: string,
    phase: 'start' | 'complete' | 'error',
  ): Promise<void> {
    let title = '';
    let message = '';

    switch (phase) {
      case 'start':
        title = 'RefurbMiner Update Started';
        message = 'Update process initiated. Please wait for completion.';
        break;
      case 'complete':
        title = 'RefurbMiner Update Complete';
        message = 'Update completed successfully. Service is restarting.';
        break;
      case 'error':
        title = 'RefurbMiner Update Failed';
        message =
          'Update process encountered an error. Check logs for details.';
        break;
    }

    try {
      const notificationCmd = this.getLinuxNotificationCommand(
        osType,
        title,
        message,
      );
      await execAsync(notificationCmd);
      this.loggingService.log(
        `Notification sent: ${title}`,
        'DEBUG',
        'actions',
      );
    } catch (error) {
      this.loggingService.log(
        `Failed to send notification: ${errMessage(error)}`,
        'DEBUG',
        'actions',
      );
      // Not a critical error, continue
    }
  }
}
