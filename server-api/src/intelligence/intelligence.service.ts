import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  BATTERY_METRICS,
  batterySourceOf,
} from 'src/solar/read/battery-source';
import {
  addDays,
  energyTimeZone,
  localDay,
} from 'src/solar/read/energy-calendar';
import { ENERGY_SOURCES } from 'src/solar/read/solar-energy-history.service';
import { hourSlots } from './feature-view/local-hour';
import { qualityReport } from './feature-view/quality';
import {
  buildSiteHours,
  cadenceSeconds,
  FEATURE_VIEW_VERSION,
  InstallationHourRow,
  SiteHour,
  siteHourPipeline,
  SOC_METRIC,
} from './feature-view/site-hour';

/** Longest range of one request, in local days. */
export const MAX_RANGE_DAYS = 92;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day (2026-02-30 and 2026-13-01 are not). */
const validDay = (d: string) => {
  if (!DAY.test(d)) return false;
  const t = Date.parse(`${d}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
};

/**
 * Site-hour feature view and data-quality report (Learning Charging Engine
 * M1, design/LEARNING-CHARGING-ENGINE-PLAN.md). Read-only: it reads sites,
 * installations and SYSTEM readings and writes nothing (no cache, no Redis).
 */
@Injectable()
export class IntelligenceService {
  constructor(private readonly prisma: PrismaService) {}

  /** Local days [from, to] in the site's zone; default: the last `defaultDays` days up to today. */
  range(
    tz: string,
    now: Date,
    defaultDays: number,
    from?: string,
    to?: string,
  ): { from: string; to: string } {
    if (from !== undefined && !validDay(from))
      throw new BadRequestException('from must be YYYY-MM-DD');
    if (to !== undefined && !validDay(to))
      throw new BadRequestException('to must be YYYY-MM-DD');
    const end = to ?? localDay(now, tz);
    const start = from ?? addDays(end, -(defaultDays - 1));
    if (start > end) throw new BadRequestException('from must not be after to');
    if (addDays(start, MAX_RANGE_DAYS - 1) < end)
      throw new BadRequestException(`At most ${MAX_RANGE_DAYS} days`);
    return { from: start, to: end };
  }

  private async load(siteId: string) {
    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: {
        id: true,
        timezone: true,
        latitude: true,
        longitude: true,
        batterySource: true,
        bmsPowerPositive: true,
      },
    });
    if (!site) throw new NotFoundException('Site not found');
    return site;
  }

  async hours(
    siteId: string,
    q: { from?: string; to?: string },
    now = new Date(),
    defaultDays = 7,
  ) {
    const site = await this.load(siteId);
    const zone = energyTimeZone(site.timezone, null);
    const tz = zone.timezone;
    const { from, to } = this.range(tz, now, defaultDays, q.from, q.to);
    const battery = batterySourceOf(site);
    const slots = hourSlots(from, to, tz, now);

    const [installations, first, rows] = await Promise.all([
      this.prisma.installation.count({
        where: { siteId, lastSeenAt: { not: null } },
      }),
      this.prisma.solarSample.findFirst({
        where: { siteId, deviceKind: ENERGY_SOURCES.device },
        orderBy: { ts: 'asc' },
        select: { ts: true },
      }),
      slots.length
        ? (this.prisma.solarSample.aggregateRaw({
            pipeline: siteHourPipeline(
              siteId,
              tz,
              slots[0].start,
              new Date(slots[slots.length - 1].start.getTime() + 3600_000),
              battery,
            ),
            options: { maxTimeMS: 30_000 },
          }) as unknown as Promise<InstallationHourRow[]>)
        : Promise.resolve([] as InstallationHourRow[]),
    ]);
    const cadence = cadenceSeconds(rows);
    const hours: SiteHour[] = buildSiteHours(slots, rows, {
      installations,
      cadenceSeconds: cadence,
    });

    return {
      site,
      firstDataAt: first?.ts ?? null,
      series: {
        version: FEATURE_VIEW_VERSION,
        siteId,
        timezone: tz,
        /** 'site' or 'default' (UTC: the site has no valid zone). */
        timezoneSource: zone.source,
        from,
        to,
        method: 'hourly-average-power',
        sources: {
          device: ENERGY_SOURCES.device,
          pv: ENERGY_SOURCES.pv,
          load: ENERGY_SOURCES.load,
          grid: ENERGY_SOURCES.grid,
          battery:
            battery.source === 'BMS'
              ? BATTERY_METRICS.SYSTEM.bms
              : ENERGY_SOURCES.battery,
          soc: SOC_METRIC,
        },
        batterySource: battery,
        installations,
        cadenceSeconds: cadence,
        hours,
      },
    };
  }

  async quality(
    siteId: string,
    q: { from?: string; to?: string },
    now = new Date(),
  ) {
    const { site, firstDataAt, series } = await this.hours(siteId, q, now, 30);
    const { hours, ...meta } = series;
    return {
      ...meta,
      report: qualityReport(
        hours,
        {
          latitude: site.latitude,
          longitude: site.longitude,
          timezone: site.timezone,
          timezoneValid: series.timezoneSource === 'site',
          batterySource: site.batterySource,
          installations: series.installations,
        },
        firstDataAt,
      ),
    };
  }
}
