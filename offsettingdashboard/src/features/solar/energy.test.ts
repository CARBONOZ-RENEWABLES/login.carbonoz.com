import { afterEach, describe, expect, it } from 'vitest'
import { setLanguage } from '../../i18n'
import type { EnergyBucket } from './api'
import { batteryDataNotice, bucketLabel, formatKwh, formatPct, pvCoverage, toRow, totals } from './energy'

afterEach(() => setLanguage('en'))

const bucket = (over: Partial<EnergyBucket> = {}): EnergyBucket => ({
  key: '2026-09-15',
  start: '2026-09-14T22:00:00.000Z',
  end: '2026-09-15T22:00:00.000Z',
  partial: false,
  expectedHours: 24,
  completeness: 1,
  pvKwh: 41.289,
  loadKwh: 14.192,
  gridPositiveKwh: 1.064,
  gridNegativeKwh: 20,
  batteryPositiveKwh: 31.852,
  batteryNegativeKwh: 7.459,
  ...over,
})
const NOW = Date.parse('2026-09-30T12:00:00Z')

describe('energy rows', () => {
  it('maps signed parts with the SolarBMS sign convention and computes PV coverage', () => {
    const r = toRow(bucket(), NOW)
    expect(r).toMatchObject({ pv: 41.289, consumption: 14.192, gridImport: 1.064, gridExport: 20, batteryCharged: 31.852, batteryDischarged: 7.459, incomplete: false, inProgress: false })
    expect(r.coverage).toBeCloseTo(92.503, 2) // (14.192 − 1.064) / 14.192
  })

  it('keeps missing values missing and never invents coverage', () => {
    const r = toRow(bucket({ gridPositiveKwh: null, gridNegativeKwh: null, batteryPositiveKwh: null, batteryNegativeKwh: null }), NOW)
    expect(r).toMatchObject({ gridImport: null, batteryCharged: null, coverage: null, hasData: true })
    const empty = toRow(bucket({ pvKwh: null, loadKwh: null, gridPositiveKwh: null, gridNegativeKwh: null, batteryPositiveKwh: null, batteryNegativeKwh: null, completeness: 0 }), NOW)
    expect(empty).toMatchObject({ hasData: false, incomplete: false, coverage: null })
    expect(pvCoverage(0, 0)).toBeNull()
    expect(pvCoverage(10, 0)).toBe(100)
    expect(pvCoverage(10, 12)).toBe(0)
  })

  it('flags incomplete and running buckets', () => {
    expect(toRow(bucket({ completeness: 0.6 }), NOW).incomplete).toBe(true)
    expect(toRow(bucket({ partial: true }), NOW).incomplete).toBe(true)
    expect(toRow(bucket({ end: '2026-10-01T00:00:00Z', partial: true }), NOW).inProgress).toBe(true)
  })

  it('sums a period without turning gaps into zeros', () => {
    const rows = [toRow(bucket(), NOW), toRow(bucket({ key: '2026-09-16', pvKwh: 10, loadKwh: null, gridPositiveKwh: null, gridNegativeKwh: null }), NOW)]
    const t = totals(rows)
    expect(t.pv).toBe(51.289)
    expect(t.consumption).toBe(14.192)
    expect(t.gridImport).toBe(1.064)
    // Coverage only over buckets with both consumption and grid readings.
    expect(t.coverage).toBeCloseTo(92.503, 2)
    expect(totals([toRow(bucket({ pvKwh: null, loadKwh: null, gridPositiveKwh: null, gridNegativeKwh: null, batteryPositiveKwh: null, batteryNegativeKwh: null }), NOW)]).pv).toBeNull()
  })
})

describe('localized energy labels', () => {
  it('formats dates, kWh and % per language', () => {
    setLanguage('de')
    expect(bucketLabel('2026-09-30', 'day')).toBe('30.09.')
    expect(formatKwh(41.289, 'day')).toBe('41,289 kWh')
    expect(formatPct(92.5).replace(/\s/g, ' ')).toBe('92,5 %')
    expect(bucketLabel('2026-09', 'month', 'long')).toBe('September 2026')
    setLanguage('fr')
    expect(bucketLabel('2026-09-30', 'day')).toBe('30/09')
    expect(formatKwh(1234.5, 'month').replace(/\s/g, ' ')).toBe('1 234,5 kWh')
    setLanguage('es')
    expect(bucketLabel('2026-09', 'month', 'long')).toBe('septiembre de 2026')
    setLanguage('en')
    expect(bucketLabel('2026-09-30', 'day')).toBe('30/09')
    expect(formatKwh(41.289, 'day')).toBe('41.289 kWh')
    expect(formatKwh(null)).toBe('—')
    expect(bucketLabel('2026', 'year')).toBe('2026')
  })
})

describe('battery data completeness (F2)', () => {
  it('flags a bucket whose battery readings cover less than the others', () => {
    const before = toRow(bucket({ batteryCompleteness: 0, batteryPositiveKwh: null, batteryNegativeKwh: null }), NOW)
    expect(before).toMatchObject({ batteryIncomplete: true, batteryCompleteness: 0, incomplete: false, batteryCharged: null })
    const partly = toRow(bucket({ key: '2026-10', completeness: 1, batteryCompleteness: 0.362 }), NOW)
    expect(partly.batteryIncomplete).toBe(true)
    // Battery as complete as the rest, or an older API without the field: no extra flag.
    expect(toRow(bucket({ completeness: 0.5, batteryCompleteness: 0.5 }), NOW).batteryIncomplete).toBe(false)
    expect(toRow(bucket({ batteryCompleteness: 0.99 }), NOW).batteryIncomplete).toBe(false)
    expect(toRow(bucket(), NOW)).toMatchObject({ batteryIncomplete: false, batteryCompleteness: null })
  })

  it('totals leave out missing battery days instead of counting them as zero', () => {
    const rows = [
      toRow(bucket({ key: '2026-10-19', batteryPositiveKwh: null, batteryNegativeKwh: null, batteryCompleteness: 0 }), NOW),
      toRow(bucket({ key: '2026-10-21', batteryPositiveKwh: 5, batteryNegativeKwh: 3, batteryCompleteness: 1 }), NOW),
    ]
    expect(totals(rows)).toMatchObject({ batteryCharged: 5, batteryDischarged: 3 })
  })

  const shown = (first: string, last: string) => ({
    firstDataAt: '2026-09-29T10:00:00.000Z',
    buckets: [
      { start: `${first}T00:00:00.000Z`, end: `${first}T23:59:59.000Z` },
      { start: `${last}T00:00:00.000Z`, end: `${last}T23:59:59.000Z` },
    ],
  })
  const BMS = { source: 'BMS', bmsPositive: 'DISCHARGING' } as const

  it('points out the BMS start only when the shown period has readings from before it', () => {
    const from = '2026-10-20T19:57:52.000Z'
    expect(batteryDataNotice({ ...shown('2026-10-01', '2026-10-31'), batterySource: BMS, batteryDataFrom: from })).toEqual({ kind: 'from', at: from })
    // Entirely after the start: nothing to point out.
    expect(batteryDataNotice({ ...shown('2026-11-01', '2026-11-30'), batterySource: BMS, batteryDataFrom: from })).toBeNull()
    // Entirely before the first reading: nothing shown, nothing to explain.
    expect(batteryDataNotice({ ...shown('2026-08-01', '2026-08-31'), batterySource: BMS, batteryDataFrom: from })).toBeNull()
    // No BMS reading yet.
    expect(batteryDataNotice({ ...shown('2026-10-01', '2026-10-31'), batterySource: BMS, batteryDataFrom: null })).toEqual({ kind: 'none' })
    // Inverter source / older API: never.
    expect(batteryDataNotice({ ...shown('2026-10-01', '2026-10-31'), batterySource: { source: 'INVERTER' } })).toBeNull()
    expect(batteryDataNotice(shown('2026-10-01', '2026-10-31'))).toBeNull()
  })
})
