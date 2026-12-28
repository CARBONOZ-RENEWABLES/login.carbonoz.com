import {
  EEmissionBasis,
  EFactorOrigin,
  EFactorStatus,
  EPublisherKind,
} from '@prisma/client';
import { bucketCo2, DayPv } from './estimate';
import {
  coveredUntil,
  FactorForSelection,
  factorForDay,
  PolicyForSelection,
  siteCandidates,
} from './selection';

let n = 0;
const factor = (
  over: Partial<FactorForSelection> = {},
): FactorForSelection => ({
  id: `f${++n}`,
  countryCode: 'DE',
  gridRegion: null,
  basis: EEmissionBasis.GRID_AVERAGE,
  year: 2025,
  month: null,
  gPerKwh: 344,
  status: EFactorStatus.VERIFIED,
  displayPermitted: true,
  supersededAt: null,
  validUntil: null,
  origin: EFactorOrigin.PUBLISHED,
  publisher: 'Umweltbundesamt',
  publisherKind: EPublisherKind.GOVERNMENT,
  verifiedAt: new Date('2026-12-01'),
  ...over,
});

const policy = (
  over: Partial<PolicyForSelection> = {},
): PolicyForSelection => ({
  countryCode: 'DE',
  basis: EEmissionBasis.GRID_AVERAGE,
  regionRequired: false,
  regions: [],
  maxCarryForwardYears: 2,
  allowEarlierYears: false,
  allowDerived: false,
  allowedNonGovernmentalSources: [],
  ...over,
});

const DE = { countryCode: 'DE', gridRegion: null };

describe('siteCandidates (design 8, steps 2–5, 7)', () => {
  it('needs a country, an active policy of that country and a usable factor', () => {
    expect(
      siteCandidates({ countryCode: null, gridRegion: null }, policy(), [
        factor(),
      ]),
    ).toEqual({
      ok: false,
      reason: 'no-country',
    });
    expect(siteCandidates(DE, null, [factor()])).toEqual({
      ok: false,
      reason: 'no-policy',
    });
    expect(
      siteCandidates(DE, policy({ countryCode: 'FR' }), [factor()]),
    ).toEqual({
      ok: false,
      reason: 'no-policy',
    });
    expect(siteCandidates(DE, policy(), [])).toEqual({
      ok: false,
      reason: 'no-verified-factor',
    });
  });

  it('never uses another country’s factor, even when that is the only one', () => {
    const rw = { countryCode: 'RW', gridRegion: null };
    const sel = siteCandidates(rw, policy({ countryCode: 'RW' }), [
      factor({ countryCode: 'DE' }),
    ]);
    expect(sel).toEqual({ ok: false, reason: 'no-verified-factor' });
    // and without a Rwanda policy the reason is the policy, not a German fallback
    expect(siteCandidates(rw, policy(), [factor()])).toEqual({
      ok: false,
      reason: 'no-policy',
    });
  });

  it('excludes drafts, rejected, withdrawn, superseded, not display-permitted and other-basis factors', () => {
    const bad = [
      factor({ status: EFactorStatus.DRAFT }),
      factor({ status: EFactorStatus.REJECTED }),
      factor({ status: EFactorStatus.WITHDRAWN }),
      factor({ supersededAt: new Date() }),
      factor({ displayPermitted: false }),
      factor({ basis: EEmissionBasis.MARGIN }),
    ];
    expect(siteCandidates(DE, policy(), bad)).toEqual({
      ok: false,
      reason: 'no-verified-factor',
    });
  });

  it('allows DERIVED only by policy (D7) and non-governmental only when the policy names the publisher (D9)', () => {
    const derived = factor({ origin: EFactorOrigin.DERIVED });
    const ember = factor({
      publisher: 'Ember',
      publisherKind: EPublisherKind.NON_GOVERNMENTAL,
    });
    expect(siteCandidates(DE, policy(), [derived]).ok).toBe(false);
    expect(
      siteCandidates(DE, policy({ allowDerived: true }), [derived]).ok,
    ).toBe(true);
    expect(siteCandidates(DE, policy(), [ember]).ok).toBe(false);
    expect(
      siteCandidates(DE, policy({ allowedNonGovernmentalSources: ['Other'] }), [
        ember,
      ]).ok,
    ).toBe(false);
    expect(
      siteCandidates(
        DE,
        policy({ allowedNonGovernmentalSources: [' ember '] }),
        [ember],
      ).ok,
    ).toBe(true);
  });

  it('requires the grid region when the policy says so and only uses that region’s factors', () => {
    const p = policy({
      countryCode: 'MY',
      regionRequired: true,
      regions: ['MY-PENINSULAR', 'MY-SABAH'],
    });
    const pen = factor({
      countryCode: 'MY',
      gridRegion: 'MY-PENINSULAR',
      gPerKwh: 740,
    });
    const sab = factor({
      countryCode: 'MY',
      gridRegion: 'MY-SABAH',
      gPerKwh: 539,
    });
    expect(
      siteCandidates({ countryCode: 'MY', gridRegion: null }, p, [pen, sab]),
    ).toEqual({
      ok: false,
      reason: 'no-region',
    });
    expect(
      siteCandidates({ countryCode: 'MY', gridRegion: 'MY-SARAWAK' }, p, [
        pen,
        sab,
      ]),
    ).toEqual({
      ok: false,
      reason: 'no-region',
    });
    const sel = siteCandidates(
      { countryCode: 'MY', gridRegion: 'MY-SABAH' },
      p,
      [pen, sab],
    );
    expect(sel.ok && sel.candidates.map((f) => f.gPerKwh)).toEqual([539]);
  });
});

describe('factorForDay (design 8, steps 1 and 6)', () => {
  const sel = (factors: FactorForSelection[], p = policy()) =>
    siteCandidates(DE, p, factors);

  it('uses the day’s year; a monthly factor wins over the annual one', () => {
    const y24 = factor({ year: 2024, gPerKwh: 353 });
    const y25 = factor({ year: 2025, gPerKwh: 344 });
    const m = factor({ year: 2025, month: 3, gPerKwh: 300 });
    const s = sel([y24, y25, m]);
    expect(factorForDay(s, policy(), '2024-07-01', [])).toMatchObject({
      ok: true,
      factor: y24,
      carriedForward: false,
    });
    expect(factorForDay(s, policy(), '2025-03-15', [])).toMatchObject({
      factor: m,
    });
    expect(factorForDay(s, policy(), '2025-04-15', [])).toMatchObject({
      factor: y25,
    });
  });

  it('carries the latest earlier year forward up to the policy limit, flagged', () => {
    const s = sel([factor({ year: 2024 }), factor({ year: 2025 })]);
    expect(factorForDay(s, policy(), '2026-02-01', [])).toMatchObject({
      ok: true,
      carriedForward: true,
      factor: { year: 2025 },
    });
    expect(factorForDay(s, policy(), '2027-12-31', [])).toMatchObject({
      carriedForward: true,
      factor: { year: 2025 },
    });
    expect(factorForDay(s, policy(), '2028-01-01', [])).toEqual({
      ok: false,
      reason: 'no-factor-for-year',
    });
    expect(
      factorForDay(s, policy({ maxCarryForwardYears: 0 }), '2026-01-01', []),
    ).toEqual({
      ok: false,
      reason: 'no-factor-for-year',
    });
  });

  it('never carries a factor more than 2 years, whatever the policy says', () => {
    const s = sel([factor({ year: 2023 })]);
    // A stored policy with a larger limit (written before the cap) is clamped.
    const loose = policy({ maxCarryForwardYears: 10, allowEarlierYears: true });
    expect(factorForDay(s, loose, '2025-12-31', [])).toMatchObject({
      ok: true,
      carriedForward: true,
    });
    expect(factorForDay(s, loose, '2026-01-01', [])).toEqual({
      ok: false,
      reason: 'no-factor-for-year',
    });
    // Earlier years: also at most 2 years before the factor's year.
    expect(factorForDay(s, loose, '2021-01-01', [])).toMatchObject({
      ok: true,
      appliedToEarlierYear: true,
    });
    expect(factorForDay(s, loose, '2020-12-31', [])).toEqual({
      ok: false,
      reason: 'no-factor-for-year',
    });
    expect(coveredUntil([{ year: 2023, validUntil: null }], 10)).toBe(
      '2025-12-31',
    );
  });

  it('applies a factor to earlier years only when the policy allows it (D8)', () => {
    const s = sel([factor({ year: 2023 }), factor({ year: 2025 })]);
    expect(factorForDay(s, policy(), '2022-06-01', [])).toEqual({
      ok: false,
      reason: 'no-factor-for-year',
    });
    expect(
      factorForDay(s, policy({ allowEarlierYears: true }), '2022-06-01', []),
    ).toMatchObject({
      ok: true,
      appliedToEarlierYear: true,
      factor: { year: 2023 },
    });
  });

  it('stops using a factor after its validUntil day', () => {
    const s = sel([
      factor({ year: 2025, validUntil: new Date('2025-06-30T00:00:00Z') }),
    ]);
    expect(factorForDay(s, policy(), '2025-06-30', []).ok).toBe(true);
    expect(factorForDay(s, policy(), '2025-07-01', [])).toEqual({
      ok: false,
      reason: 'no-factor-for-year',
    });
  });

  it('gives no estimate on days inside a verified certificate sale period (D5)', () => {
    const s = sel([factor()]);
    const sales = [{ periodFrom: '2025-03-01', periodTo: '2025-03-31' }];
    expect(factorForDay(s, policy(), '2025-03-10', sales)).toEqual({
      ok: false,
      reason: 'certificates-sold',
    });
    expect(factorForDay(s, policy(), '2025-04-01', sales).ok).toBe(true);
  });

  it('prefers official over non-governmental and published over derived for the same period', () => {
    const p = policy({
      allowDerived: true,
      allowedNonGovernmentalSources: ['Ember'],
    });
    const ember = factor({
      publisher: 'Ember',
      publisherKind: EPublisherKind.NON_GOVERNMENTAL,
      gPerKwh: 400,
    });
    const derived = factor({ origin: EFactorOrigin.DERIVED, gPerKwh: 380 });
    const official = factor({ gPerKwh: 344 });
    expect(
      factorForDay(sel([ember, derived, official], p), p, '2025-05-01', []),
    ).toMatchObject({
      factor: { gPerKwh: 344 },
    });
    expect(
      factorForDay(sel([ember, derived], p), p, '2025-05-01', []),
    ).toMatchObject({ factor: { gPerKwh: 380 } });
  });
});

describe('bucketCo2 (design 5)', () => {
  const s = siteCandidates(DE, policy(), [
    factor({ year: 2024, gPerKwh: 353 }),
    factor({ year: 2025, gPerKwh: 344 }),
  ]);

  it('sums kWh × the day’s factor; days without PV readings add nothing and are not unavailable', () => {
    const days: DayPv[] = [
      { day: '2024-12-31', pvWh: 10_000, pvHours: 8 }, // 10 kWh × 353 = 3.53 kg
      { day: '2025-01-01', pvWh: 20_000, pvHours: 8 }, // 20 kWh × 344 = 6.88 kg
      { day: '2025-01-02', pvWh: 0, pvHours: 0 },
    ];
    const used = new Map();
    const b = bucketCo2(days, s, policy(), [], used);
    expect(b.co2AvoidedKg).toBe(10.4); // 10.41 → 1 decimal
    expect(b.co2FactorIds).toHaveLength(2);
    expect(b.co2Unavailable).toBeNull();
    expect(b.co2UnavailableDays).toBe(0);
    expect(used.size).toBe(2);
  });

  it('is null (not 0) without any PV reading', () => {
    expect(
      bucketCo2(
        [{ day: '2025-01-01', pvWh: 0, pvHours: 0 }],
        s,
        policy(),
        [],
        new Map(),
      ).co2AvoidedKg,
    ).toBeNull();
  });

  it('a partial month sums only the days outside the sale period and reports the rest', () => {
    const days: DayPv[] = [
      { day: '2025-03-30', pvWh: 10_000, pvHours: 8 },
      { day: '2025-03-31', pvWh: 10_000, pvHours: 8 },
      { day: '2025-04-01', pvWh: 10_000, pvHours: 8 },
    ];
    const b = bucketCo2(
      days,
      s,
      policy(),
      [{ periodFrom: '2025-03-01', periodTo: '2025-03-31' }],
      new Map(),
    );
    expect(b.co2AvoidedKg).toBe(3.4); // one day: 10 kWh × 344
    expect(b.co2Unavailable).toBe('certificates-sold');
    expect(b.co2UnavailableDays).toBe(2);
  });

  it('flags carried-forward factors', () => {
    const b = bucketCo2(
      [{ day: '2026-05-01', pvWh: 1000, pvHours: 1 }],
      s,
      policy(),
      [],
      new Map(),
    );
    expect(b.co2CarriedForward).toBe(true);
  });

  it('an unavailable site gives no value and the site reason', () => {
    const none = siteCandidates(
      { countryCode: 'RW', gridRegion: null },
      null,
      [],
    );
    const b = bucketCo2(
      [{ day: '2025-01-01', pvWh: 1000, pvHours: 1 }],
      none,
      null,
      [],
      new Map(),
    );
    expect(b).toMatchObject({
      co2AvoidedKg: null,
      co2Unavailable: 'no-policy',
      co2UnavailableDays: 1,
    });
  });
});

describe('coveredUntil (expiry warnings)', () => {
  it('is the newest year plus the carry-forward limit, or an earlier validUntil', () => {
    expect(
      coveredUntil(
        [
          { year: 2024, validUntil: null },
          { year: 2025, validUntil: null },
        ],
        2,
      ),
    ).toBe('2027-12-31');
    expect(
      coveredUntil(
        [{ year: 2025, validUntil: new Date('2026-03-31T00:00:00Z') }],
        2,
      ),
    ).toBe('2026-03-31');
    expect(coveredUntil([], 2)).toBeNull();
  });
});

describe('review fixes: source tiers and monthly series', () => {
  const ngoPolicy = policy({ allowedNonGovernmentalSources: ['Ember'] });
  const pickFor = (factors: FactorForSelection[], day: string, p = ngoPolicy) =>
    factorForDay(siteCandidates(DE, p, factors), p, day, []);

  it('an official factor that still covers the year beats a newer non-governmental one', () => {
    const uba = factor({ year: 2025 });
    const ember = factor({
      year: 2026,
      publisher: 'Ember',
      publisherKind: EPublisherKind.NON_GOVERNMENTAL,
    });
    const r = pickFor([uba, ember], '2026-06-01');
    expect(r).toMatchObject({ ok: true, carriedForward: true });
    expect('factor' in r && r.factor.id).toBe(uba.id);
    // Beyond the carry-forward limit the non-governmental one is used.
    const far = pickFor(
      [
        uba,
        factor({
          year: 2028,
          publisher: 'Ember',
          publisherKind: EPublisherKind.NON_GOVERNMENTAL,
        }),
      ],
      '2028-06-01',
    );
    expect('factor' in far && far.factor.publisher).toBe('Ember');
  });

  it('a monthly series without the current month carries its latest month in the same year', () => {
    const oct = factor({ year: 2026, month: 10 });
    const sep = factor({ year: 2026, month: 9 });
    const r = pickFor([sep, oct, factor({ year: 2025 })], '2026-11-15');
    expect(r).toMatchObject({ ok: true, carriedForward: true });
    expect('factor' in r && r.factor.id).toBe(oct.id);
    // Never a later month.
    const early = pickFor([oct], '2026-03-01');
    expect(early).toEqual({ ok: false, reason: 'no-factor-for-year' });
  });
});
