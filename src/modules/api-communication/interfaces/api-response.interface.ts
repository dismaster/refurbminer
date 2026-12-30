/**
 * Response shapes of the RefurbMiner backend API (D5 typing).
 * The backend may add fields over time, so the shapes are intentionally
 * loose (index signatures) while the known keys stay typed.
 */

export interface RegisterMinerResponse {
  minerId?: string;
  rigId?: string;
  [key: string]: unknown;
}

export interface MinerConfigResponse {
  [key: string]: unknown;
}

export interface TelemetryUpdateResponse {
  [key: string]: unknown;
}

export interface FlightsheetResponse {
  [key: string]: unknown;
}

export interface MinerErrorLogResponse {
  [key: string]: unknown;
}

export interface ActionStatusResponse {
  [key: string]: unknown;
}
