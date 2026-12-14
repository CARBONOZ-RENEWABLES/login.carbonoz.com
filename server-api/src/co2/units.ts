/**
 * Emission factor units as publishers state them, and their factor to g/kWh.
 * kg/MWh is the same number as g/kWh; t/MWh the same as kg/kWh.
 */
export const FACTOR_UNITS = {
  'g/kWh': 1,
  'kg/MWh': 1,
  'kg/kWh': 1000,
  't/MWh': 1000,
} as const;

export type FactorUnit = keyof typeof FACTOR_UNITS;

export const isFactorUnit = (u: unknown): u is FactorUnit =>
  typeof u === 'string' &&
  Object.prototype.hasOwnProperty.call(FACTOR_UNITS, u);

/**
 * Value in g/kWh, rounded to 4 decimals (published values carry at most 4
 * significant decimals in t/MWh). Throws on unknown units or values that
 * cannot be a grid factor (negative, not finite, above 2,000 g/kWh — more than
 * pure lignite generation).
 */
export function toGramsPerKwh(value: number, unit: string): number {
  if (!isFactorUnit(unit)) throw new Error(`Unknown unit "${unit}"`);
  if (!Number.isFinite(value) || value < 0)
    throw new Error('Factor value must be a number ≥ 0');
  const g = Math.round(value * FACTOR_UNITS[unit] * 10_000) / 10_000;
  if (g > 2000) throw new Error(`Factor ${g} g/kWh is implausibly high`);
  return g;
}
