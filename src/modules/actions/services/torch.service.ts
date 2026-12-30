import { Injectable } from '@nestjs/common';
import { exec } from 'child_process';
import { promisify } from 'util';
import { LoggingService } from '../../logging/logging.service';
import { errMessage } from '../../../shared/utils/error-message.util';
import { isTermuxDevice } from '../../../shared/utils/termux-detect.util';

const execAsync = promisify(exec);

/**
 * Torch control action (G1b extraction from ActionsService).
 */
@Injectable()
export class TorchService {
  constructor(private readonly loggingService: LoggingService) {}

  async toggleTorch(turnOn: boolean): Promise<void> {
    const action = turnOn ? 'on' : 'off';
    this.loggingService.log(
      `🔦 Executing torch_${action} action`,
      'INFO',
      'actions',
    );

    try {
      // Check if we're on Termux
      const isTermux = await isTermuxDevice();

      if (isTermux) {
        // Use termux-api command to control the torch
        await execAsync(`termux-torch ${action}`);
        this.loggingService.log(
          `✅ Torch turned ${action} successfully`,
          'INFO',
          'actions',
        );
      } else {
        // Not on Termux, log a warning
        this.loggingService.log(
          '⚠️ Torch control is only available on Termux',
          'WARN',
          'actions',
        );
      }
    } catch (error) {
      const message = errMessage(error);
      this.loggingService.log(
        `❌ Failed to toggle torch: ${message}`,
        'ERROR',
        'actions',
      );

      // Check if termux-api might be missing
      if (message.includes('not found') || message.includes('No such file')) {
        this.loggingService.log(
          '⚠️ Termux-api package might not be installed',
          'WARN',
          'actions',
        );

        try {
          // Try to install termux-api package
          this.loggingService.log(
            '🔄 Attempting to install termux-api package...',
            'INFO',
            'actions',
          );
          await execAsync('pkg install -y termux-api');

          // Try again after installation
          await execAsync(`termux-torch ${action}`);
          this.loggingService.log(
            `✅ Installed termux-api and turned torch ${action}`,
            'INFO',
            'actions',
          );
        } catch (installError: any) {
          this.loggingService.log(
            `❌ Could not install termux-api: ${installError.message}`,
            'ERROR',
            'actions',
          );
          throw new Error(
            `Torch control requires termux-api package: ${installError.message}`,
          );
        }
      } else {
        throw error; // Re-throw the original error
      }
    }
  }
}
