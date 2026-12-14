// @vitest-environment jsdom
import '../../../test/dom'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Provider } from 'react-redux'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider, setLanguage } from '../../../i18n'
import { baseAPI } from '../../../lib/api/api'
import { store } from '../../../lib/redux/store'
import { stubApi } from '../../../test/fetch'
import type { EnergyBucket, EnergyHistory as History } from '../api'
import { EnergyHistory } from './EnergyHistory'

const day = (key: string, over: Partial<EnergyBucket> = {}): EnergyBucket => ({
  key,
  start: `${key}T00:00:00.000Z`,
  end: `${key}T23:59:59.000Z`,
  partial: false,
  expectedHours: 24,
  completeness: 1,
  pvKwh: null,
  loadKwh: null,
  gridPositiveKwh: null,
  gridNegativeKwh: null,
  batteryPositiveKwh: null,
  batteryNegativeKwh: null,
  ...over,
})

function history(range: History['range'], buckets: EnergyBucket[], over: Partial<History> = {}): History {
  return {
    range,
    resolution: range === '30d' ? 'day' : range === '1y' ? 'month' : 'year',
    timezone: 'Europe/Berlin',
    anchor: buckets[buckets.length - 1]?.key ?? '2026-09-30',
    previousAnchor: '2026-08-31',
    nextAnchor: null,
    firstDataAt: '2026-09-01T08:00:00.000Z',
    installations: 1,
    sources: { device: 'SYSTEM', pv: 'pv_power_w', load: 'load_power_w', grid: 'grid_power_w', battery: 'battery_power_w' },
    method: 'hourly-average-power',
    buckets,
    ...over,
  }
}

const DAYS = [
  day('2026-08-28', { pvKwh: 41.289, loadKwh: 14.192, gridPositiveKwh: 1.064, gridNegativeKwh: 20.5, batteryPositiveKwh: 31.852, batteryNegativeKwh: 7.459 }),
  day('2026-08-29'), // no readings at all
  day('2026-08-30', { pvKwh: 12, loadKwh: 6, gridPositiveKwh: null, gridNegativeKwh: null, completeness: 0.5 }),
]
const MONTHS = [day('2026-08', { pvKwh: 900.4, loadKwh: 400 }), day('2026-09', { pvKwh: 1234.5, loadKwh: 500, gridPositiveKwh: 50, gridNegativeKwh: 600 })]

function mount() {
  return render(
    <Provider store={store}>
      <I18nProvider>
        <EnergyHistory siteId='site-1' />
      </I18nProvider>
    </Provider>,
  )
}

beforeEach(() => {
  store.dispatch(baseAPI.util.resetApiState())
  act(() => setLanguage('en'))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('energy history view', () => {
  it('shows a loading state, then the real API data in a localized table (German)', async () => {
    act(() => setLanguage('de'))
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    const calls = stubApi(async (c) => {
      await gate
      return { body: { data: c.url.includes('range=1y') ? history('1y', MONTHS) : history('30d', DAYS) } }
    })
    mount()
    // No section-level spinner: the page shows the only loading screen.
    expect(screen.queryByRole('status')).toBeNull()
    release()

    const table = await screen.findByTestId('energy-table')
    expect(calls[0].url).toContain('/v1/solar/sites/site-1/energy?range=30d')
    const t = within(table.querySelector('tbody')!)
    const head = within(table.querySelector('thead')!)
    // Column headers.
    for (const h of ['Datum', 'PV', 'Verbrauch', 'Netzbezug', 'Batterie geladen', 'Batterie entladen', 'PV-Deckung']) expect(head.getByText(h)).toBeTruthy()
    // Values straight from the API, German number format.
    expect(t.getByText('41,289 kWh')).toBeTruthy()
    expect(t.getByText('14,192 kWh')).toBeTruthy()
    expect(t.getByText('1,064 kWh')).toBeTruthy()
    expect(t.getByText('31,852 kWh')).toBeTruthy()
    expect(t.getByText('7,459 kWh')).toBeTruthy()
    expect(t.getByText(/92,5\s%/)).toBeTruthy()
    // A day without readings: no invented zeros.
    expect(t.getByText('Keine Daten')).toBeTruthy()
    expect(t.queryByText('0,000 kWh')).toBeNull()
    expect(t.getByText('unvollständig')).toBeTruthy()
    // Charts for the daily view, with Grafana-style legend tables.
    expect(screen.getByText('PV und Verbrauch (täglich)')).toBeTruthy()
    expect(screen.getByText('PV-Deckung (täglich)')).toBeTruthy()
    const legends = screen.getAllByTestId('grafana-legend')
    expect(legends).toHaveLength(3)
    const pvLegend = within(legends[0])
    expect(pvLegend.getByText('Mittel')).toBeTruthy()
    // PV: 41.289 and 12 kWh on two days → max 41,3 · total 53,3 (gaps excluded).
    expect(pvLegend.getAllByText('41,3 kWh').length).toBeGreaterThan(0)
    expect(pvLegend.getByText('53,3 kWh')).toBeTruthy()
    // Clicking a legend row hides that series (and marks it).
    const pvToggle = pvLegend.getByRole('button', { name: /PV/ })
    fireEvent.click(pvToggle)
    expect(pvToggle.getAttribute('aria-pressed')).toBe('false')

    // 1 year → monthly aggregation from the API.
    fireEvent.click(screen.getByRole('radio', { name: '1 Jahr' }))
    await waitFor(() => expect(screen.getByText('Monatliche PV-Erzeugung')).toBeTruthy())
    expect(calls.some((c) => c.url.includes('range=1y'))).toBe(true)
    const body = within(screen.getByTestId('energy-table').querySelector('tbody')!)
    expect(body.getByText('1.234,5 kWh')).toBeTruthy()
    expect(body.getByText('September 2026')).toBeTruthy()
  })

  it('daily "All energy" card: load, solar and grid areas and the days newest first, gaps as "—"', async () => {
    const calls = stubApi(() => ({ body: { data: history('30d', DAYS) } }))
    mount()
    const table = await screen.findByRole('table', { name: 'All energy (daily)' })
    const head = within(table.querySelector('thead')!)
    for (const h of ['Consumption', 'PV', 'Battery charged', 'Battery discharged', 'Grid import', 'Grid export']) expect(head.getByText(h)).toBeTruthy()
    const rows = table.querySelectorAll('tbody tr')
    expect(rows).toHaveLength(3)
    // Newest first: 30 Aug (half a day), 29 Aug (nothing), 28 Aug.
    expect([...rows[0].querySelectorAll('td')].map((c) => c.textContent)).toEqual(['6.0 kWh', '12.0 kWh', '—', '—', '—', '—'])
    expect(rows[0].className).toContain('text-muted') // incomplete day
    expect([...rows[1].querySelectorAll('td')].every((c) => c.textContent === '—')).toBe(true)
    expect([...rows[2].querySelectorAll('td')].map((c) => c.textContent)).toEqual(['14.2 kWh', '41.3 kWh', '31.9 kWh', '7.5 kWh', '1.1 kWh', '20.5 kWh'])

    // Its arrows move the period like the buttons above; "later" is off at the newest period.
    const earlier = screen.getAllByRole('button', { name: 'Earlier period' })
    const later = screen.getAllByRole('button', { name: 'Later period' })
    expect(earlier).toHaveLength(2)
    expect((later[1] as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(earlier[1])
    await waitFor(() => expect(calls.some((c) => c.url.includes('anchor=2026-08-31'))).toBe(true))
  })

  it('the monthly view keeps its "All energy" bar chart (no day table)', async () => {
    stubApi((c) => ({ body: { data: c.url.includes('range=1y') ? history('1y', MONTHS) : history('30d', DAYS) } }))
    mount()
    await screen.findByRole('table', { name: 'All energy (daily)' })
    fireEvent.click(screen.getByRole('radio', { name: '1 year' }))
    await waitFor(() => expect(screen.getByText('All energy (monthly)')).toBeTruthy())
    expect(screen.queryByRole('table', { name: 'All energy (daily)' })).toBeNull()
    expect(screen.queryByRole('table', { name: 'All energy (monthly)' })).toBeNull()
  })

  it('renders English labels and the 10-year view', async () => {
    stubApi((c) => ({ body: { data: c.url.includes('range=10y') ? history('10y', [day('2025', { pvKwh: 9000, loadKwh: 4000, gridPositiveKwh: 800, gridNegativeKwh: 3000 }), day('2026', { pvKwh: 7000 })]) : history('30d', DAYS) } }))
    mount()
    await screen.findByTestId('energy-table')
    expect(screen.getAllByText('41.289 kWh').length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('radio', { name: '10 years' }))
    await waitFor(() => expect(screen.getByText('Yearly PV production')).toBeTruthy())
    const t = within(screen.getByTestId('energy-table').querySelector('tbody')!)
    expect(within(screen.getByTestId('energy-table').querySelector('thead')!).getByText('Year')).toBeTruthy()
    expect(t.getByText('9,000 kWh')).toBeTruthy()
    expect(t.getByText('80.0%')).toBeTruthy() // (4000 − 800) / 4000
  })

  it('shows the empty state when the site has no energy readings', async () => {
    stubApi(() => ({ body: { data: history('30d', [day('2026-09-29'), day('2026-09-30')], { firstDataAt: null }) } }))
    mount()
    expect(await screen.findByText('No energy data for this period')).toBeTruthy()
    expect(screen.queryByTestId('energy-table')).toBeNull()
  })

  it('shows an error state with retry when the API fails', async () => {
    let fail = true
    stubApi(() => (fail ? { status: 500, body: { message: 'boom' } } : { body: { data: history('30d', DAYS) } }))
    mount()
    expect(await screen.findByText('Could not load the energy history')).toBeTruthy()
    fail = false
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))
    expect(await screen.findByTestId('energy-table')).toBeTruthy()
  })

  it('offers a card list for phones instead of a wide table', async () => {
    stubApi(() => ({ body: { data: history('30d', DAYS) } }))
    mount()
    const cards = await screen.findByTestId('energy-cards')
    expect(cards.className).toContain('sm:hidden')
    expect(screen.getByTestId('energy-table').className).toMatch(/hidden.*sm:block/)
    // Three periods plus the totals card.
    expect(within(cards).getAllByRole('listitem')).toHaveLength(4)
  })

  it('sorts columns and exports the table as CSV and PDF', async () => {
    stubApi(() => ({ body: { data: history('30d', DAYS) } }))
    const blobs: Blob[] = []
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (b: Blob) => (blobs.push(b), 'blob:x'), revokeObjectURL: () => undefined }))
    const pdf = vi.fn(async () => undefined)
    vi.doMock('../energyPdf', () => ({ exportPdf: pdf }))
    mount()
    const table = await screen.findByTestId('energy-table')
    const firstRow = () => table.querySelector('tbody tr')!.textContent
    // Newest first by default; sort by PV (descending) puts the 41.289 kWh day first.
    expect(firstRow()).toContain('30/08/2026')
    fireEvent.click(within(table.querySelector('thead')!).getByRole('button', { name: /PV$/ }))
    expect(firstRow()).toContain('41.289 kWh')
    expect(table.querySelector('th[aria-sort="descending"]')).toBeTruthy()
    // Totals row.
    expect(within(screen.getByTestId('energy-totals')).getByText('53.289 kWh')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Export/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }))
    expect(blobs).toHaveLength(1)
    const csv = await new Promise<string>((ok) => {
      const r = new FileReader()
      r.onload = () => ok(String(r.result))
      r.readAsText(blobs[0])
    })
    expect(csv).toContain('Date,PV (kWh),Consumption (kWh),Grid import (kWh),Grid export (kWh),Battery charged (kWh),Battery discharged (kWh),PV coverage (%)')
    expect(csv).toContain('2026-08-28,41.289,14.192,1.064,20.500,31.852,7.459,92.5')
    expect(csv).toContain('2026-08-29,,,,,,,')

    fireEvent.click(screen.getByRole('button', { name: /Export/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /PDF/ }))
    await waitFor(() => expect(pdf).toHaveBeenCalledTimes(1))
    const report = (pdf.mock.calls[0] as unknown as [{ head: string[]; body: string[][]; foot: string[]; filename: string }])[0]
    expect(report.head[0]).toBe('Date')
    expect(report.body).toHaveLength(3)
    expect(report.body[0][1]).toBe('41.289 kWh')
    expect(report.foot[0]).toBe('Total')
    expect(report.filename).toMatch(/^carbonoz-energy-.*\.pdf$/)
    vi.doUnmock('../energyPdf')
  })

  it("uses the API's calendar (viewer's profile zone) on screen and in both exports, labelled", async () => {
    stubApi(() => ({ body: { data: history('30d', DAYS, { timezone: 'Africa/Kigali', timezoneSource: 'profile', siteTimezone: 'Europe/Berlin' }) } }))
    const blobs: Blob[] = []
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (b: Blob) => (blobs.push(b), 'blob:x'), revokeObjectURL: () => undefined }))
    const pdf = vi.fn(async () => undefined)
    vi.doMock('../energyPdf', () => ({ exportPdf: pdf }))
    mount()
    await screen.findByTestId('energy-table')
    expect(screen.getAllByText(/Africa\/Kigali \(your profile\)/).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: /Export/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }))
    const csv = await new Promise<string>((ok) => {
      const r = new FileReader()
      r.onload = () => ok(String(r.result))
      r.readAsText(blobs[0])
    })
    expect(csv).toContain('# Time zone: Africa/Kigali (your profile)')
    // "Generated" is written in that zone and says so, not in the browser's zone.
    const generated = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Kigali' }).format(new Date())
    expect(csv).toContain(`# Generated: ${generated} (Africa/Kigali)`)

    fireEvent.click(screen.getByRole('button', { name: /Export/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /PDF/ }))
    await waitFor(() => expect(pdf).toHaveBeenCalledTimes(1))
    const report = (pdf.mock.calls[0] as unknown as [{ meta: string[] }])[0]
    expect(report.meta).toContain('Time zone: Africa/Kigali (your profile)')
    expect(report.meta.some((m) => m.endsWith('(Africa/Kigali)'))).toBe(true)
    vi.doUnmock('../energyPdf')
  })
})

describe('battery data start (BMS source)', () => {
  it('explains that battery energy before the BMS start is missing, in the site calendar', async () => {
    const days = [
      day('2026-10-19', { pvKwh: 20, loadKwh: 10, batteryCompleteness: 0 }),
      day('2026-10-21', { pvKwh: 22, loadKwh: 11, batteryPositiveKwh: 9.5, batteryNegativeKwh: 8.1, batteryCompleteness: 1 }),
    ]
    stubApi(() => ({
      body: {
        data: history('30d', days, {
          firstDataAt: '2026-09-29T10:00:00.000Z',
          batterySource: { source: 'BMS', bmsPositive: 'DISCHARGING' },
          batteryDataFrom: '2026-10-20T19:57:52.000Z',
          sources: { device: 'SYSTEM', pv: 'pv_power_w', load: 'load_power_w', grid: 'grid_power_w', battery: 'battery_bms_power_w' },
        }),
      },
    }))
    mount()
    const note = await screen.findByTestId('battery-data-notice')
    expect(note.textContent).toMatch(/battery management system \(BMS\)/)
    // 19:57 UTC = 21:57 in Berlin (still summer time on 20 Oct).
    expect(note.textContent).toMatch(/20 October 2026/)
    expect(note.textContent).toMatch(/21:57/)
    expect(note.textContent).toMatch(/missing \(—\), not as zero/)
  })

  it('shows nothing for an inverter-sourced site', async () => {
    stubApi(() => ({ body: { data: history('30d', [day('2026-10-21', { pvKwh: 22, batteryPositiveKwh: 9.5 })], { batterySource: { source: 'INVERTER' } }) } }))
    mount()
    await screen.findByTestId('energy-table')
    expect(screen.queryByTestId('battery-data-notice')).toBeNull()
  })
})
