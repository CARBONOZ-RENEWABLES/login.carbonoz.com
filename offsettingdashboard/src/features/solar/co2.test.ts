import { afterEach, describe, expect, it } from 'vitest'
import { setLanguage } from '../../i18n'
import type { EnergyBucket } from './api'
import { DE_2025 } from './co2.fixtures'
import { carriedForwardLines, factorPeriod, factorsById, factorSource, factorValue, formatCo2, gasLabel, mainUnavailableReason } from './co2'
import { toRow, totals } from './energy'
import { co2Cells, CO2_CSV_COLUMNS, toCsv } from './energyReport'

afterEach(() => setLanguage('en'))

const bucket = (over: Partial<EnergyBucket> = {}): EnergyBucket => ({
  key: '2026-09-15',
  start: '2026-09-14T22:00:00.000Z',
  end: '2026-09-15T22:00:00.000Z',
  partial: false,
  expectedHours: 24,
  completeness: 1,
  pvKwh: 10,
  loadKwh: 8,
  gridPositiveKwh: 1,
  gridNegativeKwh: 3,
  batteryPositiveKwh: 2,
  batteryNegativeKwh: 1,
  ...over,
})
const NOW = Date.parse('2026-09-30T12:00:00Z')

describe('CO₂ formatting', () => {
  it('always marks estimates with ≈ and switches to tonnes from 1,000 kg', () => {
    expect(formatCo2(3.44)).toBe('≈ 3.4 kg')
    expect(formatCo2(1234.5)).toBe('≈ 1.23 t')
    expect(formatCo2(null)).toBe('—')
    expect(formatCo2(undefined)).toBe('—')
  })

  it('shows the factor as published, with its source and period', () => {
    expect(factorValue(DE_2025)).toBe('344 g CO₂/kWh')
    expect(factorValue({ value: 0.7521, unit: 't/MWh', gas: 'CO2E' })).toBe('0.7521 t CO₂e/MWh')
    expect(factorSource(DE_2025)).toBe('Umweltbundesamt, Climate Change 16/2026')
    expect(factorSource({ publisher: 'CEB', edition: null })).toBe('CEB')
    expect(factorPeriod(DE_2025)).toBe('2025')
    expect(factorPeriod({ year: 2025, month: 3 })).toBe('2025-03')
    expect(gasLabel('CO2E')).toBe('CO₂e')
    expect(gasLabel(null)).toBe('CO₂')
  })

  it('collects the factors of several responses by id', () => {
    const m = factorsById([{ co2: { factors: [DE_2025] } as never }, undefined, { co2: undefined }])
    expect([...m.keys()]).toEqual(['f-de-2025'])
  })
})

describe('CO₂ in energy rows', () => {
  it('carries the bucket estimate and never invents one', () => {
    const r = toRow(bucket({ co2AvoidedKg: 3.4, co2FactorIds: ['f-de-2025'], co2CarriedForward: true }), NOW)
    expect(r).toMatchObject({ co2Kg: 3.4, co2FactorIds: ['f-de-2025'], co2CarriedForward: true, co2Unavailable: null, co2UnavailableDays: 0 })
    const none = toRow(bucket(), NOW)
    expect(none).toMatchObject({ co2Kg: null, co2FactorIds: [], co2CarriedForward: false, co2Unavailable: null })
  })

  it('totals only what has an estimate (null when nothing has)', () => {
    const rows = [toRow(bucket({ co2AvoidedKg: 1.2 }), NOW), toRow(bucket({ key: '2026-09-16', co2AvoidedKg: null, co2Unavailable: 'no-factor-for-year', co2UnavailableDays: 1 }), NOW)]
    expect(totals(rows).co2Kg).toBe(1.2)
    expect(totals([toRow(bucket(), NOW)]).co2Kg).toBeNull()
  })

  it('names the reason that covers most days without an estimate', () => {
    const rows = [
      toRow(bucket({ co2Unavailable: 'certificates-sold', co2UnavailableDays: 2 }), NOW),
      toRow(bucket({ key: '2026-10', co2Unavailable: 'no-factor-for-year', co2UnavailableDays: 5 }), NOW),
      toRow(bucket({ key: '2026-11', co2AvoidedKg: 1 }), NOW),
    ]
    expect(mainUnavailableReason(rows)).toEqual({ days: 7, reason: 'no-factor-for-year' })
    expect(mainUnavailableReason([toRow(bucket(), NOW)])).toEqual({ days: 0, reason: null })
  })
})

describe('carried-forward lines', () => {
  it('name the factor and the periods it stands in for', () => {
    const f25 = { ...DE_2025 }
    const f26m = { ...DE_2025, id: 'm10', year: 2026, month: 10 }
    const factors = new Map([
      [f25.id, f25],
      [f26m.id, f26m],
    ])
    const rows = [
      toRow(bucket({ key: '2025-06', co2AvoidedKg: 1, co2FactorIds: [f25.id] }), NOW), // own year: not carried
      toRow(bucket({ key: '2026-01', co2AvoidedKg: 1, co2FactorIds: [f25.id], co2CarriedForward: true }), NOW),
      toRow(bucket({ key: '2027-01', co2AvoidedKg: 1, co2FactorIds: [f25.id], co2CarriedForward: true }), NOW),
      toRow(bucket({ key: '2026-11', co2AvoidedKg: 1, co2FactorIds: [f26m.id], co2CarriedForward: true }), NOW),
    ]
    expect(carriedForwardLines(rows, factors)).toEqual([
      { factor: '2025', years: '2026, 2027' },
      { factor: '2026-10', years: '2026' },
    ])
  })
})

describe('CO₂ in the CSV export', () => {
  const headers = { period: 'Date', columns: { pv: 'PV', consumption: 'Load', gridImport: 'Import', gridExport: 'Export', batteryCharged: 'Charged', batteryDischarged: 'Discharged', coverage: 'Coverage' }, completeness: 'Completeness', state: 'State' }

  it('adds fixed estimate columns with the factor, its source and a method line', () => {
    const rows = [toRow(bucket({ co2AvoidedKg: 3.44, co2FactorIds: ['f-de-2025'] }), NOW), toRow(bucket({ key: '2026-09-16', co2Unavailable: 'certificates-sold', co2UnavailableDays: 1 }), NOW)]
    const csv = toCsv(rows, headers, [], { factors: new Map([[DE_2025.id, DE_2025]]), method: 'Estimate: measured PV × factor' })
    const lines = csv.replace('﻿', '').trim().split('\r\n')
    expect(lines[0].split(',').slice(-CO2_CSV_COLUMNS.length)).toEqual([...CO2_CSV_COLUMNS])
    expect(lines[1]).toContain(',3.4,344,g/kWh,2025,DE,GRID_AVERAGE,')
    expect(lines[1]).toContain('"Umweltbundesamt, Climate Change 16/2026, https://www.umweltbundesamt.de/publikationen/example"')
    expect(lines[1].endsWith(',CO2,,,')).toBe(true) // gas; not carried forward; no missing days
    // No estimate: empty cells (never 0), with the days and the reason.
    expect(lines[2].endsWith(',,,,,,,,,,1,certificates-sold')).toBe(true)
    expect(lines[3]).toBe('# Estimate: measured PV × factor')
  })

  it('ends with the same notes the card shows', () => {
    const rows = [toRow(bucket({ co2AvoidedKg: 3.44, co2FactorIds: ['f-de-2025'] }), NOW)]
    const csv = toCsv(rows, headers, [], { factors: new Map([[DE_2025.id, DE_2025]]), method: 'Method', notes: ['CO₂ days follow the site’s calendar (America/Sao_Paulo).', 'Certificates note'] })
    expect(csv.trim().split('\r\n').slice(-3)).toEqual(['# Method', '# CO₂ days follow the site’s calendar (America/Sao_Paulo).', '# Certificates note'])
  })

  it('leaves the export unchanged for sites without estimates', () => {
    const csv = toCsv([toRow(bucket(), NOW)], headers)
    expect(csv).not.toContain('co2_avoided_kg_estimate')
  })

  it('joins several factors of one bucket', () => {
    const r = toRow(bucket({ key: '2026', co2AvoidedKg: 100, co2FactorIds: ['a', 'b'] }), NOW)
    const cells = co2Cells(r, { factors: new Map([['a', { ...DE_2025, id: 'a', year: 2025 }], ['b', { ...DE_2025, id: 'b', year: 2026, value: 330 }]]), method: '' })
    expect(cells.slice(0, 5)).toEqual(['100.0', '344 | 330', 'g/kWh', '2025 | 2026', 'DE'])
  })
})
