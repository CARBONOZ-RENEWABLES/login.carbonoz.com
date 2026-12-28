import { Site } from '@prisma/client';

/**
 * Battery power source of a site: the ONE place that decides which stored
 * reading is "the battery power" and converts it to the platform convention
 * (+ = charging, − = discharging).
 *
 * Why it exists: the SolarBMS adapter stores the inverters' summed battery
 * power as `battery_power_w` and keeps the BMS's own reading next to it
 * (`battery_bms_power_w` on SYSTEM, `bms_power_w` on BATTERY). On some sites
 * the inverters report their standby draw as charging; there the BMS reading
 * is the right one. BMS sign conventions differ per device, so the sign is
 * configured per site and never guessed.
 *
 * Stored readings are never changed: the source is applied when reading, so
 * switching a site's source also re-evaluates its past readings.
 */

export type BatteryDirection = 'CHARGING' | 'DISCHARGING';

export type BatterySourceSetting =
  | { source: 'INVERTER' }
  | { source: 'BMS'; bmsPositive: BatteryDirection };

export const INVERTER_SOURCE: BatterySourceSetting = { source: 'INVERTER' };

/** Per device kind: the battery power metric, where the BMS reading is kept, and where the inverter value goes when the BMS is used. */
export const BATTERY_METRICS = {
  SYSTEM: {
    power: 'battery_power_w',
    bms: 'battery_bms_power_w',
    inverter: 'battery_inverter_power_w',
  },
  // Same derived name as on SYSTEM: `inverter_power_w` already means an
  // inverter's own output power and would mislabel the battery value.
  BATTERY: {
    power: 'power_w',
    bms: 'bms_power_w',
    inverter: 'battery_inverter_power_w',
  },
} as const;

type SiteBatteryFields = Partial<
  Pick<Site, 'batterySource' | 'bmsPowerPositive'>
>;

/**
 * The site's setting. Absent (every site created before the setting existed)
 * = INVERTER. BMS without a sign is not usable and counts as INVERTER: the
 * admin endpoint never stores that combination, this only guards old/edited data.
 */
export function batterySourceOf(
  site: SiteBatteryFields | null | undefined,
): BatterySourceSetting {
  if (site?.batterySource === 'BMS' && site.bmsPowerPositive)
    return { source: 'BMS', bmsPositive: site.bmsPowerPositive };
  return INVERTER_SOURCE;
}

/** Stable key of a setting, stored with cached energy days. */
export const batterySourceKey = (s: BatterySourceSetting) =>
  s.source === 'BMS' ? `BMS:+${s.bmsPositive}` : 'INVERTER';

/** Factor turning a raw BMS power into + = charging. */
export const bmsFactor = (s: { bmsPositive: BatteryDirection }): 1 | -1 =>
  s.bmsPositive === 'CHARGING' ? 1 : -1;

const num = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/**
 * Metrics of one device with the site's battery source applied. INVERTER
 * returns the metrics unchanged (same object). BMS, on SYSTEM and BATTERY:
 * - with a BMS reading: the battery power = converted BMS reading; the value
 *   it replaces was the inverters' (the adapter only keeps a BMS reading next
 *   to inverter totals) and is kept as `battery_inverter_power_w`;
 * - without one: the battery power is missing. Never the stored value: it is
 *   the inverter reading or an unconverted BMS reading, and which one can't
 *   be told apart. This also covers battery packs, whose own power is raw.
 * Other kinds are unchanged.
 */
export function applyBatterySource(
  kind: string,
  metrics: Record<string, unknown>,
  s: BatterySourceSetting,
): Record<string, unknown> {
  if (s.source !== 'BMS') return metrics;
  const m = BATTERY_METRICS[kind as keyof typeof BATTERY_METRICS];
  if (!m) return metrics;
  const bms = num(metrics[m.bms]);
  const out: Record<string, unknown> = { ...metrics };
  if (bms === null) {
    delete out[m.power];
    return out;
  }
  if (m.power in metrics) out[m.inverter] = metrics[m.power];
  out[m.power] = bms * bmsFactor(s);
  return out;
}

/** Applies the source to every device of a list (latest values, live frames, snapshots). */
export function applyBatterySourceToDevices<
  D extends { kind: string; metrics: Record<string, unknown> },
>(devices: D[], s: BatterySourceSetting): D[] {
  if (s.source !== 'BMS') return devices;
  return devices.map((d) => ({
    ...d,
    metrics: applyBatterySource(d.kind, d.metrics, s),
  }));
}

/**
 * Which stored metric a chart series of `metric` reads, and the factor to
 * apply. With BMS, the battery power comes from the BMS reading and the
 * inverter value stays available under its explicit name.
 */
export function historySource(
  kind: string,
  metric: string,
  s: BatterySourceSetting,
): { metric: string; factor: 1 | -1 } {
  const m = BATTERY_METRICS[kind as keyof typeof BATTERY_METRICS];
  if (s.source !== 'BMS' || !m) return { metric, factor: 1 };
  if (metric === m.power) return { metric: m.bms, factor: bmsFactor(s) };
  if (metric === m.inverter) return { metric: m.power, factor: 1 };
  return { metric, factor: 1 };
}

/** min/avg/max of a series after multiplying by `factor` (−1 swaps min and max). */
export function scaleStats<T extends { avg: number; min: number; max: number }>(
  row: T,
  factor: 1 | -1,
): T {
  if (factor === 1) return row;
  return { ...row, avg: -row.avg, min: -row.max, max: -row.min };
}

/**
 * MongoDB expression of the site's battery power (+ = charging) in a SolarSample
 * of the SYSTEM device; null when the selected reading is missing.
 */
export function batteryPowerExpr(s: BatterySourceSetting): unknown {
  if (s.source !== 'BMS') return `$metrics.${BATTERY_METRICS.SYSTEM.power}`;
  const f = `$metrics.${BATTERY_METRICS.SYSTEM.bms}`;
  return {
    $cond: [{ $isNumber: f }, { $multiply: [f, bmsFactor(s)] }, null],
  };
}
