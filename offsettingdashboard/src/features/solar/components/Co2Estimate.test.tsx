// @vitest-environment jsdom
import '../../../test/dom'
import { act, cleanup, render, screen } from '@testing-library/react'
import { Provider } from 'react-redux'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider, setLanguage } from '../../../i18n'
import { store } from '../../../lib/redux/store'
import type { Co2Block, EnergyBucket } from '../api'
import { DE_2025 } from '../co2.fixtures'
import { toRow } from '../energy'
import { Co2Estimate } from './Co2Estimate'

const NOW = Date.parse('2026-09-30T12:00:00Z')
const bucket = (over: Partial<EnergyBucket>): EnergyBucket => ({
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
  batteryPositiveKwh: null,
  batteryNegativeKwh: null,
  ...over,
})
const block = (over: Partial<Co2Block> = {}): Co2Block => ({
  estimate: true,
  available: true,
  unavailableReason: null,
  countryCode: 'DE',
  gridRegion: null,
  basis: 'GRID_AVERAGE',
  gas: 'CO2',
  mixedGas: false,
  method: 'measured PV kWh × emission factor of the site’s country',
  certificateNote: false,
  hasValues: true,
  factors: [DE_2025],
  ...over,
})
const mount = (co2: Co2Block, buckets: Partial<EnergyBucket>[]) =>
  render(
    <Provider store={store}>
      <I18nProvider>
        <Co2Estimate co2={co2} rows={buckets.map((b) => toRow(bucket(b), NOW))} res='day' />
      </I18nProvider>
    </Provider>,
  )

beforeEach(() => {
  act(() => setLanguage('en'))
})
afterEach(() => cleanup())

describe('CO₂ estimate card', () => {
  it('shows the estimate with ≈, the badge and the factor source line', () => {
    mount(block(), [{ co2AvoidedKg: 3.4, co2FactorIds: [DE_2025.id] }, { key: '2026-09-16', co2AvoidedKg: 1.7, co2FactorIds: [DE_2025.id] }])
    expect(screen.getByTestId('co2-total').textContent).toBe('≈ 5.1 kg CO₂')
    expect(screen.getByText('Estimate')).toBeTruthy()
    const src = screen.getByTestId('co2-sources').textContent ?? ''
    expect(src).toContain('Germany 2025: 344 g CO₂/kWh')
    expect(src).toContain('preliminary')
    expect(src).toContain('Umweltbundesamt, Climate Change 16/2026')
    expect(screen.getByRole('link', { name: /source/i }).getAttribute('href')).toBe(DE_2025.sourceUrl)
    expect(screen.queryByTestId('co2-certificate')).toBeNull()
    expect(screen.getByTestId('co2-method')).toBeTruthy()
  })

  it('says why there is no estimate instead of showing a number', () => {
    mount(block({ available: false, unavailableReason: 'no-verified-factor', countryCode: 'RW', basis: null, gas: null, hasValues: false, factors: [] }), [{}])
    expect(screen.getByTestId('co2-unavailable').textContent).toContain('No verified emission factor is available for this country yet.')
    expect(screen.queryByTestId('co2-total')).toBeNull()
    expect(screen.queryByTestId('co2-sources')).toBeNull()
    expect(screen.queryByTestId('co2-method')).toBeNull()
  })

  it('flags carried-forward factors, sold certificates and partial periods', () => {
    mount(block({ certificateNote: true }), [
      { co2AvoidedKg: 3.4, co2FactorIds: [DE_2025.id], co2CarriedForward: true },
      { key: '2026-09-16', co2Unavailable: 'certificates-sold', co2UnavailableDays: 1 },
    ])
    expect(screen.getByTestId('co2-carried').textContent).toBe('The 2025 factor is used for 2026: no verified factor for 2026 is available yet.')
    expect(screen.getByTestId('co2-certificate')).toBeTruthy()
    expect(screen.getByTestId('co2-partial').textContent).toContain('No estimate for 1 day of this period: certificates for this generation were sold')
  })

  it('notes mixed methods and the site calendar when the view uses another zone', () => {
    render(
      <Provider store={store}>
        <I18nProvider>
          <Co2Estimate co2={block({ mixedMethod: true, timezone: 'Europe/Berlin' })} rows={[toRow(bucket({ co2AvoidedKg: 1, co2FactorIds: [DE_2025.id] }), NOW)]} res='day' viewTimezone='America/Los_Angeles' />
        </I18nProvider>
      </Provider>,
    )
    expect(screen.getByTestId('co2-mixed-method')).toBeTruthy()
    expect(screen.getByTestId('co2-site-calendar').textContent).toContain('Europe/Berlin')
  })

  it('is translated', () => {
    act(() => setLanguage('de'))
    mount(block(), [{ co2AvoidedKg: 3.4, co2FactorIds: [DE_2025.id] }])
    expect(screen.getByText('Geschätzt vermiedenes CO₂')).toBeTruthy()
    expect(screen.getByText('Schätzung')).toBeTruthy()
    expect(screen.getByTestId('co2-total').textContent).toBe('≈ 3,4 kg CO₂')
  })
})
