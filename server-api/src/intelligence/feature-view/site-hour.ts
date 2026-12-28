/**
 * Site-hour feature view, contract v1: one row per complete local hour of a
 * site, the data layer every later engine module (forecasting, battery model,
 * planner, shadow evaluation) reads. Read-only, derived from stored readings,
 * nothing is written.
 *
 * Energy uses the energy-history method (ENERGY_METHOD 2): per installation
 * and local hour, the average power × 1 h, with signed flows (battery, grid)
 * split into their positive and negative part per reading before averaging.
 * Summing the hours of a local day therefore gives exactly the energy-history
 * day. Hourly rollups (SolarRollupHour) can't be used: they keep sum/min/max
 * of the signed value, so charge and discharge within one hour cancel.
 *
 * Nothing here interprets what it can't know: the grid sign convention is
 * not assumed (positive/negative parts, as in energy history), the grid
 * estimate is labelled as one, and missing data stays null, never 0.
 *
 * Pure functions apart from the types Prisma needs for the pipeline.
 */
import { Prisma } from '@prisma/client';
import {
  BatterySourceSetting,
  batteryPowerExpr,
  INVERTER_SOURCE,
} from 'src/solar/read/battery-source';
import { ENERGY_SOURCES } from 'src/solar/read/solar-energy-history.service';
import { HourSlot, localHourParts } from './local-hour';

/** Bump on any change of a field's meaning; consumers store it with what they derive. */
export const FEATURE_VIEW_VERSION = 1;

/** SoC metric on the SYSTEM device (normalizer alias target). */
export const SOC_METRIC = 'soc_pct';

/**
 * Data-quality heuristics. They mark hours for review; they are not
 * physical limits and never change a value.
 */
export const QUALITY = {
  /** An hour below this coverage is PARTIAL. */
  fullCoverage: 0.9,
  /** SoC/battery comparison needs at least this SoC change (percentage points)… */
  socDeltaPct: 2,
  /** …and at least this net battery energy (Wh) in the hour. */
  batteryNetWh: 100,
  /** Share of comparable hours with a SoC/battery mismatch above which the site's battery sign needs a check. */
  socMismatchShare: 0.1,
} as const;

export type SiteHourFlag =
  /** No reading in the hour. */
  | 'NO_DATA'
  /** Readings cover less than QUALITY.fullCoverage of the hour. */
  | 'PARTIAL'
  /** More than one installation reported: totals may double-count (no source arbitration yet). */
  | 'MULTIPLE_INSTALLATIONS'
  /** No measured grid power: `gridEstimatedNetWh` is the only grid figure. */
  | 'GRID_ESTIMATED'
  /** SoC rose while the battery discharged (or the reverse): battery sign or source suspect. */
  | 'SOC_BATTERY_MISMATCH'
  /** SoC outside 0–100 %. */
  | 'SOC_OUT_OF_RANGE'
  /** Average PV power was negative (clipped to 0 in `pvWh`, as in energy history). */
  | 'PV_NEGATIVE';

export interface SiteHour {
  /** UTC start of the local hour. */
  start: string;
  /** Local hour with UTC offset, e.g. "2026-10-25T02+0100". */
  localHour: string;
  localDate: string;
  hourOfDay: number;
  /** ISO weekday: 1 = Monday … 7 = Sunday. */
  weekday: number;
  /** Installations with at least one reading in the hour. */
  installations: number;
  samples: number;
  /** Share of the hour covered by readings, 0–1; null when the reading interval is unknown. */
  coverage: number | null;
  /** Wh; null = no reading of that signal in the hour (never 0 for missing). */
  pvWh: number | null;
  loadWh: number | null;
  /** + = charging, after the site's battery source. */
  batteryChargeWh: number | null;
  batteryDischargeWh: number | null;
  batteryNetWh: number | null;
  /** Measured grid energy while grid power > 0 / < 0. Which one is import is not assumed. */
  gridPositiveWh: number | null;
  gridNegativeWh: number | null;
  /**
   * load + battery net − PV: grid import (+) / export (−) by energy balance.
   * An ESTIMATE: it ignores inverter losses and any unmetered flow. Never a
   * measurement, never a basis for savings figures.
   */
  gridEstimatedNetWh: number | null;
  /** SoC (%) of the first and last reading in the hour, and its range. Null with several installations. */
  socStartPct: number | null;
  socEndPct: number | null;
  socMinPct: number | null;
  socMaxPct: number | null;
  flags: SiteHourFlag[];
}

/** One aggregated installation-hour as the pipeline returns it. */
export interface InstallationHourRow {
  _id: { i: unknown; h: string };
  samples: number;
  first: unknown;
  last: unknown;
  minutes: number;
  pv: number | null;
  pvRaw: number | null;
  load: number | null;
  gridPos: number | null;
  gridNeg: number | null;
  batPos: number | null;
  batNeg: number | null;
  socFirst: { t: unknown; v: number } | null;
  socLast: { t: unknown; v: number } | null;
  socMin: number | null;
  socMax: number | null;
}

/**
 * Aggregation over SolarSample (SYSTEM) in [from, to): one row per
 * installation and local hour of `tz`. Same matching, grouping and signed
 * split as energyDayPipeline; additionally sample counts, covered minutes
 * and SoC. `$min`/`$max`/`$avg` ignore nulls, so missing values stay missing.
 */
export function siteHourPipeline(
  siteId: string,
  tz: string,
  from: Date,
  to: Date,
  battery: BatterySourceSetting = INVERTER_SOURCE,
): Prisma.InputJsonObject[] {
  const isNum = (f: string) => ({ $isNumber: f });
  const numOrNull = (f: string) => ({ $cond: [isNum(f), f, null] });
  const part = (f: string, sign: 1 | -1) => ({
    $cond: [
      isNum(f),
      { $max: [sign === 1 ? f : { $multiply: [f, -1] }, 0] },
      null,
    ],
  });
  const socAt = { $cond: [isNum('$soc'), { t: '$ts', v: '$soc' }, null] };
  return [
    {
      $match: {
        siteId: { $oid: siteId },
        deviceKind: ENERGY_SOURCES.device,
        ts: {
          $gte: { $date: from.toISOString() },
          $lt: { $date: to.toISOString() },
        },
      },
    },
    {
      $project: {
        _id: 0,
        i: '$installationId',
        ts: 1,
        h: {
          $dateToString: { format: '%Y-%m-%dT%H%z', date: '$ts', timezone: tz },
        },
        // Distinct minutes with a reading: coverage independent of the interval.
        m: { $dateToString: { format: '%Y-%m-%dT%H:%M', date: '$ts' } },
        pv: `$metrics.${ENERGY_SOURCES.pv}`,
        load: `$metrics.${ENERGY_SOURCES.load}`,
        grid: `$metrics.${ENERGY_SOURCES.grid}`,
        bat: batteryPowerExpr(battery) as Prisma.InputJsonValue,
        soc: `$metrics.${SOC_METRIC}`,
      },
    },
    {
      $group: {
        _id: { i: '$i', h: '$h' },
        samples: { $sum: 1 },
        first: { $min: '$ts' },
        last: { $max: '$ts' },
        minutes: { $addToSet: '$m' },
        pv: { $avg: '$pv' },
        pvRaw: { $avg: '$pv' },
        load: { $avg: '$load' },
        gridPos: { $avg: part('$grid', 1) },
        gridNeg: { $avg: part('$grid', -1) },
        batPos: { $avg: part('$bat', 1) },
        batNeg: { $avg: part('$bat', -1) },
        // Objects compare field by field: the earliest / latest {t, v}.
        socFirst: { $min: socAt },
        socLast: { $max: socAt },
        socMin: { $min: numOrNull('$soc') },
        socMax: { $max: numOrNull('$soc') },
      },
    },
    { $set: { minutes: { $size: '$minutes' } } },
  ];
}

/** MongoDB extended JSON date ({ $date }) or Date/string → ms. */
export function ms(v: unknown): number | null {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string') return Date.parse(v);
  if (v && typeof v === 'object' && '$date' in v) {
    const d = (v as { $date: unknown }).$date;
    if (typeof d === 'string') return Date.parse(d);
    if (d && typeof d === 'object' && '$numberLong' in d)
      return Number((d as { $numberLong: string }).$numberLong);
    if (typeof d === 'number') return d;
  }
  return null;
}

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Wh rounded to 0.1. */
const wh = (v: number) => Math.round(v * 10) / 10;

/**
 * Typical seconds between readings of the site: the median over hours with
 * at least two readings of (last − first) / (readings − 1). Null when no
 * hour has two readings.
 */
export function cadenceSeconds(rows: InstallationHourRow[]): number | null {
  const v: number[] = [];
  for (const r of rows) {
    const a = ms(r.first);
    const b = ms(r.last);
    if (r.samples >= 2 && a !== null && b !== null && b > a)
      v.push((b - a) / 1000 / (r.samples - 1));
  }
  if (!v.length) return null;
  v.sort((x, y) => x - y);
  const mid = v.length >> 1;
  const median = v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  return Math.round(median * 10) / 10;
}

/** Distinct minutes a full hour has at this reading interval (1–60). */
export function expectedMinutes(cadence: number | null): number | null {
  if (cadence === null || cadence <= 0) return null;
  return Math.max(1, Math.min(60, Math.floor(3600 / cadence)));
}

const sumOf = (
  rows: InstallationHourRow[],
  f: (r: InstallationHourRow) => unknown,
) => {
  let total = 0;
  let seen = false;
  for (const r of rows) {
    const v = num(f(r));
    if (v !== null) {
      total += v;
      seen = true;
    }
  }
  return seen ? total : null;
};

/**
 * Builds the site hours of `slots` from the pipeline rows. `installations`:
 * installations expected to report (the site's installations that have ever
 * reported), the denominator of coverage. Rows outside the slots (e.g. the
 * running hour) are ignored.
 */
export function buildSiteHours(
  slots: HourSlot[],
  rows: InstallationHourRow[],
  ctx: { installations: number; cadenceSeconds: number | null },
): SiteHour[] {
  const byHour = new Map<string, InstallationHourRow[]>();
  for (const r of rows) {
    const list = byHour.get(r._id.h);
    if (list) list.push(r);
    else byHour.set(r._id.h, [r]);
  }
  const expected = expectedMinutes(ctx.cadenceSeconds);

  return slots.map(({ key, start }) => {
    const rs = byHour.get(key) ?? [];
    const parts = localHourParts(key);
    const flags: SiteHourFlag[] = [];
    const base = {
      start: start.toISOString(),
      localHour: key,
      localDate: parts.date,
      hourOfDay: parts.hour,
      weekday: parts.weekday,
      installations: rs.length,
      samples: rs.reduce((n, r) => n + (num(r.samples) ?? 0), 0),
    };
    if (!rs.length)
      return {
        ...base,
        coverage: 0,
        pvWh: null,
        loadWh: null,
        batteryChargeWh: null,
        batteryDischargeWh: null,
        batteryNetWh: null,
        gridPositiveWh: null,
        gridNegativeWh: null,
        gridEstimatedNetWh: null,
        socStartPct: null,
        socEndPct: null,
        socMinPct: null,
        socMaxPct: null,
        flags: ['NO_DATA'],
      };

    const denominator = Math.max(ctx.installations, rs.length);
    const coverage =
      expected === null
        ? null
        : Math.round(
            (rs.reduce(
              (n, r) => n + Math.min(num(r.minutes) ?? 0, expected),
              0,
            ) /
              (expected * denominator)) *
              1000,
          ) / 1000;
    if (coverage !== null && coverage < QUALITY.fullCoverage)
      flags.push('PARTIAL');
    if (rs.length > 1) flags.push('MULTIPLE_INSTALLATIONS');

    // PV and load: average clipped at 0 per installation-hour (energy history).
    const pv = sumOf(rs, (r) =>
      num(r.pv) === null ? null : Math.max(r.pv, 0),
    );
    const load = sumOf(rs, (r) =>
      num(r.load) === null ? null : Math.max(r.load, 0),
    );
    if (rs.some((r) => (num(r.pvRaw) ?? 0) < 0)) flags.push('PV_NEGATIVE');

    const charge = sumOf(rs, (r) => r.batPos);
    const discharge = sumOf(rs, (r) => r.batNeg);
    const net = charge === null ? null : charge - (discharge ?? 0);
    const gridPos = sumOf(rs, (r) => r.gridPos);
    const gridNeg = sumOf(rs, (r) => r.gridNeg);
    const estimate =
      pv !== null && load !== null && net !== null ? load + net - pv : null;
    if (gridPos === null && estimate !== null) flags.push('GRID_ESTIMATED');

    // SoC is a level, not a flow: it can't be combined across installations.
    const single = rs.length === 1 ? rs[0] : null;
    const socStart = single ? num(single.socFirst?.v) : null;
    const socEnd = single ? num(single.socLast?.v) : null;
    const socMin = single ? num(single.socMin) : null;
    const socMax = single ? num(single.socMax) : null;
    if ((socMin !== null && socMin < 0) || (socMax !== null && socMax > 100))
      flags.push('SOC_OUT_OF_RANGE');
    if (socMismatch(socStart, socEnd, net)) flags.push('SOC_BATTERY_MISMATCH');

    return {
      ...base,
      coverage,
      pvWh: pv === null ? null : wh(pv),
      loadWh: load === null ? null : wh(load),
      batteryChargeWh: charge === null ? null : wh(charge),
      batteryDischargeWh: discharge === null ? null : wh(discharge),
      batteryNetWh: net === null ? null : wh(net),
      gridPositiveWh: gridPos === null ? null : wh(gridPos),
      gridNegativeWh: gridNeg === null ? null : wh(gridNeg),
      gridEstimatedNetWh: estimate === null ? null : wh(estimate),
      socStartPct: socStart,
      socEndPct: socEnd,
      socMinPct: socMin,
      socMaxPct: socMax,
      flags,
    };
  });
}

/** Whether the hour is comparable (enough SoC change and battery energy). */
export function socComparable(
  socStart: number | null,
  socEnd: number | null,
  net: number | null,
): boolean {
  if (socStart === null || socEnd === null || net === null) return false;
  return (
    Math.abs(socEnd - socStart) >= QUALITY.socDeltaPct &&
    Math.abs(net) >= QUALITY.batteryNetWh
  );
}

/** SoC moved one way while the battery energy went the other. */
export function socMismatch(
  socStart: number | null,
  socEnd: number | null,
  net: number | null,
): boolean {
  if (!socComparable(socStart, socEnd, net)) return false;
  return Math.sign(socEnd - socStart) !== Math.sign(net);
}
