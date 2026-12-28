import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { Prisma, Site } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { RedisService } from 'src/redis/redis.service';
import {
  Co2Context,
  Co2EstimateService,
  Co2Site,
} from 'src/co2/co2-estimate.service';
import { BucketCo2 } from 'src/co2/estimate';
import { SolarKeys } from '../solar.keys';
import {
  BATTERY_METRICS,
  BatterySourceSetting,
  batteryPowerExpr,
  batterySourceKey,
  batterySourceOf,
  INVERTER_SOURCE,
} from './battery-source';
import {
  addDays,
  EnergyRange,
  energyTimeZone,
  localDay,
  localMidnight,
  planRange,
  validAnchor,
} from './energy-calendar';

/**
 * The only metrics energy history uses, all on the SYSTEM device. Their
 * meaning is fixed by the normalizer's aliases; unknown metrics are never
 * interpreted as energy.
 */
export const ENERGY_SOURCES = {
  device: 'SYSTEM',
  pv: 'pv_power_w',
  load: 'load_power_w',
  grid: 'grid_power_w',
  battery: 'battery_power_w',
} as const;

/**
 * Version of the daily calculation, stored with every cached day. A cached day
 * without it (or with another) was computed differently: it is recomputed from
 * the readings and its cached values replaced; readings are never changed.
 * 2 = charge/discharge (grid import/export) split per reading before the
 *     hourly average (1 = average first: opposite flows within an hour cancelled).
 */
export const ENERGY_METHOD = 2;

/**
 * Battery source of a cached day (see battery-source.ts). Days cached before
 * the setting existed carry none and were computed from the inverter value.
 */
const cachedBatteryKey = (v: { battery?: unknown }) =>
  typeof v.battery === 'string' ? v.battery : batterySourceKey(INVERTER_SOURCE);

/** A day is final (cached) once it ended this long ago; the Pi may still backfill before that. */
const SETTLE_MS = 48 * 3600_000;
const HOUR_MS = 3600_000;
/** How long the start of a site's BMS readings is remembered (backfill drops it earlier). */
const BATTERY_FROM_TTL_S = 24 * 3600;
/** …and the fact that there is none yet. */
const BATTERY_FROM_NONE_TTL_S = 15 * 60;

/** Per local day: Wh by signed part, and installation-hours with readings. */
interface DayValues {
  pvWh: number;
  pvHours: number;
  loadWh: number;
  loadHours: number;
  gridPositiveWh: number;
  gridNegativeWh: number;
  gridHours: number;
  batteryPositiveWh: number;
  batteryNegativeWh: number;
  batteryHours: number;
}
const EMPTY: DayValues = {
  pvWh: 0,
  pvHours: 0,
  loadWh: 0,
  loadHours: 0,
  gridPositiveWh: 0,
  gridNegativeWh: 0,
  gridHours: 0,
  batteryPositiveWh: 0,
  batteryNegativeWh: 0,
  batteryHours: 0,
};
const KEYS = Object.keys(EMPTY) as (keyof DayValues)[];

export interface EnergyBucket {
  key: string;
  start: string;
  end: string;
  /** The bucket isn't over yet, or data started inside it. */
  partial: boolean;
  /** Hours of the bucket that lie in the past and after the first reading. */
  expectedHours: number;
  /** Share of expected installation-hours with readings (0–1); null without any expectation. */
  completeness: number | null;
  /**
   * The same share for the battery power alone. Lower than `completeness`
   * when the selected battery reading started later (a BMS value stored only
   * from some date) or is missing in hours other metrics have.
   */
  batteryCompleteness: number | null;
  /** kWh; null = no reading of that metric in the bucket (not zero). */
  pvKwh: number | null;
  loadKwh: number | null;
  /** Energy while grid_power_w > 0 / < 0. Which is import depends on the SolarBMS sign convention. */
  gridPositiveKwh: number | null;
  gridNegativeKwh: number | null;
  /** Energy while battery_power_w > 0 / < 0. Which is charging depends on the sign convention. */
  batteryPositiveKwh: number | null;
  batteryNegativeKwh: number | null;
}

/** Bucket with the CO₂ estimate fields (added when the CO₂ service is available). */
export type EnergyBucketWithCo2 = EnergyBucket & Partial<BucketCo2>;

const kwh = (wh: number, hours: number) =>
  hours > 0 ? Math.round(wh) / 1000 : null;

/**
 * Energy history of a site: daily (30 days), monthly (12 months) or yearly
 * (10 years) totals in the viewer's profile time zone, or the site's.
 *
 * SolarBMS reports power, not energy counters, so energy is integrated: the
 * average power of every installation-hour with readings × 1 h. Hours without
 * readings add nothing and are reported through `completeness`, so gaps
 * never turn into invented energy. Settled days are cached (SolarEnergyDay);
 * months and years are sums of days, which keeps month/year boundaries and
 * DST exact.
 */
@Injectable()
export class SolarEnergyHistoryService {
  private readonly logger = new Logger(SolarEnergyHistoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    // Optional so the energy history works (and is testable) without it.
    @Optional() private readonly co2?: Co2EstimateService,
  ) {}

  /** Current invalidation marker of a site; null when Redis can't be asked (then nothing is cached). */
  private async dirtyMark(siteId: string): Promise<string | null> {
    if (!this.redis.ready) return null;
    try {
      return (await this.redis.get(SolarKeys.energyDirty(siteId))) ?? '';
    } catch {
      return null;
    }
  }

  /** `profileTimeZone`: the viewer's profile zone; it replaces the site's when valid. */
  async history(
    site: Pick<Site, 'id' | 'timezone'> &
      Partial<Pick<Site, 'batterySource' | 'bmsPowerPositive'>> &
      Co2Site,
    range: EnergyRange,
    anchor?: string,
    now = new Date(),
    profileTimeZone?: string | null,
    /** The viewer's profile zone, reported back so the UI can offer it (even when not used). */
    viewerTimeZone?: string | null,
  ) {
    if (anchor !== undefined && !validAnchor(range, anchor))
      throw new BadRequestException(
        range === '30d'
          ? 'anchor must be YYYY-MM-DD'
          : range === '1y'
          ? 'anchor must be YYYY-MM'
          : 'anchor must be YYYY',
      );
    const zone = energyTimeZone(site.timezone, profileTimeZone);
    const tz = zone.timezone;
    const plan = planRange(range, anchor, tz, now);

    const [first, installations] = await Promise.all([
      this.prisma.solarSample.findFirst({
        where: { siteId: site.id, deviceKind: ENERGY_SOURCES.device },
        orderBy: { ts: 'asc' },
        select: { ts: true },
      }),
      this.prisma.installation.count({
        where: { siteId: site.id, lastSeenAt: { not: null } },
      }),
    ]);

    const today = localDay(now, tz);
    const firstDay = first ? localDay(first.ts, tz) : null;
    const needed = firstDay
      ? plan.buckets
          .flatMap((b) => b.days)
          .filter((d) => d >= firstDay && d <= today)
      : [];
    const battery = batterySourceOf(site);
    const [days, batteryFrom, co2] = await Promise.all([
      this.daysOf(site.id, tz, needed, now, battery),
      battery.source === 'BMS'
        ? this.batteryDataFrom(site.id, BATTERY_METRICS.SYSTEM.bms)
        : undefined,
      this.co2Context(site),
    ]);
    const co2Buckets: BucketCo2[] = [];
    // CO₂ days follow the site's calendar (sale periods and factor years are
    // site-local dates), so every viewer sees the same estimate. With another
    // viewing zone, the bucket's dates are read as site-local days. Only
    // sites with an estimate need them (no extra work or cache rows otherwise).
    const siteTz = energyTimeZone(site.timezone, null).timezone;
    const co2Days =
      co2?.site.ok && this.co2 && siteTz !== tz
        ? await this.siteDays(
            site.id,
            siteTz,
            plan.buckets,
            first?.ts,
            now,
            battery,
          )
        : days;

    const buckets: EnergyBucketWithCo2[] = plan.buckets.map((b) => {
      const sum = { ...EMPTY };
      for (const d of b.days) {
        const v = days.get(d);
        if (v) for (const k of KEYS) sum[k] += v[k];
      }
      const from = Math.max(b.start.getTime(), first?.ts.getTime() ?? Infinity);
      const to = Math.min(b.end.getTime(), now.getTime());
      const expectedHours = to > from ? (to - from) / HOUR_MS : 0;
      const maxHours = Math.max(
        sum.pvHours,
        sum.loadHours,
        sum.gridHours,
        sum.batteryHours,
      );
      const share = (hours: number) =>
        expectedHours > 0 && installations > 0
          ? Math.min(
              1,
              Math.round((hours / (expectedHours * installations)) * 1000) /
                1000,
            )
          : null;
      return {
        key: b.key,
        start: b.start.toISOString(),
        end: b.end.toISOString(),
        partial:
          b.end.getTime() > now.getTime() ||
          (!!first && b.start.getTime() < first.ts.getTime()),
        expectedHours: Math.round(expectedHours * 100) / 100,
        completeness: share(maxHours),
        batteryCompleteness: share(sum.batteryHours),
        pvKwh: kwh(sum.pvWh, sum.pvHours),
        loadKwh: kwh(sum.loadWh, sum.loadHours),
        gridPositiveKwh: kwh(sum.gridPositiveWh, sum.gridHours),
        gridNegativeKwh: kwh(sum.gridNegativeWh, sum.gridHours),
        batteryPositiveKwh: kwh(sum.batteryPositiveWh, sum.batteryHours),
        batteryNegativeKwh: kwh(sum.batteryNegativeWh, sum.batteryHours),
        ...this.co2Bucket(co2, b.days, co2Days, co2Buckets),
      };
    });

    return {
      range: plan.range,
      resolution: plan.resolution,
      timezone: tz,
      /** Where `timezone` comes from: the viewer's profile, the site, or UTC (neither set). */
      timezoneSource: zone.source,
      siteTimezone: site.timezone ?? null,
      profileTimezone: viewerTimeZone ?? profileTimeZone ?? null,
      anchor: plan.anchor,
      previousAnchor: plan.previousAnchor,
      nextAnchor: plan.nextAnchor,
      firstDataAt: first?.ts.toISOString() ?? null,
      installations,
      // `battery`: the stored metric the battery energy comes from (the BMS
      // reading when the site uses it; converted to + = charging).
      sources: {
        ...ENERGY_SOURCES,
        battery:
          battery.source === 'BMS'
            ? BATTERY_METRICS.SYSTEM.bms
            : ENERGY_SOURCES.battery,
      },
      batterySource: battery,
      // BMS source only: when the BMS reading starts (null = not yet). Battery
      // energy before it is missing, never taken from the inverters; see the
      // buckets' `batteryCompleteness`. Inverter-sourced battery data starts
      // with the readings (`firstDataAt`).
      ...(batteryFrom !== undefined && {
        batteryDataFrom: batteryFrom?.toISOString() ?? null,
      }),
      method: 'hourly-average-power',
      buckets,
      // Estimated CO₂ avoided (design/CO2-TRACKING-DESIGN.md): an estimate,
      // never a measurement; absent when the CO₂ service is not available.
      ...(co2 && this.co2 && { co2: this.co2.block(co2, co2Buckets, siteTz) }),
    };
  }

  /** Days of the buckets' dates in the site's own calendar (for CO₂ when the view uses another zone). */
  private siteDays(
    siteId: string,
    siteTz: string,
    buckets: { days: string[] }[],
    first: Date | undefined,
    now: Date,
    battery: BatterySourceSetting,
  ) {
    const firstDay = first ? localDay(first, siteTz) : null;
    const today = localDay(now, siteTz);
    const needed = firstDay
      ? buckets
          .flatMap((b) => b.days)
          .filter((d) => d >= firstDay && d <= today)
      : [];
    return this.daysOf(siteId, siteTz, needed, now, battery);
  }

  /** CO₂ context of the site; a failure leaves the energy history intact (no co2 block). */
  private async co2Context(site: Co2Site): Promise<Co2Context | null> {
    if (!this.co2) return null;
    try {
      return await this.co2.context(site);
    } catch (e) {
      this.logger.warn(`CO₂ estimate unavailable: ${(e as Error).message}`);
      return null;
    }
  }

  private co2Bucket(
    ctx: Co2Context | null,
    bucketDays: string[],
    days: Map<string, DayValues>,
    out: BucketCo2[],
  ): Partial<BucketCo2> {
    if (!ctx || !this.co2) return {};
    const b = this.co2.bucket(
      ctx,
      bucketDays.map((day) => {
        const v = days.get(day);
        return { day, pvWh: v?.pvWh ?? 0, pvHours: v?.pvHours ?? 0 };
      }),
    );
    out.push(b);
    return b;
  }

  /**
   * First SYSTEM reading of the site that carries `metric`. Remembered in
   * Redis; `invalidate()` forgets it when older readings arrive. Errors and
   * timeouts give null (unknown) rather than failing the history.
   */
  private async batteryDataFrom(
    siteId: string,
    metric: string,
  ): Promise<Date | null> {
    const key = SolarKeys.batteryFrom(siteId, metric);
    if (this.redis.ready) {
      const v = await this.redis.get(key).catch(() => null);
      if (v === 'none') return null;
      if (v && !Number.isNaN(Date.parse(v))) return new Date(v);
    }
    try {
      const rows = (await this.prisma.solarSample.aggregateRaw({
        pipeline: [
          {
            $match: {
              siteId: { $oid: siteId },
              deviceKind: ENERGY_SOURCES.device,
              [`metrics.${metric}`]: { $type: 'number' },
            },
          },
          { $sort: { ts: 1 } },
          { $limit: 1 },
          { $project: { _id: 0, ts: 1 } },
        ],
        options: { maxTimeMS: 10_000 },
      })) as unknown as Array<{ ts: { $date: string } | string }>;
      const raw = rows[0]?.ts;
      const ts = raw
        ? new Date(typeof raw === 'string' ? raw : raw.$date)
        : null;
      if (this.redis.ready)
        await this.redis
          .set(
            key,
            ts ? ts.toISOString() : 'none',
            ts ? BATTERY_FROM_TTL_S : BATTERY_FROM_NONE_TTL_S,
          )
          .catch(() => undefined);
      return ts;
    } catch (e) {
      this.logger.debug(`Battery data start unknown: ${(e as Error).message}`);
      return null;
    }
  }

  /** Values of the given local days: settled ones from the cache, the rest computed. */
  private async daysOf(
    siteId: string,
    tz: string,
    needed: string[],
    now: Date,
    battery: BatterySourceSetting = INVERTER_SOURCE,
  ): Promise<Map<string, DayValues>> {
    const out = new Map<string, DayValues>();
    if (!needed.length) return out;
    const batteryKey = batterySourceKey(battery);
    const cached = await this.prisma.solarEnergyDay.findMany({
      where: {
        siteId,
        timezone: tz,
        day: { gte: needed[0], lte: needed[needed.length - 1] },
      },
      select: { day: true, values: true },
    });
    // Days cached by another calculation method, or from another battery
    // source (the site's setting changed), are recomputed (below) and their
    // cached values replaced; the readings themselves are only read.
    const stale = new Set<string>();
    for (const c of cached) {
      const { method, battery, ...v } = (c.values ??
        {}) as unknown as DayValues & {
        method?: number;
        battery?: unknown;
      };
      if (
        method === ENERGY_METHOD &&
        cachedBatteryKey({ battery }) === batteryKey
      )
        out.set(c.day, { ...EMPTY, ...v });
      else stale.add(c.day);
    }

    // Recomputed: days not cached, and days cached by another method. Stale
    // days are never put in `out` above; they are listed explicitly anyway so
    // the recomputation can't depend on that.
    const recompute = needed.filter((d) => stale.has(d) || !out.has(d));
    if (!recompute.length) return out;
    const markBefore = await this.dirtyMark(siteId);
    const computed = await this.compute(siteId, tz, recompute, battery);
    const settleBefore = now.getTime() - SETTLE_MS;
    const settled: Prisma.SolarEnergyDayCreateManyInput[] = [];
    for (const d of recompute) {
      const v = computed.get(d) ?? { ...EMPTY };
      out.set(d, v);
      if (localMidnight(addDays(d, 1), tz).getTime() <= settleBefore)
        settled.push({
          siteId,
          timezone: tz,
          day: d,
          start: localMidnight(d, tz),
          values: {
            ...v,
            method: ENERGY_METHOD,
            battery: batteryKey,
          } as unknown as Prisma.InputJsonValue,
        });
    }
    if (settled.length && markBefore !== null) {
      // A concurrent request may have cached the same days; the unique index decides.
      const fresh = settled.filter((r) => !stale.has(r.day));
      if (fresh.length)
        await this.prisma.solarEnergyDay
          .createMany({ data: fresh })
          .catch((e) =>
            this.logger.debug(`Energy day cache write skipped: ${e.message}`),
          );
      for (const r of settled.filter((x) => stale.has(x.day)))
        await this.prisma.solarEnergyDay
          .update({
            where: {
              siteId_timezone_day: { siteId, timezone: tz, day: r.day },
            },
            data: { values: r.values, start: r.start, computedAt: new Date() },
          })
          .catch((e) =>
            this.logger.debug(`Energy day cache update skipped: ${e.message}`),
          );
      // The worker marks, then deletes. If it marked while we computed, our
      // rows may miss its readings: remove them (its delete may have run first).
      if ((await this.dirtyMark(siteId)) !== markBefore)
        await this.prisma.solarEnergyDay.deleteMany({
          where: {
            siteId,
            timezone: tz,
            day: { in: settled.map((r) => r.day) },
          },
        });
    }
    return out;
  }

  /** Integrates SYSTEM power per local day for contiguous runs of `days`. */
  private async compute(
    siteId: string,
    tz: string,
    days: string[],
    battery: BatterySourceSetting,
  ): Promise<Map<string, DayValues>> {
    const runs: string[][] = [];
    for (const d of days) {
      const run = runs[runs.length - 1];
      if (run && addDays(run[run.length - 1], 1) === d) run.push(d);
      else runs.push([d]);
    }
    const out = new Map<string, DayValues>();
    for (const run of runs) {
      const from = localMidnight(run[0], tz);
      const to = localMidnight(addDays(run[run.length - 1], 1), tz);
      const rows = (await this.prisma.solarSample.aggregateRaw({
        pipeline: energyDayPipeline(siteId, tz, from, to, battery),
        options: { maxTimeMS: 30_000 },
      })) as unknown as Array<{ _id: string } & DayValues>;
      for (const { _id, ...v } of rows) out.set(_id, { ...EMPTY, ...v });
    }
    return out;
  }

  /**
   * Drops cached days a newly stored reading may change (backfill, reprocess).
   * Called by the worker for SYSTEM samples older than the settle window.
   */
  async invalidate(siteId: string, from: Date, to: Date) {
    // Mark first, delete second: see the cache-write guard in daysOf().
    await this.redis
      .set(
        SolarKeys.energyDirty(siteId),
        randomBytes(8).toString('hex'),
        7 * 24 * 3600,
      )
      .catch(() => undefined);
    // Older readings may move the start of the BMS reading earlier.
    await this.redis
      .del(SolarKeys.batteryFrom(siteId, BATTERY_METRICS.SYSTEM.bms))
      .catch(() => undefined);
    await this.prisma.solarEnergyDay.deleteMany({
      where: {
        siteId,
        // A local day starts at most ~26 h before any instant inside it.
        start: {
          gte: new Date(from.getTime() - 26 * HOUR_MS),
          lte: to,
        },
      },
    });
  }
}

/**
 * Daily Wh per signed part from SYSTEM power readings in [from, to), grouped
 * by the site's local day. Exported for validation against raw readings.
 *
 * Per installation-hour, the average power × 1 h = Wh. Signed metrics
 * (grid, battery) are split into their positive and negative part **per
 * reading, before averaging**: a battery that charges and discharges within
 * the same hour reports both flows. (Averaging first let them cancel and
 * under-reported both, by ~5 kWh a day on a site cycling within hours.)
 * $avg ignores readings without the metric, so a missing value is never 0,
 * and repeated or duplicated readings don't inflate the result. Hours without
 * readings add nothing (see `completeness`).
 *
 * `battery`: the site's battery source. INVERTER (default) reads
 * `battery_power_w` exactly as before; BMS reads the BMS reading converted to
 * + = charging, and a reading without it counts as missing battery data.
 */
export function energyDayPipeline(
  siteId: string,
  tz: string,
  from: Date,
  to: Date,
  battery: BatterySourceSetting = INVERTER_SOURCE,
): Prisma.InputJsonObject[] {
  const num = (f: string) => ({ $isNumber: f });
  const part = (f: string, sign: 1 | -1) => ({
    $cond: [
      num(f),
      { $max: [sign === 1 ? f : { $multiply: [f, -1] }, 0] },
      null,
    ],
  });
  const has = (f: string) => ({ $ne: [f, null] });
  const hours = (f: string) => ({ $cond: [has(f), 1, 0] });
  const wh = (f: string) => ({ $ifNull: [f, 0] });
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
        // The site's local hour with its UTC offset ("2026-10-25T02+0100"):
        // never straddles local midnight, also in +05:30 / +05:45 zones,
        // and the repeated hour of a DST fall-back stays two hours.
        h: {
          $dateToString: {
            format: '%Y-%m-%dT%H%z',
            date: '$ts',
            timezone: tz,
          },
        },
        pv: `$metrics.${ENERGY_SOURCES.pv}`,
        load: `$metrics.${ENERGY_SOURCES.load}`,
        grid: `$metrics.${ENERGY_SOURCES.grid}`,
        bat: batteryPowerExpr(battery) as Prisma.InputJsonValue,
      },
    },
    {
      $group: {
        _id: { i: '$i', h: '$h' },
        // Never negative in practice: averaged as before (method 1), then clipped at 0.
        pv: { $avg: '$pv' },
        load: { $avg: '$load' },
        gridPos: { $avg: part('$grid', 1) },
        gridNeg: { $avg: part('$grid', -1) },
        batPos: { $avg: part('$bat', 1) },
        batNeg: { $avg: part('$bat', -1) },
      },
    },
    // …× 1 h = Wh, summed per local day of the site.
    {
      $group: {
        _id: { $substrBytes: ['$_id.h', 0, 10] },
        pvWh: { $sum: { $max: [wh('$pv'), 0] } },
        pvHours: { $sum: hours('$pv') },
        loadWh: { $sum: { $max: [wh('$load'), 0] } },
        loadHours: { $sum: hours('$load') },
        gridPositiveWh: { $sum: wh('$gridPos') },
        gridNegativeWh: { $sum: wh('$gridNeg') },
        gridHours: { $sum: hours('$gridPos') },
        batteryPositiveWh: { $sum: wh('$batPos') },
        batteryNegativeWh: { $sum: wh('$batNeg') },
        batteryHours: { $sum: hours('$batPos') },
      },
    },
  ];
}

export const ENERGY_SETTLE_MS = SETTLE_MS;
