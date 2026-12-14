/**
 * Per-site battery source (Site.batterySource / bmsPowerPositive): which
 * stored reading is the battery power, applied consistently to energy
 * history (incl. its day cache), latest values (overview, devices, Telegram),
 * power charts and the live stream. Inverter stays the default; readings are
 * never changed. Values are shaped like Solarblick's (inverter sum reports
 * idle draw as charging; BMS + = discharging) but nothing is site-specific.
 */
import { randomBytes } from 'crypto';
import { localDay, localMidnight } from '../src/solar/read/energy-calendar';
import {
  ENERGY_METHOD,
  SolarEnergyHistoryService,
} from '../src/solar/read/solar-energy-history.service';
import { SolarKeys } from '../src/solar/solar.keys';
import { startApi, TestApi } from './support/app';
import { adminToken, call, db, provision, redis, signup } from './support/http';

const TZ = 'Europe/Berlin';
const H = 3600_000;
const oid = () => randomBytes(12).toString('hex');

let t: TestApi;
const prisma = db();
let admin: string;

beforeAll(async () => {
  t = await startApi();
  admin = await adminToken(t.api);
});
afterAll(async () => {
  await prisma.$disconnect();
  await t.close();
});

async function site(opts: { bmsMetric?: boolean } = {}) {
  const owner = await signup(t.api, 'battsrc');
  const p = await provision(t.api, admin, owner.user.id);
  await prisma.installation.update({
    where: { id: p.installation.id },
    data: { lastSeenAt: new Date() },
  });
  // The metric catalogue the worker keeps: the site reports a BMS power.
  if (opts.bmsMetric !== false)
    await prisma.solarMetric.create({
      data: {
        siteId: p.site.id,
        deviceKind: 'SYSTEM',
        key: 'battery_bms_power_w',
        unit: 'W',
        valueType: 'number',
      },
    });
  const samples = (rows: { at: Date; metrics: Record<string, unknown> }[]) =>
    prisma.solarSample.createMany({
      data: rows.map((r) => ({
        siteId: p.site.id,
        installationId: p.installation.id,
        ingestId: oid(),
        deviceKind: 'SYSTEM' as const,
        deviceExternalId: 'sys',
        ts: r.at,
        metrics: r.metrics as object,
      })),
    });
  const get = (path: string) =>
    call(t.api, 'GET', `/solar/sites/${p.site.id}${path}`, {
      token: owner.token,
    });
  const patch = (body: unknown) =>
    call(t.api, 'PATCH', `/admin/sites/${p.site.id}`, { token: admin, body });
  return { owner, p, samples, get, patch };
}

const at = (day: string, hour: number, minute = 0) =>
  new Date(localMidnight(day, TZ).getTime() + hour * H + minute * 60_000);

const bucket = (
  r: { data: { data: { buckets: { key: string }[] } } },
  key: string,
) => r.data.data.buckets.find((b) => b.key === key) as Record<string, unknown>;

/**
 * One settled day, same readings on every site:
 * - 02:00 standby: inverters +270 W ("charging"), BMS +240 W (a discharge)
 * - 10:00 charging: inverters +2,000 W, BMS −1,950 W
 * - 11:00 discharging: inverters −1,500 W, BMS +1,520 W
 * - 12:00 a reading without a BMS value: inverters +500 W
 */
const DAY_READINGS = (day: string) => [
  {
    at: at(day, 2, 0),
    metrics: {
      pv_power_w: 0,
      load_power_w: 230,
      battery_power_w: 270,
      battery_bms_power_w: 240,
    },
  },
  {
    at: at(day, 2, 30),
    metrics: {
      pv_power_w: 0,
      load_power_w: 230,
      battery_power_w: 270,
      battery_bms_power_w: 240,
    },
  },
  {
    at: at(day, 10, 0),
    metrics: {
      pv_power_w: 3000,
      load_power_w: 900,
      battery_power_w: 2000,
      battery_bms_power_w: -1950,
    },
  },
  {
    at: at(day, 11, 0),
    metrics: {
      pv_power_w: 0,
      load_power_w: 1500,
      battery_power_w: -1500,
      battery_bms_power_w: 1520,
    },
  },
  {
    at: at(day, 12, 0),
    metrics: { pv_power_w: 1000, load_power_w: 500, battery_power_w: 500 },
  },
];
/** kWh of that day per source (+ = charging). */
const INVERTER_KWH = { batteryPositiveKwh: 2.77, batteryNegativeKwh: 1.5 };
const BMS_KWH = { batteryPositiveKwh: 1.95, batteryNegativeKwh: 1.76 };
const SAME_PV_LOAD = { pvKwh: 4, loadKwh: 3.13 };

describe('admin setting', () => {
  it('defaults to INVERTER, validates BMS, and clears back to the default', async () => {
    const s = await site();
    const before = await prisma.site.findUnique({ where: { id: s.p.site.id } });
    expect(before?.batterySource ?? null).toBeNull();

    expect((await s.patch({ batterySource: 'BMS' })).status).toBe(400); // no sign
    expect((await s.patch({ bmsPowerPositive: 'DISCHARGING' })).status).toBe(
      400,
    ); // sign alone
    expect(
      (
        await s.patch({
          batterySource: 'INVERTER',
          bmsPowerPositive: 'CHARGING',
        })
      ).status,
    ).toBe(400);
    expect((await s.patch({ batterySource: 'SOLAR' })).status).toBe(400);

    const ok = await s.patch({
      batterySource: 'BMS',
      bmsPowerPositive: 'DISCHARGING',
    });
    expect(ok.status).toBe(200);
    expect(ok.data.data).toMatchObject({
      batterySource: 'BMS',
      bmsPowerPositive: 'DISCHARGING',
    });

    const back = await s.patch({ batterySource: null });
    expect(back.status).toBe(200);
    expect(back.data.data).toMatchObject({
      batterySource: null,
      bmsPowerPositive: null,
    });

    // Changing other fields leaves the battery source alone.
    await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
    await s.patch({ timezone: 'Europe/Paris' });
    expect(
      await prisma.site.findUnique({
        where: { id: s.p.site.id },
        select: { batterySource: true, bmsPowerPositive: true },
      }),
    ).toEqual({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
  });

  it('refuses BMS for a site whose readings carry no BMS power', async () => {
    const s = await site({ bmsMetric: false });
    const r = await s.patch({
      batterySource: 'BMS',
      bmsPowerPositive: 'DISCHARGING',
    });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.data)).toMatch(/battery_bms_power_w/);
  });

  it('only admins can change it', async () => {
    const s = await site();
    const r = await call(t.api, 'PATCH', `/admin/sites/${s.p.site.id}`, {
      token: s.owner.token,
      body: { batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' },
    });
    expect([401, 403]).toContain(r.status);
  });
});

describe('energy history per site', () => {
  it('two sites with identical readings: default (inverter) vs BMS, incl. standby and missing BMS values', async () => {
    const day = localDay(new Date(Date.now() - 6 * 24 * H), TZ);
    const a = await site();
    const b = await site();
    await a.samples(DAY_READINGS(day));
    await b.samples(DAY_READINGS(day));
    expect(
      (await b.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' }))
        .status,
    ).toBe(200);

    const ra = await a.get('/energy?range=30d');
    const rb = await b.get('/energy?range=30d');
    expect(ra.status).toBe(200);
    expect(ra.data.data.sources.battery).toBe('battery_power_w');
    expect(ra.data.data.batterySource).toEqual({ source: 'INVERTER' });
    expect(rb.data.data.sources.battery).toBe('battery_bms_power_w');
    expect(rb.data.data.batterySource).toEqual({
      source: 'BMS',
      bmsPositive: 'DISCHARGING',
    });

    expect(bucket(ra, day)).toMatchObject({ ...INVERTER_KWH, ...SAME_PV_LOAD });
    expect(bucket(rb, day)).toMatchObject({ ...BMS_KWH, ...SAME_PV_LOAD });
  });

  it('switching the source recomputes cached days in place from the unchanged readings, and back', async () => {
    const day = localDay(new Date(Date.now() - 6 * 24 * H), TZ);
    const s = await site();
    await s.samples(DAY_READINGS(day));
    const readingsBefore = await prisma.solarSample.findMany({
      where: { siteId: s.p.site.id },
      orderBy: { ts: 'asc' },
      select: { id: true, metrics: true },
    });
    const row = () =>
      prisma.solarEnergyDay.findMany({ where: { siteId: s.p.site.id, day } });

    expect(bucket(await s.get('/energy?range=30d'), day)).toMatchObject(
      INVERTER_KWH,
    );
    const cached = await row();
    expect(cached).toHaveLength(1);
    expect(cached[0].values).toMatchObject({
      method: ENERGY_METHOD,
      battery: 'INVERTER',
    });

    await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
    expect(bucket(await s.get('/energy?range=30d'), day)).toMatchObject(
      BMS_KWH,
    );
    const replaced = await row();
    expect(replaced).toHaveLength(1); // same unique row, replaced
    expect(replaced[0].id).toBe(cached[0].id);
    expect(replaced[0].values).toMatchObject({ battery: 'BMS:+DISCHARGING' });

    await s.patch({ batterySource: null });
    expect(bucket(await s.get('/energy?range=30d'), day)).toMatchObject(
      INVERTER_KWH,
    );
    expect((await row())[0].values).toMatchObject({ battery: 'INVERTER' });

    // Readings were only read.
    expect(
      await prisma.solarSample.findMany({
        where: { siteId: s.p.site.id },
        orderBy: { ts: 'asc' },
        select: { id: true, metrics: true },
      }),
    ).toEqual(readingsBefore);
  });

  it('days cached before the setting existed stay served from the cache on default sites', async () => {
    const day = localDay(new Date(Date.now() - 9 * 24 * H), TZ);
    const s = await site();
    await s.samples(DAY_READINGS(day));
    // A day cached by PR #29's code: method 2, no battery key. Marker values
    // that the readings could not produce prove it is served unchanged.
    await prisma.solarEnergyDay.create({
      data: {
        siteId: s.p.site.id,
        timezone: TZ,
        day,
        start: localMidnight(day, TZ),
        values: {
          pvWh: 7777,
          pvHours: 1,
          loadWh: 0,
          loadHours: 0,
          gridPositiveWh: 0,
          gridNegativeWh: 0,
          gridHours: 0,
          batteryPositiveWh: 1234,
          batteryNegativeWh: 0,
          batteryHours: 1,
          method: ENERGY_METHOD,
        },
      },
    });
    expect(bucket(await s.get('/energy?range=30d'), day)).toMatchObject({
      pvKwh: 7.777,
      batteryPositiveKwh: 1.234,
    });
    // The same old row on a BMS site is recomputed from the readings.
    await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
    expect(bucket(await s.get('/energy?range=30d'), day)).toMatchObject({
      ...BMS_KWH,
      ...SAME_PV_LOAD,
    });
  });
});

type Bucket = Record<string, number | null | string | boolean> & {
  key: string;
};
const buckets = (r: { data: { data: { buckets: Bucket[] } } }) =>
  r.data.data.buckets;
/** Sum of a kWh field over the buckets that have it (null stays out). */
const total = (bs: Bucket[], k: string) =>
  Math.round(
    bs.reduce(
      (a, b) => a + (typeof b[k] === 'number' ? (b[k] as number) : 0),
      0,
    ) * 1000,
  ) / 1000;

/**
 * A day from before the BMS value was stored: the inverters' battery power
 * only (like Solarblick before 20 Oct). 2 hours with readings.
 */
const INVERTER_ONLY_READINGS = (day: string) => [
  {
    at: at(day, 10, 0),
    metrics: { pv_power_w: 2000, load_power_w: 500, battery_power_w: 1000 },
  },
  {
    at: at(day, 11, 0),
    metrics: { pv_power_w: 0, load_power_w: 800, battery_power_w: -600 },
  },
];

describe('battery data completeness (BMS value stored only from some date)', () => {
  const dayOld = localDay(new Date(Date.now() - 10 * 24 * H), TZ);
  const dayNew = localDay(new Date(Date.now() - 6 * 24 * H), TZ);
  const containing = (bs: Bucket[], day: string) =>
    bs.find((b) => day.startsWith(b.key)) as Bucket;

  it('30 days: before the BMS start battery energy is missing (not inverter values) and reported as such', async () => {
    const s = await site();
    await s.samples([
      ...INVERTER_ONLY_READINGS(dayOld),
      ...DAY_READINGS(dayNew),
    ]);

    const inv = await s.get('/energy?range=30d');
    expect(inv.data.data).not.toHaveProperty('batteryDataFrom');
    const invOld = bucket(inv, dayOld);
    expect(invOld).toMatchObject({
      batteryPositiveKwh: 1,
      batteryNegativeKwh: 0.6,
      pvKwh: 2,
    });
    // Inverter source: the battery has the same hours as everything else.
    expect(invOld.batteryCompleteness).toBe(invOld.completeness);

    await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
    const bms = await s.get('/energy?range=30d');
    expect(bms.data.data.batteryDataFrom).toBe(at(dayNew, 2).toISOString());
    expect(bms.data.data.firstDataAt).toBe(at(dayOld, 10).toISOString());
    const old = bucket(bms, dayOld);
    expect(old).toMatchObject({
      batteryPositiveKwh: null,
      batteryNegativeKwh: null,
      batteryCompleteness: 0,
      pvKwh: 2, // other metrics unchanged
    });
    expect(old.completeness).toBeGreaterThan(0);
    expect(bucket(bms, dayNew)).toMatchObject(BMS_KWH);
    // Days with neither reading: no battery data, nothing expected yet.
    expect(total(buckets(bms), 'batteryPositiveKwh')).toBe(1.95);
  });

  it.each([
    ['1y', 'month'],
    ['10y', 'year'],
  ])(
    'range %s (%s buckets): totals use only BMS readings; the bucket shows its lower battery completeness',
    async (range) => {
      const s = await site();
      await s.samples([
        ...INVERTER_ONLY_READINGS(dayOld),
        ...DAY_READINGS(dayNew),
      ]);
      const inv = buckets(await s.get(`/energy?range=${range}`));
      expect(total(inv, 'batteryPositiveKwh')).toBe(3.77); // 2.77 + 1
      expect(total(inv, 'batteryNegativeKwh')).toBe(2.1); // 1.5 + 0.6
      expect(total(inv, 'pvKwh')).toBe(6);

      await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
      const r = await s.get(`/energy?range=${range}`);
      const bms = buckets(r);
      expect(total(bms, 'batteryPositiveKwh')).toBe(1.95);
      expect(total(bms, 'batteryNegativeKwh')).toBe(1.76);
      expect(total(bms, 'pvKwh')).toBe(6); // unchanged
      expect(r.data.data.batteryDataFrom).toBe(at(dayNew, 2).toISOString());
      // The bucket holding the old day has PV/load hours the battery lacks.
      const b = containing(bms, dayOld);
      expect(b.batteryCompleteness as number).toBeLessThan(
        b.completeness as number,
      );
      // `completeness` itself is unchanged by the source (max over metrics).
      expect(b.completeness).toBe(containing(inv, dayOld).completeness);
    },
  );

  it('the BMS start is cached and forgotten when older readings are backfilled', async () => {
    const s = await site();
    await s.samples(DAY_READINGS(dayNew));
    await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
    const key = SolarKeys.batteryFrom(s.p.site.id, 'battery_bms_power_w');
    expect((await s.get('/energy?range=30d')).data.data.batteryDataFrom).toBe(
      at(dayNew, 2).toISOString(),
    );
    const r = await redis();
    expect(await r.get(key)).toBe(at(dayNew, 2).toISOString());

    // A backfilled older BMS reading, then the worker's invalidation.
    await s.samples([
      {
        at: at(dayOld, 9),
        metrics: { battery_power_w: 100, battery_bms_power_w: -90 },
      },
    ]);
    await t.app
      .get(SolarEnergyHistoryService)
      .invalidate(s.p.site.id, at(dayOld, 9), at(dayOld, 9));
    expect(await r.get(key)).toBeNull();
    await r.quit();
    expect((await s.get('/energy?range=30d')).data.data.batteryDataFrom).toBe(
      at(dayOld, 9).toISOString(),
    );
  });

  it('BMS site without any BMS reading yet: batteryDataFrom null, battery energy missing', async () => {
    const s = await site();
    await s.samples(INVERTER_ONLY_READINGS(dayOld));
    await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
    const r = await s.get('/energy?range=30d');
    expect(r.data.data.batteryDataFrom).toBeNull();
    expect(bucket(r, dayOld)).toMatchObject({
      batteryPositiveKwh: null,
      batteryCompleteness: 0,
      pvKwh: 2,
    });
  });
});

describe('profile time zone: cached days per zone follow the source', () => {
  it("the viewer's zone and the site's zone have their own cache rows; each is recomputed when viewed", async () => {
    const day = localDay(new Date(Date.now() - 6 * 24 * H), TZ);
    const s = await site();
    await prisma.userInformation.create({
      data: {
        userId: s.owner.user.id,
        firstName: 'T',
        customerTimezone: 'Asia/Kolkata',
      },
    });
    await s.samples(DAY_READINGS(day));
    // Kolkata = Berlin + 4:30 in winter: the two standby readings (02:00 and
    // 02:30 Berlin = 06:30 and 07:00 IST) fall into two local hours there.
    const KOLKATA_INVERTER = {
      batteryPositiveKwh: 3.04, // 270 + 270 + 2,000 + 500
      batteryNegativeKwh: 1.5,
    };
    const KOLKATA_BMS = {
      batteryPositiveKwh: 1.95,
      batteryNegativeKwh: 2, // 240 + 240 + 1,520
    };
    const rows = async () =>
      Object.fromEntries(
        (
          await prisma.solarEnergyDay.findMany({
            where: { siteId: s.p.site.id, day },
          })
        ).map((r) => [
          r.timezone,
          { id: r.id, battery: (r.values as { battery?: string }).battery },
        ]),
      );

    const mine = await s.get('/energy?range=30d');
    expect(mine.data.data.timezone).toBe('Asia/Kolkata');
    expect(bucket(mine, day)).toMatchObject(KOLKATA_INVERTER);
    const site_ = await s.get('/energy?range=30d&tz=site');
    expect(site_.data.data.timezone).toBe(TZ);
    expect(bucket(site_, day)).toMatchObject(INVERTER_KWH);
    const before = await rows();
    expect(before).toMatchObject({
      'Asia/Kolkata': { battery: 'INVERTER' },
      [TZ]: { battery: 'INVERTER' },
    });

    await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
    expect(bucket(await s.get('/energy?range=30d'), day)).toMatchObject(
      KOLKATA_BMS,
    );
    // Only the viewed zone was recomputed so far; the other row is stale
    // (never served: its key no longer matches) until it is viewed.
    expect(await rows()).toMatchObject({
      'Asia/Kolkata': { battery: 'BMS:+DISCHARGING' },
      [TZ]: { battery: 'INVERTER' },
    });
    expect(bucket(await s.get('/energy?range=30d&tz=site'), day)).toMatchObject(
      BMS_KWH,
    );
    const after = await rows();
    expect(after).toEqual({
      'Asia/Kolkata': {
        id: before['Asia/Kolkata'].id,
        battery: 'BMS:+DISCHARGING',
      },
      [TZ]: { id: before[TZ].id, battery: 'BMS:+DISCHARGING' },
    });
  });
});

describe('latest values, charts and live stream', () => {
  it('devices/overview show the converted battery power and keep the inverter value visible', async () => {
    const s = await site();
    const now = Date.now();
    await s.samples([
      {
        at: new Date(now - 60_000),
        metrics: {
          battery_power_w: 270,
          battery_bms_power_w: 240,
          soc_pct: 41,
        },
      },
    ]);
    // The battery bank's latest reading came without the BMS value (F1).
    await prisma.solarSample.create({
      data: {
        siteId: s.p.site.id,
        installationId: s.p.installation.id,
        ingestId: oid(),
        deviceKind: 'BATTERY',
        deviceExternalId: 'battery-bank',
        ts: new Date(now - 60_000),
        metrics: { power_w: 270, soc_pct: 41 },
      },
    });
    for (const [kind, externalId] of [
      ['SYSTEM', 'sys'],
      ['BATTERY', 'battery-bank'],
    ] as const)
      await prisma.solarDevice.create({
        data: {
          siteId: s.p.site.id,
          installationId: s.p.installation.id,
          kind,
          externalId,
        },
      });
    const metricsOf = async (kind: string) =>
      (await s.get('/devices')).data.data.find(
        (d: { kind: string }) => d.kind === kind,
      )?.latest?.metrics;
    const sysOf = () => metricsOf('SYSTEM');
    expect(await sysOf()).toMatchObject({ battery_power_w: 270 });
    expect(await sysOf()).not.toHaveProperty('battery_inverter_power_w');
    expect(await metricsOf('BATTERY')).toMatchObject({ power_w: 270 });

    await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
    expect(await sysOf()).toMatchObject({
      battery_power_w: -240,
      battery_inverter_power_w: 270,
      battery_bms_power_w: 240,
      soc_pct: 41,
    });
    // No BMS value on the bank: its power is missing, not the inverters' 270 W.
    const bank = await metricsOf('BATTERY');
    expect(bank).toEqual({ soc_pct: 41 });
  });

  it('battery power chart reads the BMS series (sign converted, min/max swapped)', async () => {
    const s = await site();
    // Both readings inside one clock hour, so they share one hourly bucket.
    const base = Math.floor(Date.now() / H) * H - 2 * H + 60_000;
    await s.samples([
      {
        at: new Date(base),
        metrics: { battery_power_w: 2000, battery_bms_power_w: -1950 },
      },
      {
        at: new Date(base + 60_000),
        metrics: { battery_power_w: 270, battery_bms_power_w: 240 },
      },
    ]);
    const q = `/history?metric=battery_power_w&kind=SYSTEM&from=${new Date(
      base - H,
    ).toISOString()}&bucketSeconds=3600`;
    const pts = async () => (await s.get(q)).data.data.series[0].points[0];
    expect(await pts()).toMatchObject({ min: 270, max: 2000 });
    await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
    const p = await pts();
    expect(p).toMatchObject({ min: -240, max: 1950, n: 2 });
    expect(p.avg).toBeCloseTo((1950 - 240) / 2, 6);
  });

  it("live stream frames carry the site's battery source", async () => {
    const s = await site();
    await s.patch({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' });
    const r = await redis();
    await r.hSet(
      SolarKeys.live(s.p.site.id, s.p.installation.id),
      'SYSTEM|sys',
      JSON.stringify({
        kind: 'SYSTEM',
        externalId: 'sys',
        ts: new Date().toISOString(),
        metrics: { battery_power_w: 270, battery_bms_power_w: 240 },
      }),
    );
    await r.quit();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10_000);
    const res = await fetch(`${t.api}/solar/sites/${s.p.site.id}/live`, {
      headers: {
        authorization: `Bearer ${s.owner.token}`,
        accept: 'text/event-stream',
      },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    if (!res.body) throw new Error('live stream has no body');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let snapshot: {
      devices: { kind: string; metrics: Record<string, unknown> }[];
    } | null = null;
    try {
      while (!snapshot) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while (!snapshot && (i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const type = /^event: ?(.*)$/m.exec(block)?.[1] ?? 'message';
          const data = block
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.replace(/^data: ?/, ''))
            .join('\n');
          if (type === 'snapshot' && data) snapshot = JSON.parse(data);
        }
      }
    } finally {
      clearTimeout(timer);
      ac.abort();
    }
    expect(
      snapshot?.devices.find((d) => d.kind === 'SYSTEM')?.metrics,
    ).toMatchObject({
      battery_power_w: -240,
      battery_inverter_power_w: 270,
    });
  });
});
