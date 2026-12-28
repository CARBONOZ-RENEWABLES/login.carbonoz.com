/**
 * Learning Charging Engine M1: admin-only, read-only site-hour feature view
 * and data-quality report, with the flag on. All readings are synthetic
 * (one reading a minute); nothing is site-specific.
 *
 * The central property: the hours of a local day add up to the energy-history
 * day, for both battery sources, so every later engine module works from the
 * same numbers the dashboard shows.
 */
import { randomBytes } from 'crypto';
import {
  addDays,
  localDay,
  localMidnight,
} from '../src/solar/read/energy-calendar';
import { hourSlots } from '../src/intelligence/feature-view/local-hour';
import { startApi, TestApi } from './support/app';
import { adminToken, call, db, provision, redis, signup } from './support/http';

const TZ = 'Europe/Berlin';
const H = 3600_000;
const oid = () => randomBytes(12).toString('hex');

let t: TestApi;
const prisma = db();
let admin: string;

beforeAll(async () => {
  t = await startApi({ INTELLIGENCE_FEATURE_VIEW_ENABLED: 'true' });
  admin = await adminToken(t.api);
});
afterAll(async () => {
  await prisma.$disconnect();
  await t.close();
});

/** A settled local day well in the past. */
const DAY = addDays(localDay(new Date(), TZ), -5);
const at = (hour: number, minute: number) =>
  new Date(localMidnight(DAY, TZ).getTime() + hour * H + minute * 60_000);

/**
 * One synthetic day, one reading a minute, no grid meter:
 * - PV 2,000 W from 08:00 to 16:59, load 500 W all day;
 * - battery +1,500 W (charging) 09–12, −800 W 18–21, else 0;
 *   at 14:00 it alternates ±1,000 W each minute (charge and discharge in one hour);
 * - SoC follows the battery (+3 %/h charging, −2 %/h discharging);
 * - 03:00 has no reading (gap), 05:00 only its first 30 minutes (partial).
 * The BMS reports the battery with the opposite sign (+ = discharging).
 */
function dayReadings() {
  const out: { at: Date; metrics: Record<string, number> }[] = [];
  let soc = 40;
  for (let h = 0; h < 24; h++) {
    if (h === 3) continue;
    const battery = h >= 9 && h <= 12 ? 1500 : h >= 18 && h <= 21 ? -800 : 0;
    const socStep = battery > 0 ? 3 / 60 : battery < 0 ? -2 / 60 : 0;
    for (let m = 0; m < (h === 5 ? 30 : 60); m++) {
      const bat = h === 14 ? (m % 2 ? -1000 : 1000) : battery;
      soc += socStep;
      out.push({
        at: at(h, m),
        metrics: {
          pv_power_w: h >= 8 && h <= 16 ? 2000 : 0,
          load_power_w: 500,
          battery_power_w: bat,
          battery_bms_power_w: -bat,
          soc_pct: Math.round(soc * 100) / 100,
        },
      });
    }
  }
  return out;
}

async function site() {
  const owner = await signup(t.api, 'intel');
  const p = await provision(t.api, admin, owner.user.id);
  await prisma.installation.update({
    where: { id: p.installation.id },
    data: { lastSeenAt: new Date() },
  });
  await prisma.solarSample.createMany({
    data: dayReadings().map((r) => ({
      siteId: p.site.id,
      installationId: p.installation.id,
      ingestId: oid(),
      deviceKind: 'SYSTEM' as const,
      deviceExternalId: 'sys',
      ts: r.at,
      metrics: r.metrics,
    })),
  });
  const adminGet = (path: string, token = admin) =>
    call(t.api, 'GET', `/admin/intelligence/sites/${p.site.id}${path}`, {
      token,
    });
  return { owner, p, adminGet };
}

const sum = (hours: Record<string, any>[], f: string) =>
  hours.reduce((n, h) => n + (h[f] ?? 0), 0);

async function energyDay(s: Awaited<ReturnType<typeof site>>) {
  const r = await call(
    t.api,
    'GET',
    `/solar/sites/${s.p.site.id}/energy?range=30d&anchor=${DAY}`,
    { token: s.owner.token },
  );
  expect(r.status).toBe(200);
  return r.data.data.buckets.find((b: { key: string }) => b.key === DAY);
}

describe('access', () => {
  it('is admin-only', async () => {
    const s = await site();
    expect(
      (await s.adminGet(`/hours?from=${DAY}&to=${DAY}`, s.owner.token)).status,
    ).toBe(403);
    const anon = await call(
      t.api,
      'GET',
      `/admin/intelligence/sites/${s.p.site.id}/hours`,
    );
    expect(anon.status).toBe(401);
    expect((await s.adminGet(`/quality`, s.owner.token)).status).toBe(403);
  });

  it('validates the site and the range', async () => {
    const s = await site();
    expect((await s.adminGet('/hours?from=2026-13-01')).status).toBe(400);
    expect((await s.adminGet('/hours?from=2026-02-30')).status).toBe(400);
    expect(
      (await s.adminGet(`/hours?from=${DAY}&to=${addDays(DAY, -1)}`)).status,
    ).toBe(400);
    expect(
      (await s.adminGet(`/hours?from=${addDays(DAY, -92)}&to=${DAY}`)).status,
    ).toBe(400);
    expect((await s.adminGet('/hours?from[$ne]=x')).status).toBe(400);
    const missing = await call(
      t.api,
      'GET',
      `/admin/intelligence/sites/${oid()}/hours`,
      { token: admin },
    );
    expect(missing.status).toBe(404);
    const bad = await call(
      t.api,
      'GET',
      '/admin/intelligence/sites/nope/hours',
      {
        token: admin,
      },
    );
    expect(bad.status).toBe(404);
  });
});

describe('site-hour feature view', () => {
  it('returns every local hour of the day with energy, SoC, coverage and flags', async () => {
    const s = await site();
    const r = await s.adminGet(`/hours?from=${DAY}&to=${DAY}`);
    expect(r.status).toBe(200);
    const v = r.data.data;
    expect(v).toMatchObject({
      version: 1,
      siteId: s.p.site.id,
      timezone: TZ,
      timezoneSource: 'site',
      from: DAY,
      to: DAY,
      method: 'hourly-average-power',
      batterySource: { source: 'INVERTER' },
      installations: 1,
      cadenceSeconds: 60,
    });
    const hours: Record<string, any>[] = v.hours;
    expect(hours.length).toBeGreaterThanOrEqual(23); // 23–25 with DST
    const h = (n: number) => hours.find((x) => x.hourOfDay === n)!;

    expect(h(3)).toMatchObject({ flags: ['NO_DATA'], pvWh: null, coverage: 0 });
    expect(h(5).coverage).toBe(0.5);
    expect(h(5).flags).toContain('PARTIAL');
    expect(h(10)).toMatchObject({
      samples: 60,
      coverage: 1,
      pvWh: 2000,
      loadWh: 500,
      batteryChargeWh: 1500,
      batteryDischargeWh: 0,
      batteryNetWh: 1500,
      gridPositiveWh: null,
      // 500 + 1500 − 2000 = 0
      gridEstimatedNetWh: 0,
      flags: ['GRID_ESTIMATED'],
    });
    expect(h(10).socEndPct).toBeGreaterThan(h(10).socStartPct);
    // Both flows of the alternating hour are kept.
    expect(h(14).batteryChargeWh).toBe(500);
    expect(h(14).batteryDischargeWh).toBe(500);
    expect(h(14).batteryNetWh).toBe(0);
    // Evening: 500 load − 800 discharging − 0 PV = −300 (export by balance).
    expect(h(20)).toMatchObject({
      batteryNetWh: -800,
      gridEstimatedNetWh: -300,
    });
  });

  it('adds up exactly to the energy-history day, for both battery sources', async () => {
    const s = await site();
    for (const battery of ['INVERTER', 'BMS'] as const) {
      if (battery === 'BMS')
        await prisma.site.update({
          where: { id: s.p.site.id },
          data: { batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' },
        });
      const hours = (await s.adminGet(`/hours?from=${DAY}&to=${DAY}`)).data.data
        .hours;
      const day = await energyDay(s);
      const kwh = (f: string) => Math.round(sum(hours, f)) / 1000;
      expect(kwh('pvWh')).toBeCloseTo(day.pvKwh, 3);
      expect(kwh('loadWh')).toBeCloseTo(day.loadKwh, 3);
      expect(kwh('batteryChargeWh')).toBeCloseTo(day.batteryPositiveKwh, 3);
      expect(kwh('batteryDischargeWh')).toBeCloseTo(day.batteryNegativeKwh, 3);
      // The synthetic day: 9 h × 2 kWh PV; 4 h × 1.5 kWh + 0.5 kWh charged.
      expect(day.pvKwh).toBeCloseTo(18, 3);
      expect(day.batteryPositiveKwh).toBeCloseTo(6.5, 3);
    }
  });

  it('writes nothing: no database documents and no Redis keys', async () => {
    const s = await site();
    const r = await redis();
    const counts = () =>
      Promise.all([
        prisma.solarEnergyDay.count(),
        prisma.solarSample.count(),
        prisma.solarRollupHour.count(),
        prisma.site.count(),
        r.dbSize(),
      ]);
    const before = await counts();
    await s.adminGet(`/hours?from=${DAY}&to=${DAY}`);
    await s.adminGet(`/quality?from=${addDays(DAY, -2)}&to=${DAY}`);
    expect(await counts()).toEqual(before);
    await r.quit();
  });
});

describe('data-quality report', () => {
  it('reports coverage, gaps, signals and the missing dependencies', async () => {
    const s = await site();
    const r = await s.adminGet(
      `/quality?from=${addDays(DAY, -1)}&to=${addDays(DAY, 1)}`,
    );
    expect(r.status).toBe(200);
    const q = r.data.data;
    expect(q).not.toHaveProperty('hours');
    expect(q.version).toBe(1);
    const rep = q.report;
    expect(rep.firstDataAt).toBe(at(0, 0).toISOString());
    // The day before the first reading is not tracked; 03:00 and the whole
    // next day are gaps.
    const dayHours = hourSlots(DAY, DAY, TZ, new Date()).length;
    const nextHours = hourSlots(
      addDays(DAY, 1),
      addDays(DAY, 1),
      TZ,
      new Date(),
    ).length;
    expect(rep.coverage.trackedHours).toBe(dayHours + nextHours);
    expect(rep.coverage.hoursWithData).toBe(dayHours - 1);
    expect(rep.coverage.gaps.map((g: { hours: number }) => g.hours)).toEqual([
      nextHours,
      1,
    ]);
    expect(rep.coverage.fullDays).toBe(0);
    expect(rep.signals.gridMeasured.hours).toBe(0);
    const dep = (k: string) =>
      rep.dependencies.find((d: { key: string }) => d.key === k)?.status;
    expect(dep('SINGLE_INSTALLATION')).toBe('ok');
    expect(dep('SITE_COORDINATES')).toBe('missing');
    expect(dep('WEATHER')).toBe('blocked');
    expect(dep('GRID_MEASUREMENT')).toBe('estimated');
    expect(dep('BATTERY_SOURCE')).toBe('unverified');
    expect(dep('BATTERY_SIGN_CHECK')).toBe('ok');
    expect(dep('BATTERY_LIMITS')).toBe('not_modelled');
    expect(dep('TARIFF')).toBe('not_modelled');
  });

  it('flags a battery sign that contradicts the SoC', async () => {
    const s = await site();
    // Wrong sign: the BMS read as + = charging.
    await prisma.site.update({
      where: { id: s.p.site.id },
      data: { batterySource: 'BMS', bmsPowerPositive: 'CHARGING' },
    });
    const rep = (await s.adminGet(`/quality?from=${DAY}&to=${DAY}`)).data.data
      .report;
    expect(rep.checks.socBattery.mismatchHours).toBeGreaterThan(0);
    expect(
      rep.dependencies.find(
        (d: { key: string }) => d.key === 'BATTERY_SIGN_CHECK',
      ).status,
    ).toBe('check');
  });

  it('blocks a site with several installations', async () => {
    const s = await site();
    await prisma.installation.create({
      data: { siteId: s.p.site.id, name: 'Second', lastSeenAt: new Date() },
    });
    const rep = (await s.adminGet(`/quality?from=${DAY}&to=${DAY}`)).data.data
      .report;
    expect(
      rep.dependencies.find(
        (d: { key: string }) => d.key === 'SINGLE_INSTALLATION',
      ).status,
    ).toBe('blocked');
  });
});
