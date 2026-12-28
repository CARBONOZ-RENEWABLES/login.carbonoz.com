/**
 * CO₂ estimate per bucket: measured PV kWh of each local day × the factor
 * selected for that day (design section 5). Days without PV readings add
 * nothing and are not "unavailable"; nothing is extrapolated. Computed on
 * read, never cached, so a corrected factor applies immediately.
 */
import {
  DayFactor,
  FactorForSelection,
  PolicyForSelection,
  SalePeriodForSelection,
  SiteSelection,
  UnavailableReason,
  factorForDay,
} from './selection';

export interface DayPv {
  day: string; // YYYY-MM-DD
  pvWh: number;
  pvHours: number;
}

export interface BucketCo2 {
  /** kg, 1 decimal; null = no day of the bucket has an estimate. */
  co2AvoidedKg: number | null;
  co2FactorIds: string[];
  co2CarriedForward: boolean;
  co2AppliedToEarlierYear: boolean;
  /** Why days with PV readings got no estimate (the most frequent reason); null = none. */
  co2Unavailable: UnavailableReason | null;
  /** Days with PV readings but no estimate. */
  co2UnavailableDays: number;
}

export function bucketCo2<F extends FactorForSelection>(
  days: DayPv[],
  site: SiteSelection<F>,
  policy: PolicyForSelection | null,
  sales: SalePeriodForSelection[],
  used: Map<string, F>,
): BucketCo2 {
  let grams = 0;
  let any = false;
  let carried = false;
  let earlier = false;
  const ids = new Set<string>();
  const reasons = new Map<UnavailableReason, number>();
  let unavailable = 0;
  for (const d of days) {
    if (!(d.pvHours > 0)) continue;
    const sel: DayFactor<F> = factorForDay(site, policy, d.day, sales);
    if ('reason' in sel) {
      unavailable++;
      reasons.set(sel.reason, (reasons.get(sel.reason) ?? 0) + 1);
      continue;
    }
    any = true;
    // Wh × g/kWh / 1000 = g
    grams += (d.pvWh * sel.factor.gPerKwh) / 1000;
    ids.add(sel.factor.id);
    used.set(sel.factor.id, sel.factor);
    carried ||= sel.carriedForward;
    earlier ||= sel.appliedToEarlierYear;
  }
  const top = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    co2AvoidedKg: any ? Math.round(grams / 100) / 10 : null,
    co2FactorIds: [...ids],
    co2CarriedForward: carried,
    co2AppliedToEarlierYear: earlier,
    co2Unavailable: top ? top[0] : null,
    co2UnavailableDays: unavailable,
  };
}
