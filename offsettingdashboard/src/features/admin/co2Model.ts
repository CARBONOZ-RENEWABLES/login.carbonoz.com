/**
 * Helpers of the admin CO₂ pages (design/CO2-TRACKING-DESIGN.md 7, 7a, 10).
 */
import Notify from '../../components/common/notification/notification'
import type { Tone } from '../../design'
import type { EmissionBasis, EmissionGas, FactorDataStatus } from '../solar/api'
import type { AdminFactor, Denominator, FactorInput, FactorOrigin, FactorStatus, PolicyStatus, PublisherKind, SourceAccess } from './co2Api'

/** Same rule as the API (co2/countries.ts): "<COUNTRY>-NAME". */
export const GRID_REGION_PATTERN = /^[A-Z]{2}-[A-Z0-9_]{1,40}$/
export const regionProblem = (country: string, region: string) => {
  const r = region.trim().toUpperCase()
  if (!r) return null
  return GRID_REGION_PATTERN.test(r) && r.startsWith(`${country}-`) ? null : `Use the form ${country || 'XX'}-NAME (letters, digits, _).`
}

export const countryName = (code: string) => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region', fallback: 'code' }).of(code) ?? code
  } catch {
    return code
  }
}

/** The server's message even on 403 (e.g. "the creator may not verify"); the generic text only without one. */
export function co2Error(e: unknown, fallback = 'Something went wrong'): string {
  const m = (e as { data?: { message?: string | string[] } })?.data?.message
  if (Array.isArray(m)) return m.join('; ') || fallback
  if (typeof m === 'string' && m) return m
  return (e as { status?: number })?.status === 403 ? 'You need Carbonoz administrator rights for this.' : fallback
}

/** Runs a mutation with a success / error toast; resolves true on success. */
export async function run(p: { unwrap: () => Promise<unknown> }, ok: string, failed: string, detail?: string): Promise<boolean> {
  try {
    await p.unwrap()
    Notify({ message: ok, description: detail })
    return true
  } catch (err) {
    Notify({ type: 'error', message: failed, description: co2Error(err) })
    return false
  }
}

export const FACTOR_TONE: Record<FactorStatus, Tone> = { DRAFT: 'warning', VERIFIED: 'good', REJECTED: 'neutral', WITHDRAWN: 'critical' }
export const POLICY_TONE: Record<PolicyStatus, Tone> = { DRAFT: 'warning', ACTIVE: 'good', SUPERSEDED: 'neutral', REJECTED: 'neutral' }

export const BASES: EmissionBasis[] = ['GRID_AVERAGE', 'MARGIN', 'NET_AVOIDANCE']
export const GASES: EmissionGas[] = ['CO2', 'CO2E']
export const DENOMINATORS: Denominator[] = ['CONSUMPTION', 'GENERATION', 'DELIVERED']
export const DATA_STATUSES: FactorDataStatus[] = ['FINAL', 'PRELIMINARY', 'ESTIMATED', 'PROVISIONAL']
export const ORIGINS: FactorOrigin[] = ['PUBLISHED', 'DERIVED']
export const PUBLISHER_KINDS: PublisherKind[] = ['GOVERNMENT', 'REGULATOR', 'INTERGOVERNMENTAL', 'UTILITY', 'NON_GOVERNMENTAL']
export const ACCESS: SourceAccess[] = ['DATASET', 'WATCH_ONLY']

const today = () => new Date().toISOString().slice(0, 10)

export function factorInputOf(f?: AdminFactor): FactorInput {
  if (!f)
    return {
      countryCode: '',
      gridRegion: null,
      basis: 'GRID_AVERAGE',
      gas: 'CO2',
      includesUpstream: false,
      denominator: 'CONSUMPTION',
      year: new Date().getFullYear() - 1,
      month: null,
      value: 0,
      unit: 'g/kWh',
      dataStatus: 'FINAL',
      origin: 'PUBLISHED',
      publisher: '',
      publisherKind: 'GOVERNMENT',
      title: '',
      sourceUrl: '',
      sourceLocator: '',
      retrievedAt: today(),
      licence: '',
      displayPermitted: false,
    }
  return {
    countryCode: f.countryCode,
    gridRegion: f.gridRegion,
    basis: f.basis,
    basisDetail: f.basisDetail ?? undefined,
    gas: f.gas,
    includesUpstream: f.includesUpstream,
    denominator: f.denominator,
    year: f.year,
    month: f.month,
    value: f.value,
    unit: f.unit,
    dataStatus: f.dataStatus,
    origin: f.origin,
    derivation: f.derivation ?? undefined,
    publisher: f.publisher,
    publisherKind: f.publisherKind,
    title: f.title,
    edition: f.edition ?? undefined,
    sourceUrl: f.sourceUrl,
    sourceLocator: f.sourceLocator,
    publishedAt: f.publishedAt?.slice(0, 10),
    retrievedAt: f.retrievedAt.slice(0, 10),
    licence: f.licence,
    displayPermitted: f.displayPermitted,
    validUntil: f.validUntil?.slice(0, 10) ?? null,
    note: f.note ?? undefined,
  }
}

/** Problems the server would reject anyway, shown before sending. */
export function factorProblems(v: FactorInput): string[] {
  const p: string[] = []
  if (!/^[A-Z]{2}$/.test(v.countryCode)) p.push('Country: two-letter ISO code.')
  if (v.gridRegion && regionProblem(v.countryCode, v.gridRegion)) p.push(`Grid region: ${regionProblem(v.countryCode, v.gridRegion)}`)
  if (!(v.value >= 0)) p.push('Value: a number ≥ 0, as published.')
  if (v.origin === 'DERIVED' && !v.derivation?.trim()) p.push('Derived factors need the derivation (formula and input figures).')
  for (const [k, label] of [
    ['publisher', 'Publisher'],
    ['title', 'Title'],
    ['sourceUrl', 'Source URL'],
    ['sourceLocator', 'Table / page'],
    ['licence', 'Licence'],
  ] as const)
    if (!String(v[k] ?? '').trim()) p.push(`${label} is required.`)
  return p
}

