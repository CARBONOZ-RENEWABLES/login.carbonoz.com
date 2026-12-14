import { absent } from './absent';
import { Injectable } from '@nestjs/common';
import {
  EFactorStatus,
  EPolicyStatus,
  EEmissionTaskStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { Co2EstimateService } from './co2-estimate.service';
import { countryName } from './countries';
import { EXPIRY_WARNING_DAYS } from './discovery/discovery.service';
import { coveredUntil, factorForDay } from './selection';

/**
 * Coverage view (design 7 step 7, 7a "Report"): per country in use, whether
 * estimates are available today and why not, plus the work waiting for admins.
 */
@Injectable()
export class Co2CoverageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly estimate: Co2EstimateService,
  ) {}

  async coverage(now = new Date()) {
    const today = now.toISOString().slice(0, 10);
    const warnBy = new Date(now.getTime() + EXPIRY_WARNING_DAYS * 86400_000)
      .toISOString()
      .slice(0, 10);
    const sites = await this.prisma.site.findMany({
      select: {
        id: true,
        name: true,
        countryCode: true,
        gridRegion: true,
        customerId: true,
      },
    });
    const [policies, factors, openTasks, sources] = await Promise.all([
      this.prisma.emissionCountryPolicy.findMany({
        where: { status: { in: [EPolicyStatus.ACTIVE, EPolicyStatus.DRAFT] } },
      }),
      this.prisma.emissionFactor.findMany({
        where: {
          status: { in: [EFactorStatus.DRAFT, EFactorStatus.VERIFIED] },
          ...absent('supersededAt'),
        },
        select: {
          countryCode: true,
          gridRegion: true,
          basis: true,
          status: true,
          year: true,
          validUntil: true,
          correctsId: true,
          displayPermitted: true,
        },
      }),
      this.prisma.emissionTask.count({
        where: { status: EEmissionTaskStatus.OPEN },
      }),
      this.prisma.emissionSource.findMany({
        select: {
          id: true,
          name: true,
          enabled: true,
          lastOutcome: true,
          lastCheckedAt: true,
          lastError: true,
        },
      }),
    ]);
    const countries = new Set<string>([
      ...sites.map((s) => s.countryCode).filter((c): c is string => !!c),
      ...policies.map((p) => p.countryCode),
      ...factors.map((f) => f.countryCode),
    ]);
    const rows = [];
    for (const c of [...countries].sort()) {
      const active =
        policies.find(
          (p) => p.countryCode === c && p.status === EPolicyStatus.ACTIVE,
        ) ?? null;
      const own = factors.filter((f) => f.countryCode === c);
      const usable = own.filter(
        (f) =>
          f.status === EFactorStatus.VERIFIED &&
          f.displayPermitted &&
          (!active || f.basis === active.basis),
      );
      const regions = active?.regions.length ? active.regions : [null];
      const coverageByRegion = regions.map((region) => {
        const r = usable.filter((f) => (f.gridRegion ?? null) === region);
        const until = active
          ? coveredUntil(r, active.maxCarryForwardYears)
          : null;
        return {
          region,
          latestVerifiedYear: r.length
            ? Math.max(...r.map((f) => f.year))
            : null,
          coveredUntil: until,
          expiring: !!until && until >= today && until <= warnBy,
          expired: !!until && until < today,
        };
      });
      const siteRows = [];
      for (const s of sites.filter((x) => x.countryCode === c)) {
        const ctx = await this.estimate.context(s);
        const day = factorForDay(ctx.site, ctx.policy, today, ctx.sales);
        siteRows.push({
          siteId: s.id,
          name: s.name,
          gridRegion: s.gridRegion,
          availableToday: day.ok,
          reason: 'reason' in day ? day.reason : null,
        });
      }
      rows.push({
        countryCode: c,
        name: countryName(c),
        policy: active && {
          id: active.id,
          basis: active.basis,
          regionRequired: active.regionRequired,
          regions: active.regions,
          maxCarryForwardYears: active.maxCarryForwardYears,
          allowDerived: active.allowDerived,
          allowedNonGovernmentalSources: active.allowedNonGovernmentalSources,
        },
        draftPolicies: policies.filter(
          (p) => p.countryCode === c && p.status === EPolicyStatus.DRAFT,
        ).length,
        draftFactors: own.filter((f) => f.status === EFactorStatus.DRAFT)
          .length,
        // A newer or corrected published value awaits verification (7a step 5).
        pendingCorrections: own.filter(
          (f) => f.status === EFactorStatus.DRAFT && !!f.correctsId,
        ).length,
        verifiedFactors: usable.length,
        verifiedWithoutDisplayPermission: own.filter(
          (f) => f.status === EFactorStatus.VERIFIED && !f.displayPermitted,
        ).length,
        regions: coverageByRegion,
        sites: siteRows,
        sitesUnavailable: siteRows.filter((s) => !s.availableToday).length,
      });
    }
    return {
      today,
      expiryWarningDays: EXPIRY_WARNING_DAYS,
      sitesWithoutCountry: sites.filter((s) => !s.countryCode).length,
      openTasks,
      sources: {
        total: sources.length,
        enabled: sources.filter((s) => s.enabled).length,
        failing: sources.filter(
          (s) =>
            s.enabled &&
            ['blocked', 'error', 'disallowed'].includes(s.lastOutcome ?? ''),
        ),
      },
      countries: rows,
    };
  }
}
