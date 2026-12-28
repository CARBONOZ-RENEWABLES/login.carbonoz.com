import { hourSlots } from './local-hour';
import { qualityReport, QualitySite } from './quality';
import { buildSiteHours, InstallationHourRow } from './site-hour';

const TZ = 'Europe/Berlin';
const late = new Date('2030-01-01T00:00:00Z');
/** Two local days; the site's first reading is at 06:00 on the first. */
const slots = hourSlots('2026-06-10', '2026-06-11', TZ, late);
const FIRST = new Date('2026-06-10T04:00:00Z'); // 06:00 Berlin

/** Synthetic hour: PV/load/battery/SoC, no grid meter (like a site without one). */
function row(
  h: string,
  over: Partial<InstallationHourRow> = {},
): InstallationHourRow {
  return {
    _id: { i: 'x', h },
    samples: 360,
    first: { $date: '2026-06-10T04:00:00Z' },
    last: { $date: '2026-06-10T04:59:50Z' },
    minutes: 60,
    pv: 1000,
    pvRaw: 1000,
    load: 500,
    gridPos: null,
    gridNeg: null,
    batPos: 500,
    batNeg: 0,
    socFirst: { t: 1, v: 50 },
    socLast: { t: 2, v: 51 },
    socMin: 50,
    socMax: 51,
    ...over,
  };
}

/** Rows for every slot from the first reading on, except `skip` (gaps). */
function rows(skip: string[] = [], over: Partial<InstallationHourRow> = {}) {
  return slots
    .filter((s) => s.start >= FIRST && !skip.includes(s.key))
    .map((s) => row(s.key, over));
}

const site: QualitySite = {
  latitude: null,
  longitude: null,
  timezone: TZ,
  timezoneValid: true,
  batterySource: null,
  installations: 1,
};

const report = (r: InstallationHourRow[], s: Partial<QualitySite> = {}) =>
  qualityReport(
    buildSiteHours(slots, r, { installations: 1, cadenceSeconds: 10 }),
    { ...site, ...s },
    FIRST,
  );
const dep = (r: ReturnType<typeof report>, key: string) =>
  r.dependencies.find((d) => d.key === key);

describe('qualityReport', () => {
  it('counts coverage only from the first reading, and finds gaps', () => {
    const r = report(
      rows(['2026-06-10T13+0200', '2026-06-10T14+0200', '2026-06-11T03+0200']),
    );
    expect(r.hours).toBe(48);
    expect(r.coverage.trackedHours).toBe(42); // 06:00 day 1 … 23:00 day 2
    expect(r.coverage.hoursWithData).toBe(39);
    expect(r.coverage.longestGapHours).toBe(2);
    expect(r.coverage.gaps[0]).toEqual({
      from: '2026-06-10T11:00:00.000Z',
      to: '2026-06-10T13:00:00.000Z',
      hours: 2,
    });
    expect(r.coverage.gaps).toHaveLength(2);
    // Day 1 started at 06:00 and day 2 has a gap: no fully covered day.
    expect(r.coverage.fullDays).toBe(0);
    expect(report(rows()).coverage.fullDays).toBe(1);
  });

  it('lists the dependencies a site like the reference site is missing', () => {
    const r = report(rows());
    expect(dep(r, 'SINGLE_INSTALLATION')?.status).toBe('ok');
    expect(dep(r, 'SITE_TIMEZONE')?.status).toBe('ok');
    expect(dep(r, 'SITE_COORDINATES')?.status).toBe('missing');
    expect(dep(r, 'WEATHER')?.status).toBe('blocked');
    expect(dep(r, 'PV_SIGNAL')?.status).toBe('ok');
    expect(dep(r, 'LOAD_SIGNAL')?.status).toBe('ok');
    expect(dep(r, 'GRID_MEASUREMENT')?.status).toBe('estimated');
    expect(dep(r, 'GRID_SIGN_CONVENTION')).toBeUndefined();
    expect(dep(r, 'BATTERY_SOURCE')?.status).toBe('unverified');
    expect(dep(r, 'BATTERY_LIMITS')?.status).toBe('not_modelled');
    expect(dep(r, 'TARIFF')?.status).toBe('not_modelled');
    // SoC moved 1 point per hour: too little to compare, nothing claimed.
    expect(dep(r, 'BATTERY_SIGN_CHECK')?.status).toBe('unverified');
  });

  it('marks missing or partial signals, measured grid and a set battery source', () => {
    const half = rows().map((x, i) =>
      i % 2 ? { ...x, load: null, gridPos: 50, gridNeg: 0 } : x,
    );
    const r = report(half, {
      latitude: 1,
      longitude: 30,
      batterySource: 'BMS',
    });
    expect(dep(r, 'LOAD_SIGNAL')?.status).toBe('partial');
    expect(dep(r, 'GRID_MEASUREMENT')?.status).toBe('partial');
    expect(dep(r, 'GRID_SIGN_CONVENTION')?.status).toBe('unverified');
    expect(dep(r, 'SITE_COORDINATES')?.status).toBe('ok');
    expect(dep(r, 'WEATHER')?.status).toBe('not_modelled');
    expect(dep(r, 'BATTERY_SOURCE')?.status).toBe('ok');
    const none = report(rows([], { load: null }));
    expect(dep(none, 'LOAD_SIGNAL')?.status).toBe('missing');
    expect(dep(none, 'GRID_MEASUREMENT')?.status).toBe('missing');
  });

  it('asks for a battery sign check when SoC and battery energy disagree', () => {
    // Inverters report charging while SoC falls (standby draw as "charging").
    const r = report(
      rows([], {
        batPos: 300,
        batNeg: 0,
        socFirst: { t: 1, v: 60 },
        socLast: { t: 2, v: 57 },
      }),
    );
    expect(r.checks.socBattery.mismatchShare).toBe(1);
    expect(dep(r, 'BATTERY_SIGN_CHECK')?.status).toBe('check');
  });

  it('blocks sites with several installations', () => {
    const r = report(rows(), { installations: 2 });
    expect(dep(r, 'SINGLE_INSTALLATION')?.status).toBe('blocked');
  });

  it('reports a missing site time zone', () => {
    const r = report(rows(), { timezone: null, timezoneValid: false });
    expect(dep(r, 'SITE_TIMEZONE')?.status).toBe('missing');
  });
});
