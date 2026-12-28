import { energyDayPipeline } from 'src/solar/read/solar-energy-history.service';
import { hourSlots } from './local-hour';
import {
  buildSiteHours,
  cadenceSeconds,
  expectedMinutes,
  InstallationHourRow,
  ms,
  siteHourPipeline,
} from './site-hour';

const TZ = 'Europe/Berlin';
const DAY = '2026-06-10';
const slots = hourSlots(DAY, DAY, TZ, new Date('2030-01-01T00:00:00Z'));
const H10 = '2026-06-10T10+0200';
const H11 = '2026-06-10T11+0200';

/** A synthetic installation-hour as the pipeline returns it (10 s readings, full hour). */
function row(
  h: string,
  over: Partial<InstallationHourRow> = {},
  i = 'inst-a',
): InstallationHourRow {
  return {
    _id: { i: { $oid: i }, h },
    samples: 360,
    first: { $date: '2026-06-10T08:00:00.000Z' },
    last: { $date: '2026-06-10T08:59:50.000Z' },
    minutes: 60,
    pv: 3000,
    pvRaw: 3000,
    load: 900,
    gridPos: null,
    gridNeg: null,
    batPos: 2100,
    batNeg: 0,
    socFirst: { t: { $date: '2026-06-10T08:00:00.000Z' }, v: 50 },
    socLast: { t: { $date: '2026-06-10T08:59:50.000Z' }, v: 53 },
    socMin: 50,
    socMax: 53,
    ...over,
  };
}

const hour = (hours: ReturnType<typeof buildSiteHours>, key: string) =>
  hours.find((h) => h.localHour === key)!;

describe('siteHourPipeline', () => {
  const from = new Date('2026-06-09T22:00:00Z');
  const to = new Date('2026-06-10T22:00:00Z');

  it('selects exactly the readings energy history selects', () => {
    const p = siteHourPipeline('a'.repeat(24), TZ, from, to);
    const e = energyDayPipeline('a'.repeat(24), TZ, from, to);
    expect(p[0]).toEqual(e[0]);
  });

  it('reads the same power fields, including the battery source', () => {
    const bms = { source: 'BMS', bmsPositive: 'DISCHARGING' } as const;
    const p = siteHourPipeline('a'.repeat(24), TZ, from, to, bms);
    const e = energyDayPipeline('a'.repeat(24), TZ, from, to, bms);
    const proj = (x: any) => x[1].$project;
    for (const f of ['i', 'h', 'pv', 'load', 'grid', 'bat'])
      expect(proj(p)[f]).toEqual(proj(e)[f]);
    // …and splits signed flows the same way, per reading.
    for (const [mine, theirs] of [
      ['gridPos', 'gridPos'],
      ['gridNeg', 'gridNeg'],
      ['batPos', 'batPos'],
      ['batNeg', 'batNeg'],
      ['pv', 'pv'],
      ['load', 'load'],
    ])
      expect(p[2].$group[mine]).toEqual((e[2] as any).$group[theirs]);
  });
});

describe('buildSiteHours', () => {
  const ctx = { installations: 1, cadenceSeconds: 10 };

  it('returns every slot; hours without readings are NO_DATA with nulls, never 0 energy', () => {
    const hours = buildSiteHours(slots, [row(H10)], ctx);
    expect(hours).toHaveLength(24);
    const empty = hour(hours, H11);
    expect(empty).toMatchObject({
      installations: 0,
      samples: 0,
      coverage: 0,
      pvWh: null,
      loadWh: null,
      batteryNetWh: null,
      gridEstimatedNetWh: null,
      socStartPct: null,
      flags: ['NO_DATA'],
    });
  });

  it('turns average power into Wh and labels the grid as estimated without a meter', () => {
    const h = hour(buildSiteHours(slots, [row(H10)], ctx), H10);
    expect(h).toMatchObject({
      start: '2026-06-10T08:00:00.000Z',
      localDate: DAY,
      hourOfDay: 10,
      weekday: 3,
      installations: 1,
      samples: 360,
      coverage: 1,
      pvWh: 3000,
      loadWh: 900,
      batteryChargeWh: 2100,
      batteryDischargeWh: 0,
      batteryNetWh: 2100,
      gridPositiveWh: null,
      gridNegativeWh: null,
      // 900 load + 2100 charging − 3000 PV = 0: balanced, no grid needed.
      gridEstimatedNetWh: 0,
      socStartPct: 50,
      socEndPct: 53,
      flags: ['GRID_ESTIMATED'],
    });
  });

  it('keeps charge and discharge of the same hour apart', () => {
    const h = hour(
      buildSiteHours(slots, [row(H10, { batPos: 800, batNeg: 1200 })], ctx),
      H10,
    );
    expect(h.batteryChargeWh).toBe(800);
    expect(h.batteryDischargeWh).toBe(1200);
    expect(h.batteryNetWh).toBe(-400);
  });

  it('reports measured grid as positive/negative parts and does not flag it as estimated', () => {
    const h = hour(
      buildSiteHours(slots, [row(H10, { gridPos: 120.04, gridNeg: 30 })], ctx),
      H10,
    );
    expect(h.gridPositiveWh).toBe(120);
    expect(h.gridNegativeWh).toBe(30);
    expect(h.flags).not.toContain('GRID_ESTIMATED');
  });

  it('clips negative PV to 0 like energy history and flags it', () => {
    const h = hour(
      buildSiteHours(slots, [row(H10, { pv: -12, pvRaw: -12 })], ctx),
      H10,
    );
    expect(h.pvWh).toBe(0);
    expect(h.flags).toContain('PV_NEGATIVE');
  });

  it('measures coverage in minutes at the site’s reading interval', () => {
    const half = hour(
      buildSiteHours(slots, [row(H10, { minutes: 30 })], ctx),
      H10,
    );
    expect(half.coverage).toBe(0.5);
    expect(half.flags).toContain('PARTIAL');
    // Every 5 minutes: 12 distinct minutes make a full hour.
    const slow = buildSiteHours(
      slots,
      [row(H10, { minutes: 12, samples: 12 })],
      {
        installations: 1,
        cadenceSeconds: 300,
      },
    );
    expect(hour(slow, H10).coverage).toBe(1);
    // Unknown interval: coverage unknown, not invented.
    const unknown = buildSiteHours(slots, [row(H10, { samples: 1 })], {
      installations: 1,
      cadenceSeconds: null,
    });
    expect(hour(unknown, H10).coverage).toBeNull();
  });

  it('sums several installations but flags them and drops SoC', () => {
    const hours = buildSiteHours(
      slots,
      [row(H10), row(H10, { pv: 1000, pvRaw: 1000, minutes: 30 }, 'inst-b')],
      { installations: 2, cadenceSeconds: 10 },
    );
    const h = hour(hours, H10);
    expect(h.installations).toBe(2);
    expect(h.pvWh).toBe(4000);
    expect(h.coverage).toBe(0.75);
    expect(h.socStartPct).toBeNull();
    expect(h.flags).toContain('MULTIPLE_INSTALLATIONS');
    // An installation that reported nothing still counts against coverage.
    const one = buildSiteHours(slots, [row(H10)], {
      installations: 2,
      cadenceSeconds: 10,
    });
    expect(hour(one, H10).coverage).toBe(0.5);
  });

  it('flags SoC moving against the battery energy, only when both moved enough', () => {
    const against = row(H10, {
      batPos: 0,
      batNeg: 1500,
      socFirst: { t: 1, v: 40 },
      socLast: { t: 2, v: 45 },
    });
    expect(hour(buildSiteHours(slots, [against], ctx), H10).flags).toContain(
      'SOC_BATTERY_MISMATCH',
    );
    const tiny = row(H10, {
      batPos: 0,
      batNeg: 1500,
      socFirst: { t: 1, v: 40 },
      socLast: { t: 2, v: 41 },
    });
    expect(hour(buildSiteHours(slots, [tiny], ctx), H10).flags).not.toContain(
      'SOC_BATTERY_MISMATCH',
    );
  });

  it('flags SoC outside 0–100 %', () => {
    const h = hour(
      buildSiteHours(slots, [row(H10, { socMax: 104 })], ctx),
      H10,
    );
    expect(h.flags).toContain('SOC_OUT_OF_RANGE');
  });

  it('ignores rows outside the slots (the running hour)', () => {
    const hours = buildSiteHours(slots, [row('2026-06-11T00+0200')], ctx);
    expect(hours.every((h) => h.flags.includes('NO_DATA'))).toBe(true);
  });
});

describe('reading interval', () => {
  it('is the median spacing of hours with two or more readings', () => {
    // 10 s, 10 s and one hour at 60 s (a slow patch); single readings ignored.
    const slow = row(H11, {
      samples: 61,
      last: { $date: '2026-06-10T09:00:00.000Z' },
    });
    expect(
      cadenceSeconds([row(H10), row(H10), slow, row(H11, { samples: 1 })]),
    ).toBe(10);
    expect(cadenceSeconds([row(H10), slow])).toBe(35);
    expect(cadenceSeconds([row(H11, { samples: 1 })])).toBeNull();
  });
});

describe('ms', () => {
  it('reads every date form aggregateRaw may return', () => {
    const t = Date.parse('2026-06-10T08:00:00Z');
    expect(ms({ $date: '2026-06-10T08:00:00Z' })).toBe(t);
    expect(ms({ $date: { $numberLong: String(t) } })).toBe(t);
    expect(ms(new Date(t))).toBe(t);
    expect(ms(null)).toBeNull();
  });

  it('expected minutes follow the interval, 1–60', () => {
    expect(expectedMinutes(10)).toBe(60);
    expect(expectedMinutes(300)).toBe(12);
    expect(expectedMinutes(7200)).toBe(1);
    expect(expectedMinutes(null)).toBeNull();
  });
});
