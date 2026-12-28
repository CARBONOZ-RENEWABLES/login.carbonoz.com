/**
 * Estimated CO₂ avoided (design/CO2-TRACKING-DESIGN.md): formatting and the
 * source line. Estimates always carry "≈" and their factor's country, year
 * and source; measured kWh never do.
 */
import { formatNumber } from '../../i18n'
import type { Co2Factor, Co2UnavailableReason, EnergyHistory } from './api'
import type { EnergyRow } from './energy'

/** "≈ 12.4 kg" · "≈ 1.23 t" (from 1,000 kg); "—" without a value. */
export function formatCo2(kg: number | null | undefined): string {
  if (kg == null) return '—'
  if (Math.abs(kg) >= 1000) return `≈ ${formatNumber(kg / 1000, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} t`
  return `≈ ${formatNumber(kg, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} kg`
}

/** "CO₂" or "CO₂e", as the factor states it. */
export const gasLabel = (gas: Co2Factor['gas'] | null | undefined) => (gas === 'CO2E' ? 'CO₂e' : 'CO₂')

/** Country name in the viewer's language (Intl), the code when unknown. */
export function countryLabel(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'region', fallback: 'code' }).of(code) ?? code
  } catch {
    return code
  }
}

/** Factors of one or more responses by id (exports merge several windows). */
export function factorsById(responses: (Pick<EnergyHistory, 'co2'> | undefined)[]): Map<string, Co2Factor> {
  const m = new Map<string, Co2Factor>()
  for (const r of responses) for (const f of r?.co2?.factors ?? []) m.set(f.id, f)
  return m
}

/** Published value and unit as the source states it: "344 g CO₂/kWh", "0.7521 t CO₂/MWh". */
export function factorValue(f: Pick<Co2Factor, 'value' | 'unit' | 'gas'>): string {
  const [mass, energy] = f.unit.split('/')
  return `${formatNumber(f.value, { maximumFractionDigits: 4 })} ${mass} ${gasLabel(f.gas)}/${energy}`
}

/** Publisher and edition: "Umweltbundesamt, Climate Change 16/2026". */
export const factorSource = (f: Pick<Co2Factor, 'publisher' | 'edition'>) => [f.publisher, f.edition].filter(Boolean).join(', ')

/** Factor period: "2025" or "2025-03". */
export const factorPeriod = (f: Pick<Co2Factor, 'year' | 'month'>) => (f.month ? `${f.year}-${String(f.month).padStart(2, '0')}` : String(f.year))

/** The reason most days of the period have no estimate (each row reports its own most frequent one). */
export function mainUnavailableReason(rows: EnergyRow[]): { days: number; reason: Co2UnavailableReason | null } {
  const byReason = new Map<Co2UnavailableReason, number>()
  let days = 0
  for (const r of rows) {
    days += r.co2UnavailableDays
    if (r.co2Unavailable && r.co2UnavailableDays > 0) byReason.set(r.co2Unavailable, (byReason.get(r.co2Unavailable) ?? 0) + r.co2UnavailableDays)
  }
  const reason = [...byReason.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
  return { days, reason }
}

/**
 * "The 2025 factor is used for 2026": which factor stands in for which
 * period, from the rows flagged as carried forward (each row names its factors).
 */
export function carriedForwardLines(rows: EnergyRow[], factors: Map<string, Co2Factor>): { factor: string; years: string }[] {
  const byFactor = new Map<string, Set<string>>()
  for (const r of rows) {
    if (!r.co2CarriedForward) continue
    const year = r.key.slice(0, 4)
    for (const id of r.co2FactorIds) {
      const f = factors.get(id)
      if (!f || String(f.year) > year || (String(f.year) === year && !f.month)) continue
      const label = factorPeriod(f)
      if (!byFactor.has(label)) byFactor.set(label, new Set())
      byFactor.get(label)!.add(year)
    }
  }
  return [...byFactor.entries()].map(([factor, ys]) => ({ factor, years: [...ys].sort().join(', ') }))
}
