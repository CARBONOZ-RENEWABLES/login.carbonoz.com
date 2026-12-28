/**
 * Data-quality report of a site-hour series, contract v1: what the engine
 * can rely on at a site, and which dependencies are still missing. Pure:
 * computed from the hours and the site's settings only.
 *
 * It reports facts and marks; it decides nothing. Shares use the same
 * full-coverage mark as the hours (QUALITY.fullCoverage); no threshold here
 * says whether a site is "ready to learn" — the M2 backtests decide that.
 */
import { QUALITY, SiteHour, socComparable } from './site-hour';

export const QUALITY_REPORT_VERSION = 1;

export type DependencyStatus =
  | 'ok'
  /** Present in some hours only. */
  | 'partial'
  | 'missing'
  /** Only derived, not measured. */
  | 'estimated'
  /** Present, but its meaning or setting has not been confirmed. */
  | 'unverified'
  /** A check found readings that need a look. */
  | 'check'
  /** Prevents use by the engine until resolved. */
  | 'blocked'
  /** The platform has no model for it yet (later milestone). */
  | 'not_modelled';

export interface Dependency {
  key: string;
  status: DependencyStatus;
  detail: string;
}

export interface QualitySite {
  latitude?: number | null;
  longitude?: number | null;
  /** The site's own setting (null = not set; UTC is used). */
  timezone?: string | null;
  /** Whether the stored zone is a valid IANA zone. */
  timezoneValid: boolean;
  /** Explicit setting; null/undefined = never set (the INVERTER default applies). */
  batterySource?: string | null;
  /** Installations that have reported. */
  installations: number;
}

export interface Gap {
  from: string;
  to: string;
  hours: number;
}

const share = (n: number, of: number) =>
  of > 0 ? Math.round((n / of) * 1000) / 1000 : null;

/** ok / partial / missing by the share of data hours carrying a signal. */
const presence = (s: number | null): DependencyStatus =>
  s === null || s === 0
    ? 'missing'
    : s >= QUALITY.fullCoverage
    ? 'ok'
    : 'partial';

export function qualityReport(
  hours: SiteHour[],
  site: QualitySite,
  firstDataAt: Date | null,
) {
  // Hours before the site's first reading aren't gaps: there was nothing yet.
  const first = firstDataAt?.getTime() ?? Infinity;
  const tracked = hours.filter((h) => Date.parse(h.start) + 3600_000 > first);
  const withData = tracked.filter((h) => !h.flags.includes('NO_DATA'));
  const full = withData.filter(
    (h) => h.coverage !== null && h.coverage >= QUALITY.fullCoverage,
  );

  // Local days whose every hour is fully covered (23/24/25 h with DST).
  const byDay = new Map<string, SiteHour[]>();
  for (const h of tracked) {
    const l = byDay.get(h.localDate);
    if (l) l.push(h);
    else byDay.set(h.localDate, [h]);
  }
  const allHoursOfDay = new Map<string, number>();
  for (const h of hours)
    allHoursOfDay.set(h.localDate, (allHoursOfDay.get(h.localDate) ?? 0) + 1);
  let fullDays = 0;
  for (const [day, list] of byDay)
    if (
      list.length === allHoursOfDay.get(day) &&
      list.every(
        (h) => h.coverage !== null && h.coverage >= QUALITY.fullCoverage,
      )
    )
      fullDays++;

  // Gaps: runs of hours without any reading, after the first reading.
  const gaps: Gap[] = [];
  let run: SiteHour[] = [];
  const close = () => {
    if (run.length)
      gaps.push({
        from: run[0].start,
        to: new Date(
          Date.parse(run[run.length - 1].start) + 3600_000,
        ).toISOString(),
        hours: run.length,
      });
    run = [];
  };
  for (const h of tracked) {
    if (h.flags.includes('NO_DATA')) run.push(h);
    else close();
  }
  close();
  gaps.sort((a, b) => b.hours - a.hours || a.from.localeCompare(b.from));

  const n = withData.length;
  const count = (f: (h: SiteHour) => boolean) => withData.filter(f).length;
  const signals = {
    pv: count((h) => h.pvWh !== null),
    load: count((h) => h.loadWh !== null),
    battery: count((h) => h.batteryNetWh !== null),
    soc: count((h) => h.socStartPct !== null),
    gridMeasured: count((h) => h.gridPositiveWh !== null),
    gridEstimated: count((h) => h.gridEstimatedNetWh !== null),
  };
  const signalShare = Object.fromEntries(
    Object.entries(signals).map(([k, v]) => [
      k,
      { hours: v, share: share(v, n) },
    ]),
  ) as Record<keyof typeof signals, { hours: number; share: number | null }>;

  const comparable = count((h) =>
    socComparable(h.socStartPct, h.socEndPct, h.batteryNetWh),
  );
  const mismatch = count((h) => h.flags.includes('SOC_BATTERY_MISMATCH'));
  const checks = {
    socBattery: {
      comparableHours: comparable,
      mismatchHours: mismatch,
      mismatchShare: share(mismatch, comparable),
    },
    socOutOfRangeHours: count((h) => h.flags.includes('SOC_OUT_OF_RANGE')),
    negativePvHours: count((h) => h.flags.includes('PV_NEGATIVE')),
    multipleInstallationHours: count((h) =>
      h.flags.includes('MULTIPLE_INSTALLATIONS'),
    ),
  };

  const dependencies: Dependency[] = [];
  const dep = (key: string, status: DependencyStatus, detail: string) =>
    dependencies.push({ key, status, detail });

  dep(
    'SINGLE_INSTALLATION',
    site.installations > 1 || checks.multipleInstallationHours > 0
      ? 'blocked'
      : 'ok',
    site.installations > 1 || checks.multipleInstallationHours > 0
      ? 'Several installations report: without per-hour source arbitration (Phase 1) totals may double-count. The engine only accepts single-installation sites.'
      : 'One installation.',
  );
  dep(
    'SITE_TIMEZONE',
    site.timezone && site.timezoneValid ? 'ok' : 'missing',
    site.timezone && site.timezoneValid
      ? site.timezone
      : 'No valid site time zone: hours are in UTC, so daily patterns are shifted.',
  );
  const hasCoords =
    typeof site.latitude === 'number' && typeof site.longitude === 'number';
  dep(
    'SITE_COORDINATES',
    hasCoords ? 'ok' : 'missing',
    hasCoords
      ? 'Set.'
      : 'No latitude/longitude: no weather or solar forecast is possible for this site.',
  );
  dep(
    'PV_SIGNAL',
    presence(signalShare.pv.share),
    `${signals.pv} of ${n} data hours.`,
  );
  dep(
    'LOAD_SIGNAL',
    presence(signalShare.load.share),
    `${signals.load} of ${n} data hours.`,
  );
  dep(
    'BATTERY_SIGNAL',
    presence(signalShare.battery.share),
    `${signals.battery} of ${n} data hours.`,
  );
  dep(
    'SOC_SIGNAL',
    presence(signalShare.soc.share),
    `${signals.soc} of ${n} data hours.`,
  );
  const gridMeasured = presence(signalShare.gridMeasured.share);
  dep(
    'GRID_MEASUREMENT',
    gridMeasured !== 'missing'
      ? gridMeasured
      : signals.gridEstimated > 0
      ? 'estimated'
      : 'missing',
    gridMeasured !== 'missing'
      ? `${signals.gridMeasured} of ${n} data hours measured.`
      : signals.gridEstimated > 0
      ? 'No grid meter readings: grid flow is only estimated from load, battery and PV (losses ignored). Not usable for savings figures.'
      : 'No grid readings and not enough signals to estimate the grid flow.',
  );
  if (signals.gridMeasured > 0)
    dep(
      'GRID_SIGN_CONVENTION',
      'unverified',
      'Measured grid power is split into positive/negative parts; which one is import is not confirmed for this source.',
    );
  dep(
    'BATTERY_SOURCE',
    site.batterySource ? 'ok' : 'unverified',
    site.batterySource
      ? `Set explicitly: ${site.batterySource}.`
      : 'Never set: the inverter value is used by default. Confirm the source and sign per site.',
  );
  dep(
    'BATTERY_SIGN_CHECK',
    comparable === 0
      ? 'unverified'
      : mismatch / comparable > QUALITY.socMismatchShare
      ? 'check'
      : 'ok',
    comparable === 0
      ? 'No hour with enough SoC change and battery energy to compare.'
      : `SoC and battery energy disagree in ${mismatch} of ${comparable} comparable hours.`,
  );
  dep(
    'BATTERY_LIMITS',
    'not_modelled',
    'Usable capacity, SoC window, charge/discharge limits and efficiency are not modelled yet (M3).',
  );
  dep(
    'TARIFF',
    'not_modelled',
    'No tariff or price data yet (M4: Tibber, public market fallback, manual tariff).',
  );
  dep(
    'WEATHER',
    hasCoords ? 'not_modelled' : 'blocked',
    hasCoords
      ? 'Weather is not joined to the feature view yet (M2).'
      : 'Needs site coordinates.',
  );

  const lastData = withData.length
    ? new Date(Date.parse(withData[withData.length - 1].start) + 3600_000)
    : null;

  return {
    version: QUALITY_REPORT_VERSION,
    hours: hours.length,
    firstDataAt: firstDataAt?.toISOString() ?? null,
    lastDataHourEnd: lastData?.toISOString() ?? null,
    coverage: {
      /** Hours of the range since the site's first reading. */
      trackedHours: tracked.length,
      hoursWithData: n,
      fullHours: full.length,
      fullShare: share(full.length, tracked.length),
      fullDays,
      longestGapHours: gaps[0]?.hours ?? 0,
      gaps: gaps.slice(0, 10),
    },
    signals: signalShare,
    checks,
    dependencies,
  };
}
