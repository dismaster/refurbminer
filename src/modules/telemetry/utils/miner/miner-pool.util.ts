import { exec, ExecOptionsWithStringEncoding } from 'child_process';
import { promisify } from 'util';
import { MinerApiConfigUtil } from './miner-api-config.util';

type ExecOptionsString = Omit<ExecOptionsWithStringEncoding, 'encoding'> & {
  encoding?: BufferEncoding;
};

const execAsync = promisify(exec) as (
  command: string,
  options?: ExecOptionsWithStringEncoding,
) => Promise<{ stdout: string; stderr: string }>;

const execCommand = async (
  command: string,
  options: ExecOptionsString = {},
): Promise<string> => {
  const { stdout } = await execAsync(command, {
    encoding: 'utf8',
    ...options,
  } as ExecOptionsWithStringEncoding);
  return stdout ?? '';
};

export class MinerPoolUtil {
  private static poolCache: {
    miner: string | null;
    data: any;
    timestamp: number;
  } | null = null;
  private static readonly POOL_CACHE_TTL = 15000; // 15 seconds

  /** ✅ Get miner pool details based on detected miner */
  static async getPoolStatistics(): Promise<any> {
    const now = Date.now();
    if (
      this.poolCache &&
      now - this.poolCache.timestamp < this.POOL_CACHE_TTL
    ) {
      return this.poolCache.data;
    }

    const miner = await this.detectMiner();

    if (!miner) {
      return this.getDefaultPoolInfo();
    }

    const data =
      miner === 'ccminer'
        ? await this.getCcminerPoolInfo()
        : await this.getXmrigPoolInfo();

    this.poolCache = { miner, data, timestamp: Date.now() };
    return data;
  }

  /** ✅ Detect which miner is running */
  private static async detectMiner(): Promise<string | null> {
    try {
      const runningProcesses = await execCommand('ps aux');

      if (runningProcesses.includes('ccminer')) return 'ccminer';
      if (runningProcesses.includes('xmrig')) return 'xmrig';

      return null;
    } catch {
      return null;
    }
  }

  private static async getCcminerPoolInfo(): Promise<any> {
    try {
      // Use dynamic endpoint discovery
      const endpoint = await MinerApiConfigUtil.getCcminerApiEndpoint();
      const poolRaw = await execCommand(`echo 'pool' | nc -w 1 ${endpoint}`, {
        timeout: 3000,
      });

      if (!poolRaw || !poolRaw.trim()) {
        return this.getDefaultPoolInfo();
      }

      const parsed = this.parseCcminerOutput(poolRaw);
      return {
        name: parsed.POOL || 'unknown',
        url: parsed.URL || 'unknown',
        user: parsed.USER || 'unknown',
        acceptedShares: parseInt(parsed.ACC) || 0,
        rejectedShares: parseInt(parsed.REJ) || 0,
        staleShares: parseInt(parsed.STALE) || 0,
        ping: parseInt(parsed.PING) || 0,
        uptime: parseInt(parsed.UPTIME) || 0,
        // Note: difficulty moved to minerSoftware section in telemetry service
        difficulty: parseFloat(parsed.DIFF) || 0, // Keep for now as telemetry service still reads it
      };
    } catch (error) {
      // Instead of logging the error, handle it silently
      // Only log detailed errors in debug mode
      if (process.env.DEBUG === 'true') {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';
        console.debug('CCMiner API not responsive:', errorMessage);
      }
      // Return default pool info with zeros for statistics
      return {
        name: 'RefurbMiner Verus Pool', // Use default pool name
        url: 'stratum+tcp://pool.refurbminer.de:3956', // Use default URL
        user: 'unknown',
        acceptedShares: 0,
        rejectedShares: 0,
        staleShares: 0,
        ping: 0,
        uptime: 0,
        difficulty: 0,
      };
    }
  }

  /** ✅ Get XMRig pool info */
  private static async getXmrigPoolInfo(): Promise<any> {
    const maxRetries = 3;
    const timeoutMs = 10000; // Increased to 10 seconds

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        // Use dynamic endpoint discovery with multiple API attempts
        const baseUrl = await MinerApiConfigUtil.getXmrigApiUrl();

        // Try the main endpoint with increased timeout
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        const response = await fetch(`${baseUrl}/1/summary`, {
          headers: {
            'Content-Type': 'application/json',
          },
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          if (attempt === maxRetries) {
            return this.getDefaultPoolInfo();
          }
          continue;
        }

        const json = await response.json();

        // Parse the actual API response structure based on your example
        const poolData = {
          name: json.connection?.pool || 'unknown',
          url: json.connection?.pool || 'unknown',
          user: 'unknown', // User not exposed in summary API
          acceptedShares: parseInt(json.connection?.accepted || '0'),
          rejectedShares: parseInt(json.connection?.rejected || '0'),
          staleShares: 0, // Not available in XMRig API
          ping: parseInt(json.connection?.ping || '0'),
          uptime: parseInt(json.connection?.uptime || '0'),
          difficulty: parseFloat(json.connection?.diff || '0') || 0,
          // Additional pool info from the API
          poolIp: json.connection?.ip || 'unknown',
          tlsVersion: json.connection?.tls || 'none',
          algorithm: json.connection?.algo || json.algo || 'unknown',
          failures: parseInt(json.connection?.failures || '0'),
        };

        return poolData;
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';
        const isTimeout =
          errorMessage.includes('timeout') || errorMessage.includes('aborted');

        if (attempt < maxRetries) {
          console.warn(
            `⚠️ XMRig API attempt ${attempt} failed: ${errorMessage} - retrying...`,
          );
          // Wait before retry (exponential backoff)
          await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
          continue;
        }

        console.error(
          `❌ XMRig pool info failed after ${maxRetries} attempts: ${errorMessage}`,
        );

        // Log additional debugging info for timeout errors
        if (isTimeout) {
          console.error(
            `🕐 Timeout occurred - consider checking XMRig API responsiveness`,
          );
        }

        return this.getDefaultPoolInfo();
      }
    }

    return this.getDefaultPoolInfo();
  }

  /** ✅ Parse CCMiner output */
  private static parseCcminerOutput(output: string): any {
    try {
      const parsed: any = {};
      const pairs = output.trim().split(';');

      for (const pair of pairs) {
        if (!pair.trim()) continue;
        const [key, ...valueParts] = pair.trim().split('=');
        if (key && valueParts.length) {
          parsed[key.trim()] = valueParts.join('=').trim();
        }
      }

      return parsed;
    } catch (error) {
      console.error('CCMiner parse error:', error); // Debug log
      return {};
    }
  }

  /** ✅ Default pool info fallback */ private static getDefaultPoolInfo(): any {
    return {
      name: 'unknown',
      url: 'unknown',
      user: 'unknown',
      acceptedShares: 0,
      rejectedShares: 0,
      staleShares: 0,
      ping: 0,
      uptime: 0,
      difficulty: 0,
    };
  }
}
