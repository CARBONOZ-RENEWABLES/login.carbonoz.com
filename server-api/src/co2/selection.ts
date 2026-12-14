/**
 * Factor selection (design section 8). Pure: the service loads the records,
 * this decides. There is no step that looks outside the site's own country.
 */
import {
  EEmissionBasis,
  EFactorOrigin,
  EFactorStatus,
  EPublisherKind,
} from '@prisma/client';

export type UnavailableReason =
  | 'certificates-sold'
  | 'no-country'
  | 'no-policy'
  | 'no-region'
  | 'no-verified-factor'
  | 'no-factor-for-year';

export interface PolicyForSelection {
  countryCode: string;
  basis: EEmissionBasis;
  regionRequired: boolean;
  regions: string[];
  maxCarryForwardYears: number;
  allowEarlierYears: boolean;
  allowDerived: boolean;
  allowedNonGovernmentalSources: string[];
}

export interface FactorForSelection {
  id: string;
  countryCode: string;
  gridRegion: string | null;
  basis: EEmissionBasis;
  year: number;
  month: number | null;
  gPerKwh: number;
  status: EFactorStatus;
  displayPermitted: boolean;
  supersededAt: Date | null;
  validUntil: Date | null;
  origin: EFactorOrigin;
  publisher: string;
  publisherKind: EPublisherKind;
  verifiedAt: Date | null;
}

export interface SalePeriodForSelection {
  periodFrom: string; // YYYY-MM-DD
  periodTo: string;
}

export interface SiteForSelection {
  countryCode: string | null;
  gridRegion: string | null;
}

export type DayFactor<F extends FactorForSelection = FactorForSelection> =
  | {
      ok: true;
      factor: F;
      carriedForward: boolean;
      appliedToEarlierYear: boolean;
    }
  | { ok: false; reason: UnavailableReason };

/** What a site can use at all, independent of the day. */
export type SiteSelection<F extends FactorForSelection = FactorForSelection> =
  | { ok: true; region: string | null; candidates: F[] }
  | {
      ok: false;
      reason: Exclude<
        UnavailableReason,
        'certificates-sold' | 'no-factor-for-year'
      >;
    };

/**
 * Hard limit (design D8): a factor is never used more than this many years
 * after its own year, nor (with allowEarlierYears) more than this many years
 * before it, whatever a policy says.
 */
export const MAX_CARRY_FORWARD_YEARS = 2;

/** The policy's carry-forward years, clamped to 0..MAX_CARRY_FORWARD_YEARS. */
export const carryForwardYears = (n: number | null | undefined) =>
  Math.min(MAX_CARRY_FORWARD_YEARS, Math.max(0, n ?? 0));

const sameName = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** Steps 2–5 and 7: country, policy, region and the usable candidates. */
export function siteCandidates<F extends FactorForSelection>(
  site: SiteForSelection,
  policy: PolicyForSelection | null,
  factors: F[],
): SiteSelection<F> {
  if (!site.countryCode) return { ok: false, reason: 'no-country' };
  if (!policy || policy.countryCode !== site.countryCode)
    return { ok: false, reason: 'no-policy' };
  const region =
    policy.regions.length &&
    site.gridRegion &&
    policy.regions.includes(site.gridRegion)
      ? site.gridRegion
      : null;
  if (policy.regionRequired && !region)
    return { ok: false, reason: 'no-region' };
  const candidates = factors.filter(
    (f) =>
      f.countryCode === site.countryCode &&
      (f.gridRegion ?? null) === region &&
      f.basis === policy.basis &&
      f.status === EFactorStatus.VERIFIED &&
      f.displayPermitted &&
      !f.supersededAt &&
      (f.origin !== EFactorOrigin.DERIVED || policy.allowDerived) &&
      (f.publisherKind !== EPublisherKind.NON_GOVERNMENTAL ||
        policy.allowedNonGovernmentalSources.some((s) =>
          sameName(s, f.publisher),
        )),
  );
  if (!candidates.length) return { ok: false, reason: 'no-verified-factor' };
  return { ok: true, region, candidates };
}

/**
 * Among several usable factors for the same period: official before
 * non-governmental, published before derived, then the most recently verified.
 */
function rank(a: FactorForSelection, b: FactorForSelection): number {
  const ngo = (f: FactorForSelection) =>
    f.publisherKind === EPublisherKind.NON_GOVERNMENTAL ? 1 : 0;
  const derived = (f: FactorForSelection) =>
    f.origin === EFactorOrigin.DERIVED ? 1 : 0;
  return (
    ngo(a) - ngo(b) ||
    derived(a) - derived(b) ||
    (b.verifiedAt?.getTime() ?? 0) - (a.verifiedAt?.getTime() ?? 0)
  );
}

const pick = <F extends FactorForSelection>(list: F[]): F | undefined =>
  [...list].sort(rank)[0];

/** Local calendar day `YYYY-MM-DD` of a validUntil instant (UTC date). */
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Source tiers, tried in order for every day: official published factors,
 * then derived ones (D7), then non-governmental ones (D9). A lower tier is
 * used only when no factor of a higher tier covers the day, so an Ember
 * value never replaces an official one that still covers the year.
 */
const TIERS: ((f: FactorForSelection) => boolean)[] = [
  (f) =>
    f.publisherKind !== EPublisherKind.NON_GOVERNMENTAL &&
    f.origin !== EFactorOrigin.DERIVED,
  (f) => f.publisherKind !== EPublisherKind.NON_GOVERNMENTAL,
  () => true,
];

/** Steps 1 and 6 for one local day. */
export function factorForDay<F extends FactorForSelection>(
  site: SiteSelection<F>,
  policy: PolicyForSelection | null,
  day: string,
  sales: SalePeriodForSelection[],
): DayFactor<F> {
  if (sales.some((s) => s.periodFrom <= day && day <= s.periodTo))
    return { ok: false, reason: 'certificates-sold' };
  if ('reason' in site) return { ok: false, reason: site.reason };
  const valid = site.candidates.filter(
    (f) => !f.validUntil || day <= dayOf(f.validUntil),
  );
  for (const tier of TIERS) {
    const r = forDay(
      valid.filter((f) => tier(f)),
      policy,
      day,
    );
    if (r) return r;
  }
  return { ok: false, reason: 'no-factor-for-year' };
}

function forDay<F extends FactorForSelection>(
  valid: F[],
  policy: PolicyForSelection | null,
  day: string,
): DayFactor<F> | null {
  if (!valid.length) return null;
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const ok = (
    factor: F,
    carriedForward = false,
    appliedToEarlierYear = false,
  ) => ({ ok: true, factor, carriedForward, appliedToEarlierYear } as const);

  const monthly = pick(
    valid.filter((f) => f.year === year && f.month === month),
  );
  if (monthly) return ok(monthly);
  const annual = pick(valid.filter((f) => f.year === year && f.month == null));
  if (annual) return ok(annual);
  // Monthly series of the same year without this month yet: the latest earlier month.
  const sameYear = valid.filter(
    (f) => f.year === year && f.month != null && f.month < month,
  );
  if (sameYear.length) {
    const m = Math.max(...sameYear.map((f) => f.month ?? 0));
    const latest = pick(sameYear.filter((f) => f.month === m));
    if (latest) return ok(latest, true);
  }

  const maxBack = carryForwardYears(policy?.maxCarryForwardYears);
  const earlier = valid.filter(
    (f) => f.year < year && year - f.year <= maxBack,
  );
  if (earlier.length) {
    const latestYear = Math.max(...earlier.map((f) => f.year));
    const inYear = earlier.filter((f) => f.year === latestYear);
    const latest =
      pick(inYear.filter((f) => f.month == null)) ??
      pick(
        inYear.filter(
          (f) => f.month === Math.max(...inYear.map((x) => x.month ?? 0)),
        ),
      );
    if (latest) return ok(latest, true);
  }

  if (policy?.allowEarlierYears) {
    const later = valid.filter(
      (f) => f.year > year && f.year - year <= MAX_CARRY_FORWARD_YEARS,
    );
    if (later.length) {
      const firstYear = Math.min(...later.map((f) => f.year));
      const inYear = later.filter((f) => f.year === firstYear);
      const first =
        pick(inYear.filter((f) => f.month == null)) ??
        pick(
          inYear.filter(
            (f) => f.month === Math.min(...inYear.map((x) => x.month ?? 13)),
          ),
        );
      if (first) return ok(first, false, true);
    }
  }
  return null;
}

/** Last local day a country's newest factor still covers via carry-forward (expiry warnings). */
export function coveredUntil(
  factors: Pick<FactorForSelection, 'year' | 'validUntil'>[],
  maxCarryForwardYears: number,
): string | null {
  if (!factors.length) return null;
  const ends = factors.map((f) => {
    const end = `${f.year + carryForwardYears(maxCarryForwardYears)}-12-31`;
    const vu = f.validUntil ? dayOf(f.validUntil) : null;
    return vu && vu < end ? vu : end;
  });
  return ends.sort().at(-1) ?? null;
}
