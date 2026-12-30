/**
 * Miner configuration ("flightsheet") as delivered by the backend (D5).
 * Loose by design: the backend sends miner-specific keys per software,
 * only the mining-critical settings are typed.
 */
export interface Flightsheet {
  pools?: Array<Record<string, unknown>>;
  threads?: number;
  cpu?: {
    rx?: number[];
    [key: string]: unknown;
  };
  http?: {
    host?: string;
    port?: number;
    [key: string]: unknown;
  };
  autosave?: boolean;
  [key: string]: unknown;
}
