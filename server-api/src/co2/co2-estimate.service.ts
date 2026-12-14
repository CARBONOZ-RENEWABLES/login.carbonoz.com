import { absent } from './absent';
import { Injectable, Logger } from '@nestjs/common';
import {
  EFactorStatus,
  EmissionFactor,
  EPolicyStatus,
  Site,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { BucketCo2, bucketCo2, DayPv } from './estimate';
import {
  PolicyForSelection,
  SalePeriodForSelection,
  siteCandidates,
  SiteSelection,
} from './selection';

export type Co2Site = Pick<Site, 'id'> &
  Partial<Pick<Site, 'countryCode' | 'gridRegion' | 'customerId'>>;

/** What the dashboard shows about a factor (always with its source, design 9). */
export function factorView(f: EmissionFactor) {
  return {
    id: f.id,
    countryCode: f.countryCode,
    gridRegion: f.gridRegion,
    basis: f.basis,
    basisDetail: f.basisDetail,
    gas: f.gas,
    includesUpstream: f.includesUpstream,
    denominator: f.denominator,
    year: f.year,
    month: f.month,
    value: f.value,
    unit: f.unit,
    gPerKwh: f.gPerKwh,
    dataStatus: f.dataStatus,
    origin: f.origin,
    derivation: f.derivation,
    publisher: f.publisher,
    publisherKind: f.publisherKind,
    title: f.title,
    edition: f.edition,
    sourceUrl: f.sourceUrl,
    sourceLocator: f.sourceLocator,
    licence: f.licence,
  };
}

export interface Co2Context {
  site: SiteSelection<EmissionFactor>;
  policy: PolicyForSelection | null;
  sales: SalePeriodForSelection[];
  certificateNote: boolean;
  countryCode: string | null;
  gridRegion: string | null;
  used: Map<string, EmissionFactor>;
}

/**
 * Loads what the CO₂ estimate of one site needs (its ACTIVE country policy,
 * the country's verified factors, verified sale periods) and turns days into
 * bucket estimates. Never looks at another country's factors.
 */
@Injectable()
export class Co2EstimateService {
  private readonly logger = new Logger(Co2EstimateService.name);

  constructor(private readonly prisma: PrismaService) {}

  async context(s: Co2Site): Promise<Co2Context> {
    const site =
      s.countryCode === undefined || s.customerId === undefined
        ? await this.prisma.site.findUnique({
            where: { id: s.id },
            select: {
              id: true,
              countryCode: true,
              gridRegion: true,
              customerId: true,
            },
          })
        : s;
    const country = site?.countryCode ?? null;
    const region = site?.gridRegion ?? null;
    const [policyRow, factors, sales, certificates] = await Promise.all([
      country
        ? this.prisma.emissionCountryPolicy.findFirst({
            where: { countryCode: country, status: EPolicyStatus.ACTIVE },
            orderBy: { activatedAt: 'desc' },
          })
        : null,
      country
        ? this.prisma.emissionFactor.findMany({
            where: { countryCode: country, status: EFactorStatus.VERIFIED },
          })
        : [],
      this.prisma.certificateSalePeriod.findMany({
        where: {
          siteId: s.id,
          verifiedAt: { not: null },
          ...absent('withdrawnAt'),
        },
        select: { periodFrom: true, periodTo: true },
      }),
      this.certificatesPossible(s.id, site?.customerId ?? null),
    ]);
    const policy: PolicyForSelection | null = policyRow
      ? {
          countryCode: policyRow.countryCode,
          basis: policyRow.basis,
          regionRequired: policyRow.regionRequired,
          regions: policyRow.regions,
          maxCarryForwardYears: policyRow.maxCarryForwardYears,
          allowEarlierYears: policyRow.allowEarlierYears,
          allowDerived: policyRow.allowDerived,
          allowedNonGovernmentalSources:
            policyRow.allowedNonGovernmentalSources,
        }
      : null;
    return {
      site: siteCandidates(
        { countryCode: country, gridRegion: region },
        policy,
        factors,
      ),
      policy,
      sales,
      certificateNote: certificates,
      countryCode: country,
      gridRegion: region,
      used: new Map(),
    };
  }

  /**
   * Whether certificates may be issued for this site's generation (design 6a
   * step 4). The platform has no direct site ↔ Redex device link, so this uses
   * the signals it has: a recorded sale period for the site, or a Redex device
   * registration by a member of the site's customer.
   */
  private async certificatesPossible(
    siteId: string,
    customerId: string | null,
  ) {
    // Design 6a: unverified periods have no effect; a verified one shows
    // that certificates exist for this site's generation.
    const recorded = await this.prisma.certificateSalePeriod.count({
      where: { siteId, verifiedAt: { not: null }, ...absent('withdrawnAt') },
    });
    if (recorded) return true;
    if (!customerId) return false;
    const members = await this.prisma.customerMember.findMany({
      where: { customerId },
      select: { userId: true },
    });
    if (!members.length) return false;
    const registered = await this.prisma.redexRegisterDevice.count({
      where: {
        userId: { in: members.map((m) => m.userId) },
        deviceRegistered: true,
      },
    });
    return registered > 0;
  }

  bucket(ctx: Co2Context, days: DayPv[]): BucketCo2 {
    return bucketCo2(days, ctx.site, ctx.policy, ctx.sales, ctx.used);
  }

  /** The response block (design 9), after all buckets were computed. */
  block(ctx: Co2Context, buckets: BucketCo2[], timezone?: string) {
    const factors = [...ctx.used.values()].sort(
      (a, b) => a.year - b.year || (a.month ?? 0) - (b.month ?? 0),
    );
    const any = buckets.some((b) => b.co2AvoidedKg !== null);
    return {
      estimate: true as const,
      available: ctx.site.ok,
      unavailableReason: 'reason' in ctx.site ? ctx.site.reason : null,
      countryCode: ctx.countryCode,
      gridRegion: ctx.gridRegion,
      /** Calendar of the CO₂ days: always the site's (sale periods and factor years are site-local). */
      timezone: timezone ?? null,
      basis: ctx.policy?.basis ?? null,
      gas: factors[0]?.gas ?? null,
      mixedGas: new Set(factors.map((f) => f.gas)).size > 1,
      // Factors of different publishers or methods in one view (e.g. an
      // official year and an Ember year): shown, never hidden (design 3).
      mixedMethod:
        new Set(
          factors.map((f) =>
            [f.publisher, f.gas, f.includesUpstream, f.denominator].join('|'),
          ),
        ).size > 1,
      method: 'measured PV kWh × emission factor of the site’s country',
      certificateNote: ctx.certificateNote,
      hasValues: any,
      factors: factors.map(factorView),
    };
  }
}
