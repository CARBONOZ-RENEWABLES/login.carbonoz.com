import { absent } from '../absent';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import {
  EFactorOrigin,
  EFactorStatus,
  EmissionSource,
  EPolicyStatus,
  EPublisherKind,
  ESourceAccess,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { RedisService } from 'src/redis/redis.service';
import { Co2NotifyService } from '../co2-notify.service';
import { countryName } from '../countries';
import { allowLoopback } from '../emission-source.service';
import { coveredUntil } from '../selection';
import { toGramsPerKwh } from '../units';
import {
  DatasetFormat,
  DatasetMapping,
  extractRows,
  ImportedRow,
} from './mapping';
import { fetchWatched, RobotsRules } from './fetcher';

export const DISCOVERY_ACTOR = 'discovery';
const LOCK_KEY = 'co2:discovery:lock';
const LOCK_MS = 30 * 60_000;
/** Warn this many days before a country's newest factor stops covering new days. */
export const EXPIRY_WARNING_DAYS = 60;

export interface SourceRunResult {
  sourceId: string;
  outcome: string;
  draftsCreated: number;
  correctionsCreated: number;
  tasksCreated: number;
  policiesProposed: number;
  skipped: number;
  note?: string;
}

const periodKey = (r: {
  countryCode: string;
  gridRegion: string | null;
  year: number;
  month: number | null;
}) => `${r.countryCode}|${r.gridRegion ?? ''}|${r.year}|${r.month ?? ''}`;

/**
 * Automatic coverage and factor discovery (design 7a).
 *
 * Daily: checks enabled, approved sources that are due; one instance at a
 * time (Redis lock). Watch-only sources raise an admin task when their page
 * or file changes. Dataset sources are read with their stored mapping and
 * produce DRAFT factors (or DRAFT corrections of verified ones) only; nothing
 * is verified, licensed for display or activated here. Countries that get
 * drafts but have no policy get a DRAFT policy proposal. Then expiry
 * warnings are raised for countries whose newest factor ages out soon.
 */
@Injectable()
export class DiscoveryService {
  private readonly logger = new Logger(DiscoveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly notify: Co2NotifyService,
    private readonly config: ConfigService,
  ) {}

  private get scheduleEnabled() {
    return this.config.get('EMISSION_DISCOVERY_SCHEDULE') !== 'false';
  }

  // 04:20 UTC daily, away from the energy-day settling and the monthly Redex job.
  @Cron('20 4 * * *', { name: 'co2-discovery', timeZone: 'UTC' })
  async scheduled() {
    if (!this.scheduleEnabled) return;
    try {
      await this.runDue();
      await this.checkExpiry();
    } catch (e) {
      this.logger.error(`Discovery run failed: ${(e as Error).message}`);
    }
  }

  /** Runs `fn` under the cluster-wide lock; null when another instance holds it. */
  private async locked<T>(fn: () => Promise<T>): Promise<T | null> {
    if (!this.redis.ready) {
      this.logger.warn(
        'Redis unavailable: discovery skipped (the lock cannot be taken)',
      );
      return null;
    }
    const token = randomBytes(8).toString('hex');
    if (!(await this.redis.setIfAbsentMs(LOCK_KEY, token, LOCK_MS)))
      return null;
    try {
      return await fn();
    } finally {
      if ((await this.redis.get(LOCK_KEY).catch(() => null)) === token)
        await this.redis.del(LOCK_KEY).catch(() => undefined);
    }
  }

  /** All enabled sources whose interval has passed. */
  async runDue(now = new Date()): Promise<SourceRunResult[] | null> {
    return this.locked(async () => {
      const sources = await this.prisma.emissionSource.findMany({
        where: { enabled: true },
      });
      const robots = new Map<string, RobotsRules | 'unreachable'>();
      const out: SourceRunResult[] = [];
      for (const s of sources) {
        const due =
          !s.lastCheckedAt ||
          now.getTime() - s.lastCheckedAt.getTime() >=
            s.checkEveryHours * 3600_000 - 60_000;
        if (!due || !this.usable(s)) continue;
        out.push(await this.runSource(s, robots));
      }
      return out;
    });
  }

  /** Admin "check now" for one source; same rules, same lock. */
  async runOne(sourceId: string): Promise<SourceRunResult | null> {
    return this.locked(async () => {
      const s = await this.prisma.emissionSource.findUnique({
        where: { id: sourceId },
      });
      if (!s || !this.usable(s))
        return {
          sourceId,
          outcome: 'not-enabled',
          draftsCreated: 0,
          correctionsCreated: 0,
          tasksCreated: 0,
          policiesProposed: 0,
          skipped: 0,
          note: 'Only enabled sources with a licence review and two approvals are checked',
        };
      return this.runSource(s, new Map());
    });
  }

  /** Defence in depth: enabled is not enough without the review and two approvals. */
  private usable(s: EmissionSource) {
    return (
      s.enabled && !!s.licenceReviewedAt && new Set(s.approvedBy).size >= 2
    );
  }

  private async runSource(
    s: EmissionSource,
    robotsCache: Map<string, RobotsRules | 'unreachable'>,
  ): Promise<SourceRunResult> {
    const result: SourceRunResult = {
      sourceId: s.id,
      outcome: 'unchanged',
      draftsCreated: 0,
      correctionsCreated: 0,
      tasksCreated: 0,
      policiesProposed: 0,
      skipped: 0,
    };
    const outcomes: string[] = [];
    for (const url of s.watchUrls) {
      const last = await this.prisma.emissionSourceCheck.findFirst({
        // A failed import is retried: error rows and checks made with an
        // older configuration are not "the last version we have".
        where: {
          sourceId: s.id,
          url,
          sha256: { not: null },
          outcome: { not: 'error' },
          ...(s.configChangedAt && { checkedAt: { gt: s.configChangedAt } }),
        },
        orderBy: { checkedAt: 'desc' },
      });
      const res = await fetchWatched(url, {
        etag: last?.etag,
        lastModified: last?.lastModified,
        allowLoopback: allowLoopback(this.config),
        robotsCache,
      });
      const check = {
        sourceId: s.id,
        url,
        httpStatus: 'status' in res ? res.status ?? null : null,
      };
      if (res.kind !== 'ok') {
        const outcome = res.kind;
        const note = 'note' in res ? res.note : undefined;
        await this.prisma.emissionSourceCheck.create({
          data: {
            ...check,
            outcome,
            note,
            // 304: keep the last fingerprint for the next conditional request.
            ...(res.kind === 'unchanged' &&
              last && {
                etag: last.etag,
                lastModified: last.lastModified,
                sha256: last.sha256,
              }),
          },
        });
        outcomes.push(outcome);
        if (outcome === 'blocked' || outcome === 'disallowed') {
          result.tasksCreated += await this.task({
            kind: `source-${outcome}`,
            sourceId: s.id,
            title: `${s.name}: ${
              outcome === 'blocked'
                ? 'access blocked'
                : 'not fetched (robots.txt)'
            }`,
            detail: `${
              note ?? ''
            }\nThe check is not worked around. Read the source manually or contact the publisher (with approval).`,
            url,
            dedupeKey: `${outcome}:${s.id}:${url}`,
          });
        }
        result.note = note;
        continue;
      }
      const changed = !last || last.sha256 !== res.sha256;
      const checkRow = await this.prisma.emissionSourceCheck.create({
        data: {
          ...check,
          etag: res.etag ?? null,
          lastModified: res.lastModified ?? null,
          sha256: res.sha256,
          changed,
          outcome: changed ? 'changed' : 'unchanged',
        },
      });
      if (!changed) {
        outcomes.push('unchanged');
        continue;
      }
      if (s.access === ESourceAccess.WATCH_ONLY) {
        const created = await this.task({
          kind: 'publication-changed',
          sourceId: s.id,
          title: `${s.name} changed: check for a new year or revised values`,
          detail: `The watched ${
            /pdf/i.test(res.contentType) ? 'file' : 'page'
          } changed on ${checkRow.checkedAt
            .toISOString()
            .slice(
              0,
              10,
            )}. Values from PDFs and pages are not read automatically: enter any new value as a draft factor with its table/page reference.`,
          url,
          dedupeKey: `changed:${s.id}:${url}:${res.sha256}`,
        });
        result.tasksCreated += created;
        await this.prisma.emissionSourceCheck.update({
          where: { id: checkRow.id },
          data: { outcome: 'task-created' },
        });
        outcomes.push('task-created');
        continue;
      }
      // DATASET
      try {
        const imported = await this.importDataset(
          s,
          res.body,
          checkRow.id,
          url,
        );
        Object.assign(result, {
          draftsCreated: result.draftsCreated + imported.drafts,
          correctionsCreated: result.correctionsCreated + imported.corrections,
          policiesProposed: result.policiesProposed + imported.policies,
          skipped: result.skipped + imported.skipped,
        });
        await this.prisma.emissionSourceCheck.update({
          where: { id: checkRow.id },
          data: {
            outcome:
              imported.drafts + imported.corrections
                ? 'drafts-created'
                : 'changed',
            draftsCreated: imported.drafts + imported.corrections,
            note: imported.problems.length
              ? imported.problems.slice(0, 5).join(' | ')
              : null,
          },
        });
        if (imported.skipped)
          result.tasksCreated += await this.task({
            kind: 'rows-skipped',
            sourceId: s.id,
            title: `${s.name}: ${imported.skipped} rows could not be read`,
            detail: imported.problems.join('\n'),
            url,
            dedupeKey: `skipped:${s.id}:${res.sha256}`,
          });
        outcomes.push(
          imported.drafts + imported.corrections ? 'drafts-created' : 'changed',
        );
      } catch (e) {
        const note = (e as Error).message.slice(0, 300);
        await this.prisma.emissionSourceCheck.update({
          where: { id: checkRow.id },
          data: { outcome: 'error', note },
        });
        result.tasksCreated += await this.task({
          kind: 'import-failed',
          sourceId: s.id,
          title: `${s.name}: dataset could not be read`,
          detail: `${note}\nCheck the column mapping against the file.`,
          url,
          dedupeKey: `import-failed:${s.id}:${res.sha256}`,
        });
        outcomes.push('error');
        result.note = note;
      }
    }
    const order = [
      'error',
      'blocked',
      'disallowed',
      'drafts-created',
      'task-created',
      'changed',
      'unchanged',
    ];
    result.outcome = order.find((o) => outcomes.includes(o)) ?? 'unchanged';
    await this.prisma.emissionSource.update({
      where: { id: s.id },
      data: {
        lastCheckedAt: new Date(),
        lastOutcome: result.outcome,
        lastError: ['error', 'blocked', 'disallowed'].includes(result.outcome)
          ? result.note ?? null
          : null,
        ...(outcomes.some(
          (o) =>
            o !== 'unchanged' &&
            o !== 'error' &&
            o !== 'blocked' &&
            o !== 'disallowed',
        ) && {
          lastChangedAt: new Date(),
        }),
      },
    });
    if (
      result.draftsCreated +
        result.correctionsCreated +
        result.policiesProposed >
      0
    )
      await this.notify.notify({
        kind: 'drafts-created',
        title: `${s.name}: ${result.draftsCreated} new draft factor(s), ${result.correctionsCreated} correction(s)`,
        body: `Discovery imported values from ${s.name} as drafts.${
          result.policiesProposed
            ? ` ${result.policiesProposed} country policy proposal(s) were created.`
            : ''
        }\nNothing is used until two admins have verified each factor and confirmed its licence, and the country policy is approved by two admins.`,
        link: '/admin/co2?tab=factors',
        dedupeKey: `drafts:${s.id}:${new Date().toISOString().slice(0, 10)}`,
      });
    if (result.outcome === 'blocked' || result.outcome === 'error')
      await this.notify.notify({
        kind: `source-${result.outcome}`,
        title: `${s.name}: ${
          result.outcome === 'blocked' ? 'access blocked' : 'check failed'
        }`,
        body: result.note ?? '',
        link: '/admin/co2?tab=sources',
        dedupeKey: `source-${result.outcome}:${s.id}:${new Date()
          .toISOString()
          .slice(0, 10)}`,
      });
    return result;
  }

  private async task(t: {
    kind: string;
    sourceId?: string;
    countryCode?: string;
    title: string;
    detail?: string;
    url?: string;
    dedupeKey: string;
  }): Promise<number> {
    try {
      await this.prisma.emissionTask.create({ data: t });
      return 1;
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') return 0;
      throw e;
    }
  }

  /** Import scope (design 7a "Scope of imports"): countries and years worth drafting. */
  private async scope(s: EmissionSource) {
    const sites = await this.prisma.site.findMany({
      where: { countryCode: { not: null } },
      select: { id: true, countryCode: true },
    });
    const siteCountries = new Set(sites.map((x) => x.countryCode as string));
    let firstYear: number | null = null;
    for (const site of sites) {
      const first = await this.prisma.solarSample.findFirst({
        where: { siteId: site.id },
        orderBy: { ts: 'asc' },
        select: { ts: true },
      });
      if (first)
        firstYear = Math.min(firstYear ?? 9999, first.ts.getUTCFullYear());
    }
    const policies = await this.prisma.emissionCountryPolicy.findMany({
      where: { status: EPolicyStatus.ACTIVE },
    });
    const official = await this.prisma.emissionFactor.findMany({
      where: {
        status: EFactorStatus.VERIFIED,
        ...absent('supersededAt'),
        publisherKind: { not: EPublisherKind.NON_GOVERNMENTAL },
      },
      select: { countryCode: true },
    });
    const hasOfficial = new Set(official.map((f) => f.countryCode));
    const sameName = (a: string, b: string) =>
      a.trim().toLowerCase() === b.trim().toLowerCase();
    const listedBy = new Set(
      policies
        .filter((p) =>
          p.allowedNonGovernmentalSources.some((n) => sameName(n, s.publisher)),
        )
        .map((p) => p.countryCode),
    );
    const ngo = s.publisherKind === EPublisherKind.NON_GOVERNMENTAL;
    return {
      firstYear,
      allows: (country: string) => {
        if (!siteCountries.has(country) && !s.countries.includes(country))
          return false;
        if (!ngo) return true;
        return (
          listedBy.has(country) ||
          (siteCountries.has(country) && !hasOfficial.has(country))
        );
      },
    };
  }

  private async importDataset(
    s: EmissionSource,
    body: Buffer,
    checkId: string,
    url: string,
  ) {
    const mapping = s.mapping as unknown as DatasetMapping;
    const { rows, skipped, problems } = extractRows(
      body,
      s.format as DatasetFormat,
      mapping,
    );
    const scope = await this.scope(s);
    const inScope = rows.filter(
      (r) =>
        scope.allows(r.countryCode) &&
        (scope.firstYear === null || r.year >= scope.firstYear),
    );
    // One value per period: a dataset listing a period twice is a problem, not a choice.
    const byKey = new Map<string, ImportedRow>();
    const dup = new Set<string>();
    for (const r of inScope) {
      const k = periodKey(r);
      const prev = byKey.get(k);
      if (prev && prev.value !== r.value) dup.add(k);
      byKey.set(k, r);
    }
    for (const k of dup) {
      byKey.delete(k);
      if (problems.length < 20)
        problems.push(`${k}: listed twice with different values; skipped`);
    }
    const existing = await this.prisma.emissionFactor.findMany({
      where: {
        importedFromSourceId: s.id,
        status: { in: [EFactorStatus.DRAFT, EFactorStatus.VERIFIED] },
        ...absent('supersededAt'),
      },
    });
    const now = new Date();
    let drafts = 0;
    let corrections = 0;
    const draftCountries = new Map<
      string,
      { basis: DatasetMapping['factor']['basis']; regions: Set<string> }
    >();
    for (const r of byKey.values()) {
      let gPerKwh: number;
      try {
        gPerKwh = toGramsPerKwh(r.value, r.unit);
      } catch (e) {
        if (problems.length < 20)
          problems.push(`${r.locator}: ${(e as Error).message}`);
        continue;
      }
      const same = existing.filter(
        (f) =>
          periodKey(f) === periodKey(r) && f.basis === mapping.factor.basis,
      );
      const verified = same.find((f) => f.status === EFactorStatus.VERIFIED);
      const draft = same.find((f) => f.status === EFactorStatus.DRAFT);
      if (draft && draft.gPerKwh === gPerKwh) continue; // already waiting for verification
      if (!draft && verified && verified.gPerKwh === gPerKwh) continue; // unchanged
      if (draft && draft.gPerKwh !== gPerKwh) {
        // The source changed again before anyone verified: the old draft is outdated.
        await this.prisma.emissionFactor.update({
          where: { id: draft.id },
          data: {
            status: EFactorStatus.REJECTED,
            rejectedBy: DISCOVERY_ACTOR,
            rejectedAt: now,
            statusReason: 'Replaced by a newer value from the same source',
          },
        });
        await this.prisma.emissionFactorVerification.deleteMany({
          where: { factorId: draft.id },
        });
      }
      const created = await this.prisma.emissionFactor.create({
        data: {
          countryCode: r.countryCode,
          gridRegion: r.gridRegion,
          basis: mapping.factor.basis,
          basisDetail: mapping.factor.basisDetail ?? null,
          gas: mapping.factor.gas,
          includesUpstream: mapping.factor.includesUpstream,
          denominator: mapping.factor.denominator,
          year: r.year,
          month: r.month,
          value: r.value,
          unit: r.unit,
          gPerKwh,
          dataStatus: mapping.factor.dataStatus,
          origin: EFactorOrigin.PUBLISHED,
          publisher: s.publisher,
          publisherKind: s.publisherKind,
          title: mapping.factor.title,
          edition: mapping.factor.edition ?? null,
          sourceUrl: url,
          sourceLocator: r.locator,
          retrievedAt: now,
          licence: s.licence,
          displayPermitted: false, // set by admins during verification, never automatically
          status: EFactorStatus.DRAFT,
          createdBy: DISCOVERY_ACTOR,
          correctsId: verified?.id ?? null,
          importedFromSourceId: s.id,
          importCheckId: checkId,
          importLocator: r.locator,
          importedValueRaw: r.raw,
        },
      });
      await this.notify.audit(
        'EmissionFactor',
        created.id,
        verified ? 'discover-correction' : 'discover-draft',
        DISCOVERY_ACTOR,
        {
          sourceId: s.id,
          countryCode: r.countryCode,
          year: r.year,
        },
      );
      if (verified) corrections++;
      else drafts++;
      const d = draftCountries.get(r.countryCode) ?? {
        basis: mapping.factor.basis,
        regions: new Set<string>(),
      };
      if (r.gridRegion) d.regions.add(r.gridRegion);
      draftCountries.set(r.countryCode, d);
    }
    const policies = await this.proposePolicies(s, draftCountries);
    return { drafts, corrections, policies, skipped, problems };
  }

  /** A DRAFT policy proposal for countries with new drafts and no policy at all (D11: two admins approve it). */
  private async proposePolicies(
    s: EmissionSource,
    countries: Map<
      string,
      { basis: DatasetMapping['factor']['basis']; regions: Set<string> }
    >,
  ) {
    let n = 0;
    for (const [country, d] of countries) {
      const any = await this.prisma.emissionCountryPolicy.findFirst({
        where: {
          countryCode: country,
          status: { in: [EPolicyStatus.ACTIVE, EPolicyStatus.DRAFT] },
        },
        select: { id: true },
      });
      if (any) continue;
      const regions = [...d.regions].sort();
      const p = await this.prisma.emissionCountryPolicy.create({
        data: {
          countryCode: country,
          basis: d.basis,
          regionRequired: regions.length > 0,
          regions,
          maxCarryForwardYears: 2,
          allowEarlierYears: false,
          allowDerived: false,
          allowedNonGovernmentalSources:
            s.publisherKind === EPublisherKind.NON_GOVERNMENTAL
              ? [s.publisher]
              : [],
          status: EPolicyStatus.DRAFT,
          proposedBy: DISCOVERY_ACTOR,
          proposalNote: `Proposed by discovery after drafts from "${s.name}". Review the basis and regions before approving.`,
        },
      });
      await this.notify.audit(
        'EmissionCountryPolicy',
        p.id,
        'discover-proposal',
        DISCOVERY_ACTOR,
        {
          countryCode: country,
          sourceId: s.id,
        },
      );
      n++;
    }
    return n;
  }

  /**
   * Expiry warnings (design 7a): a country's newest usable factor stops
   * covering new days at the end of its year + carry-forward limit (or at its
   * validUntil). Warn EXPIRY_WARNING_DAYS before.
   */
  async checkExpiry(now = new Date()) {
    const policies = await this.prisma.emissionCountryPolicy.findMany({
      where: { status: EPolicyStatus.ACTIVE },
    });
    const today = now.toISOString().slice(0, 10);
    const warnBy = new Date(now.getTime() + EXPIRY_WARNING_DAYS * 86400_000)
      .toISOString()
      .slice(0, 10);
    let warned = 0;
    for (const p of policies) {
      const factors = await this.prisma.emissionFactor.findMany({
        where: {
          countryCode: p.countryCode,
          basis: p.basis,
          status: EFactorStatus.VERIFIED,
          displayPermitted: true,
          ...absent('supersededAt'),
        },
        select: { year: true, validUntil: true, gridRegion: true },
      });
      const groups = p.regions.length ? p.regions : [null];
      for (const region of groups) {
        const own = factors.filter((f) => (f.gridRegion ?? null) === region);
        const until = coveredUntil(own, p.maxCarryForwardYears);
        if (!until || until > warnBy) continue;
        const where = `${countryName(p.countryCode)}${
          region ? ` (${region})` : ''
        }`;
        const past = until < today;
        if (
          await this.notify.notify({
            kind: past ? 'factor-expired' : 'factor-expiring',
            title: past
              ? `${where}: no factor covers days after ${until}`
              : `${where}: the newest factor covers days only until ${until}`,
            body: past
              ? `CO₂ estimates for ${where} are unavailable for days after ${until}. Add and verify a newer factor.`
              : `After ${until}, CO₂ estimates for ${where} become unavailable unless a newer factor is verified.`,
            link: '/admin/co2?tab=coverage',
            dedupeKey: `expiry:${p.countryCode}:${region ?? ''}:${until}:${
              past ? 'past' : 'soon'
            }`,
          })
        )
          warned++;
      }
    }
    return warned;
  }
}
