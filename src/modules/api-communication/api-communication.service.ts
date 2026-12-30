import { Injectable, HttpException, HttpStatus } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { withTimeout } from '../../shared/utils/async-timeout.util';
import { getApiUrl } from '../../shared/utils/api-url.util';
import { errMessage } from '../../shared/utils/error-message.util';
import { getRigToken as resolveRigToken } from '../../shared/utils/rig-token.util';
import { LoggingService } from '../logging/logging.service';
import {
  RegisterMinerResponse,
  MinerConfigResponse,
  TelemetryUpdateResponse,
  FlightsheetResponse,
  MinerErrorLogResponse,
  ActionStatusResponse,
} from './interfaces/api-response.interface';
import * as dotenv from 'dotenv';

dotenv.config();

@Injectable()
export class ApiCommunicationService {
  private readonly apiUrl: string;
  private readonly rigToken: string;
  private readonly DEFAULT_RETRY_DELAY = 1000;
  private readonly CIRCUIT_FAILURE_THRESHOLD = 3;
  private readonly CIRCUIT_COOLDOWN_MS = 30000;
  private breakerState = new Map<
    string,
    { failures: number; openUntil?: number }
  >();

  constructor(
    private readonly httpService: HttpService,
    private readonly loggingService: LoggingService,
  ) {
    this.apiUrl = getApiUrl();
    this.rigToken = process.env.RIG_TOKEN || '';
    this.loggingService.log(
      `✅ API Communication Service initialized with URL: ${this.apiUrl}`,
      'INFO',
      'api',
    );
  }

  private async withRetry<T>(
    operation: () => Promise<T>,
    context: string,
    retries: number = 2,
    delayMs: number = this.DEFAULT_RETRY_DELAY,
  ): Promise<T> {
    let attempt = 0;
    let lastError: unknown;

    const state = this.breakerState.get(context) ?? { failures: 0 };
    if (state.openUntil && Date.now() < state.openUntil) {
      throw new Error(
        `Circuit open for ${context} until ${new Date(state.openUntil).toISOString()}`,
      );
    }

    while (attempt <= retries) {
      try {
        const result = await operation();
        this.breakerState.set(context, { failures: 0 });
        return result;
      } catch (error) {
        lastError = error;
        attempt++;

        const updatedFailures =
          (this.breakerState.get(context)?.failures ?? state.failures) + 1;
        const shouldOpen = updatedFailures >= this.CIRCUIT_FAILURE_THRESHOLD;
        this.breakerState.set(context, {
          failures: updatedFailures,
          openUntil: shouldOpen
            ? Date.now() + this.CIRCUIT_COOLDOWN_MS
            : undefined,
        });

        if (shouldOpen) {
          this.loggingService.log(
            `🚫 Circuit opened for ${context} after ${updatedFailures} failures (cooldown ${this.CIRCUIT_COOLDOWN_MS}ms)`,
            'WARN',
            'api',
          );
        }

        if (attempt > retries) {
          break;
        }

        // Exponential backoff with jitter: 1s, 2s, 4s… (+0–250ms random)
        const backoff =
          delayMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250);
        this.loggingService.log(
          `⚠️ ${context} failed (attempt ${attempt}/${retries + 1}). Retrying in ${backoff}ms...`,
          'WARN',
          'api',
        );
        await new Promise((resolve) => setTimeout(resolve, backoff));
      }
    }

    throw lastError;
  }

  /** 📝 Get API URL */
  getApiUrl(): string {
    return this.apiUrl;
  }

  /** 📝 Registers the miner if not already registered */
  async registerMiner(
    metadata: Record<string, unknown>,
    minerIp: string,
  ): Promise<RegisterMinerResponse> {
    try {
      this.loggingService.log(
        `Registering miner with IP: ${minerIp}`,
        'INFO',
        'api',
      );
      const url = `${this.apiUrl}/api/miners/register`;
      this.loggingService.log(
        `📡 Sending registration to: ${url}`,
        'DEBUG',
        'api',
      );

      // Add timeout protection to prevent hanging
      const response = await this.withRetry(
        async () =>
          await withTimeout(
            firstValueFrom(
              this.httpService.post<RegisterMinerResponse>(
                url,
                {
                  rigToken: this.rigToken,
                  metadata,
                  minerIp,
                },
                {
                  timeout: 30000, // 30 second timeout for registration
                },
              ),
            ),
            30000,
            'Registration timeout after 30 seconds',
          ),
        'Registration',
        2,
      );

      if (!response.data || !response.data.minerId) {
        this.loggingService.log(
          '⚠️ API registration response missing minerId',
          'WARN',
          'api',
        );
      } else {
        this.loggingService.log(
          `✅ Miner registered successfully with ID: ${response.data.minerId}`,
          'INFO',
          'api',
        );
      }

      return response.data;
    } catch (error) {
      if (errMessage(error).includes('timeout')) {
        this.loggingService.log(
          `⏰ Registration timed out after 30 seconds`,
          'WARN',
          'api',
        );
      } else {
        this.loggingService.log(
          `❌ Registration failed: ${errMessage(error)}`,
          'ERROR',
          'api',
        );
      }
      throw new HttpException(
        'Failed to register miner',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  /** 📝 Fetch miner configuration (flight sheet, schedules, etc.) */
  async getMinerConfig(): Promise<MinerConfigResponse> {
    try {
      const response = await this.withRetry(
        async () =>
          await withTimeout(
            firstValueFrom(
              this.httpService.get<MinerConfigResponse>(
                `${this.apiUrl}/api/miners/config`,
                {
                  timeout: 15000,
                  headers: { 'rig-token': this.rigToken },
                },
              ),
            ),
            15000,
            'Config fetch timeout after 15 seconds',
          ),
        'Config fetch',
      );

      return response.data;
    } catch (error) {
      if (errMessage(error).includes('timeout')) {
        this.loggingService.log(
          `⏰ Config fetch timed out after 15 seconds`,
          'WARN',
          'api',
        );
      } else {
        this.loggingService.log(
          `❌ Failed to fetch miner configuration: ${errMessage(error)}`,
          'ERROR',
          'api',
        );
      }
      throw new HttpException(
        'Failed to fetch miner configuration',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  /** 📝 Update telemetry data */
  async updateTelemetry(
    minerId: string,
    telemetry: unknown,
  ): Promise<TelemetryUpdateResponse> {
    try {
      // Log the request URL for debugging
      const url = `${this.apiUrl}/api/miners/update`;
      this.loggingService.log(
        `📡 Sending telemetry to: ${url}`,
        'DEBUG',
        'api',
      );

      // Add timeout protection to prevent hanging
      const response = await this.withRetry(
        async () =>
          await withTimeout(
            firstValueFrom(
              this.httpService.put<TelemetryUpdateResponse>(
                url,
                {
                  rigToken: this.rigToken,
                  minerId,
                  telemetry,
                },
                {
                  timeout: 15000, // 15 second timeout for telemetry
                },
              ),
            ),
            15000,
            'Telemetry update timeout after 15 seconds',
          ),
        'Telemetry update',
      );

      if (response.status !== 200) {
        throw new Error(`API returned ${response.status}`);
      }

      // Success - let the calling service handle success logging
      return response.data;
    } catch (error) {
      if (errMessage(error).includes('timeout')) {
        this.loggingService.log(
          `⏰ Telemetry update timed out after 15 seconds`,
          'WARN',
          'api',
        );
      } else {
        this.loggingService.log(
          `❌ Failed to update telemetry: ${errMessage(error)}`,
          'ERROR',
          'api',
        );
      }
      throw new HttpException(
        'Failed to update telemetry',
        HttpStatus.BAD_REQUEST,
      );
    }
  }
  /** 📝 Fetch flightsheet (mining configuration) */
  async getFlightsheet(minerId?: string): Promise<FlightsheetResponse> {
    try {
      let url = `${this.apiUrl}/api/miners/flightsheet`;
      if (minerId) {
        url += `?minerId=${minerId}`;
      }

      const response = await this.withRetry(
        async () =>
          await withTimeout(
            firstValueFrom(
              this.httpService.get<FlightsheetResponse>(url, {
                headers: { 'rig-token': this.rigToken },
              }),
            ),
            15000,
            'Flightsheet fetch timeout after 15 seconds',
          ),
        'Flightsheet fetch',
      );

      return response.data;
    } catch (error) {
      if (errMessage(error).includes('timeout')) {
        this.loggingService.log(
          `⏰ Flightsheet fetch timed out after 15 seconds`,
          'WARN',
          'api',
        );
      } else {
        this.loggingService.log(
          `❌ Failed to fetch flightsheet: ${errMessage(error)}`,
          'ERROR',
          'api',
        );
      }
      throw new HttpException(
        'Failed to fetch flightsheet',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  /** 📝 Log miner errors */
  async logMinerError(
    minerId: string,
    message: string,
    stack: string,
    additionalInfo?: Record<string, unknown>,
  ): Promise<MinerErrorLogResponse> {
    try {
      const response = await this.withRetry(
        async () =>
          await withTimeout(
            firstValueFrom(
              this.httpService.post<MinerErrorLogResponse>(
                `${this.apiUrl}/api/miners/error`,
                {
                  minerId,
                  message,
                  stack,
                  additionalInfo,
                },
              ),
            ),
            10000,
            'Error logging timeout after 10 seconds',
          ),
        'Error logging',
        1,
      );

      return response.data;
    } catch (error) {
      if (errMessage(error).includes('timeout')) {
        this.loggingService.log(
          `⏰ Error logging timed out after 10 seconds`,
          'WARN',
          'api',
        );
      } else {
        this.loggingService.log(
          `❌ Failed to log miner error: ${errMessage(error)}`,
          'ERROR',
          'api',
        );
      }
      throw new HttpException(
        'Failed to log miner error',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  /** 📝 Fetch pending miner actions */
  async getPendingMinerActions(minerId: string): Promise<unknown[]> {
    try {
      const rigToken = this.getRigToken();
      if (!rigToken) {
        this.loggingService.log(
          '❌ Cannot fetch actions: No rig token found',
          'ERROR',
          'api',
        );
        return [];
      }

      const url = `${this.apiUrl}/miners-actions/miner/${minerId}/pending`;
      this.loggingService.log(
        `📡 Fetching pending actions from: ${url}`,
        'DEBUG',
        'api',
      );

      // Add timeout protection to prevent hanging
      const response = await this.withRetry(
        async () =>
          await withTimeout(
            firstValueFrom(
              this.httpService.get<unknown[]>(url, {
                headers: {
                  'rig-token': rigToken,
                },
                timeout: 10000, // 10 second timeout
              }),
            ),
            10000,
            'API request timeout after 10 seconds',
          ),
        'Actions fetch',
        1,
      );

      if (!response.data) {
        return [];
      }

      return response.data;
    } catch (error) {
      if (errMessage(error).includes('timeout')) {
        this.loggingService.log(
          `⏰ API request timed out after 10 seconds for actions check`,
          'WARN',
          'api',
        );
      } else {
        this.loggingService.log(
          `❌ Failed to fetch pending actions: ${errMessage(error)}`,
          'ERROR',
          'api',
        );
      }
      return [];
    }
  }

  /** 📝 Update action status (IN_PROGRESS, COMPLETED, FAILED) */
  async updateMinerActionStatus(
    actionId: string,
    status: string,
    error?: string,
  ): Promise<ActionStatusResponse | null> {
    try {
      const rigToken = this.getRigToken();
      if (!rigToken) {
        this.loggingService.log(
          '❌ Cannot update action status: No rig token found',
          'ERROR',
          'api',
        );
        return null;
      }

      const url = `${this.apiUrl}/miners-actions/${actionId}/complete`;
      this.loggingService.log(
        `📡 Updating action status at: ${url}`,
        'DEBUG',
        'api',
      );

      const response = await this.withRetry(
        async () =>
          await withTimeout(
            firstValueFrom(
              this.httpService.put<ActionStatusResponse>(
                url,
                { status, error },
                {
                  headers: {
                    'rig-token': rigToken,
                  },
                },
              ),
            ),
            10000,
            'Action status update timeout after 10 seconds',
          ),
        'Action status update',
        1,
      );

      return response.data;
    } catch (error) {
      if (errMessage(error).includes('timeout')) {
        this.loggingService.log(
          `⏰ Action status update timed out after 10 seconds`,
          'WARN',
          'api',
        );
      } else {
        this.loggingService.log(
          `❌ Failed to update action status: ${errMessage(error)}`,
          'ERROR',
          'api',
        );
      }
      return null;
    }
  }

  /** 📝 Get rig token for authentication */
  private getRigToken(): string | null {
    const token = resolveRigToken();
    if (token) {
      return token;
    }

    this.loggingService.log(
      '⚠️ No rig token found in env or config file',
      'WARN',
      'api',
    );
    return null;
  }
}
