// @vitest-environment jsdom
import '../../../test/dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Provider } from 'react-redux'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider, setLanguage } from '../../../i18n'
import { baseAPI } from '../../../lib/api/api'
import { store } from '../../../lib/redux/store'
import { stubApi } from '../../../test/fetch'
import { SiteCo2Location } from './SiteCo2Location'

const mount = (site: { id: string; name: string; countryCode: string | null; gridRegion: string | null }) =>
  render(
    <Provider store={store}>
      <I18nProvider>
        <SiteCo2Location site={site} />
      </I18nProvider>
    </Provider>,
  )

beforeEach(() => {
  store.dispatch(baseAPI.util.resetApiState())
  act(() => setLanguage('en'))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('admin: site CO₂ country', () => {
  it('a site without country says CO₂ is unavailable', () => {
    stubApi(() => ({ body: { data: {} } }))
    mount({ id: 's1', name: 'Kigali', countryCode: null, gridRegion: null })
    expect(screen.getByTestId('site-co2-s1').textContent).toContain('Not set · no CO₂')
  })

  it('rejects a region of another country before saving, then sends the PATCH', async () => {
    const calls = stubApi((c) => ({ body: { data: c.url.includes('/co2/reference') ? { countries: ['MY', 'TH'], units: ['g/kWh'] } : {} } }))
    mount({ id: 's1', name: 'Kota Kinabalu', countryCode: 'MY', gridRegion: null })
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    const region = screen.getByPlaceholderText('MY-NAME')
    fireEvent.change(region, { target: { value: 'TH-NORTH' } })
    expect(screen.getByText(/Use the form MY-NAME/)).toBeTruthy()
    expect((screen.getByRole('button', { name: /save/i }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(region, { target: { value: 'my-sabah' } })
    fireEvent.click(screen.getByRole('button', { name: /save/i }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true))
    const patch = calls.find((c) => c.method === 'PATCH')!
    expect(patch.url).toContain('/admin/sites/s1')
    expect(JSON.parse(patch.body)).toEqual({ countryCode: 'MY', gridRegion: 'MY-SABAH' })
  })
})
