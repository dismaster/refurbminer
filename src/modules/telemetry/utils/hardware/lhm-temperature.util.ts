/**
 * Pure parsers for LibreHardwareMonitor sensor payloads (Windows CPU
 * temperature support). Feature-detected: only used when the user runs
 * LHM (web server) or its headless CLI (WMI); otherwise absent.
 */

interface TemperatureCandidate {
  name: string;
  value: number;
}

function asName(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Pick the best CPU temperature from LHM temperature sensors:
 * prefer "Package"/"Total" sensors, else the maximum of CPU/Core sensors.
 * GPU/memory sensors are excluded by name.
 */
function pickCpuTemperature(candidates: TemperatureCandidate[]): number | null {
  const isNoise = /gpu|vram|dram|memory|shunt|chipset/i;
  const cpuLike = candidates.filter(
    (c) => !isNoise.test(c.name) && /cpu|core/i.test(c.name),
  );
  const preferred = cpuLike.filter((c) => /package|total/i.test(c.name));
  const pool = preferred.length > 0 ? preferred : cpuLike;
  if (pool.length === 0) return null;
  return Math.max(...pool.map((c) => c.value));
}

/**
 * Parse the LHM Remote Web Server payload (`/data.json`): nested nodes
 * with Text/Type/Value. Returns the CPU temperature in °C or null.
 */
export function parseLhmSensorJson(nodes: unknown): number | null {
  const candidates: TemperatureCandidate[] = [];

  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    if (n.Type === 'Temperature' && typeof n.Value === 'number') {
      candidates.push({ name: asName(n.Text), value: n.Value });
    }
    if (Array.isArray(n.Children)) walk(n.Children);
  };

  walk(nodes);
  return pickCpuTemperature(candidates);
}

/**
 * Parse `ConvertTo-Json` output of WMI Sensor instances (headless LHM
 * CLI publishes to root/LibreHardwareMonitor or root/OpenHardwareMonitor).
 */
export function parseWmiSensorJson(rows: unknown): number | null {
  const list = Array.isArray(rows) ? rows : [rows];
  const candidates: TemperatureCandidate[] = [];

  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (r.SensorType !== 'Temperature') continue;
    const value = Number(r.Value);
    if (!Number.isFinite(value)) continue;
    candidates.push({ name: asName(r.Name), value });
  }

  return pickCpuTemperature(candidates);
}
