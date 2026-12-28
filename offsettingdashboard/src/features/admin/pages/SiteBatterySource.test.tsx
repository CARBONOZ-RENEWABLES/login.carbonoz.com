// @vitest-environment jsdom
import '../../../test/dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Provider } from 'react-redux'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider, setLanguage } from '../../../i18n'
import { baseAPI } from '../../../lib/api/api'
import { store } from '../../../lib/redux/store'
import { Call, stubApi } from '../../../test/fetch'
import { solarApi } from '../../solar/api'
import { SiteBatterySource } from './SiteParts'

type Site = { id: string; name: string; batterySource: 'INVERTER' | 'BMS' | null; bmsPowerPositive: 'CHARGING' | 'DISCHARGING' | null }
const DEFAULT_SITE: Site = { id: 'site-1', name: 'Test site', batterySource: null, bmsPowerPositive: null }

function mount(site: Site) {
  return render(
    <Provider store={store}>
      <I18nProvider>
        <SiteBatterySource site={site} />
      </I18nProvider>
    </Provider>,
  )
}

const patches = (calls: Call[]) => calls.filter((c) => c.method === 'PATCH')
const historyCalls = (calls: Call[]) => calls.filter((c) => c.method === 'GET' && c.url.includes('/solar/sites/site-1/history'))
const radio = (name: RegExp) => screen.getByRole('radio', { name })
const saveButton = () => screen.getByRole('button', { name: /save/i }) as HTMLButtonElement

beforeEach(() => {
  store.dispatch(baseAPI.util.resetApiState())
  act(() => setLanguage('en'))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('admin: site battery source dialog', () => {
  it('a default site shows the inverter; Save stays disabled until another source is chosen', async () => {
    stubApi(() => ({ body: { data: {} } }))
    mount(DEFAULT_SITE)
    expect(screen.getByTestId('site-battery-site-1').textContent).toContain('Inverter (default)')
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(await screen.findByText('Battery power source')).toBeTruthy()
    expect((radio(/Inverter \(default\)/) as HTMLInputElement).checked).toBe(true)
    expect(saveButton().disabled).toBe(true)
    fireEvent.click(radio(/positive = discharging/))
    expect(saveButton().disabled).toBe(false)
    // Back to the current value: nothing to save.
    fireEvent.click(radio(/Inverter \(default\)/))
    expect(saveButton().disabled).toBe(true)
  })

  it('saves BMS (+ = discharging) with the exact body, and refetches open battery charts of that site (F3)', async () => {
    const calls = stubApi((c) =>
      c.method === 'PATCH'
        ? { body: { data: { ...DEFAULT_SITE, batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' } } }
        : { body: { data: { series: [] } } },
    )
    // An open battery power chart of the same site.
    const chart = store.dispatch(
      solarApi.endpoints.getSolarHistory.initiate({ siteId: 'site-1', metric: 'battery_power_w', kind: 'SYSTEM', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }),
    )
    await waitFor(() => expect(historyCalls(calls)).toHaveLength(1))

    mount(DEFAULT_SITE)
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.click(await screen.findByRole('radio', { name: /positive = discharging/ }))
    fireEvent.click(saveButton())

    await waitFor(() => expect(patches(calls)).toHaveLength(1))
    expect(patches(calls)[0].url).toContain('/admin/sites/site-1')
    expect(JSON.parse(patches(calls)[0].body)).toEqual({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' })
    // The dialog closes on success…
    await waitFor(() => expect(screen.queryByText('Battery power source')).toBeNull())
    // …and the chart reads the site's new battery series.
    await waitFor(() => expect(historyCalls(calls)).toHaveLength(2))
    chart.unsubscribe()
  })

  it('switching a BMS site back to the inverter clears both fields', async () => {
    const calls = stubApi(() => ({ body: { data: DEFAULT_SITE } }))
    mount({ ...DEFAULT_SITE, batterySource: 'BMS', bmsPowerPositive: 'CHARGING' })
    expect(screen.getByTestId('site-battery-site-1').textContent).toContain('BMS, positive = charging')
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(((await screen.findByRole('radio', { name: /positive = charging/ })) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(radio(/Inverter \(default\)/))
    fireEvent.click(saveButton())
    await waitFor(() => expect(patches(calls)).toHaveLength(1))
    expect(JSON.parse(patches(calls)[0].body)).toEqual({ batterySource: null, bmsPowerPositive: null })
  })

  it('a refused change (no BMS power in the readings) keeps the dialog open and shows the reason', async () => {
    stubApi((c) =>
      c.method === 'PATCH'
        ? { status: 400, body: { message: 'This site’s readings carry no battery_bms_power_w: BMS cannot be selected', statusCode: 400 } }
        : { body: { data: {} } },
    )
    mount(DEFAULT_SITE)
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.click(await screen.findByRole('radio', { name: /positive = discharging/ }))
    fireEvent.click(saveButton())
    expect(await screen.findByText('Battery source not saved')).toBeTruthy()
    expect(await screen.findByText(/battery_bms_power_w/)).toBeTruthy()
    expect(screen.getByText('Battery power source')).toBeTruthy()
  })
})
