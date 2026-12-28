import { describe, expect, it } from 'vitest'
import { co2Error, factorInputOf, factorProblems, regionProblem } from './co2Model'

describe('admin CO₂ helpers', () => {
  it('checks grid regions like the API: "<COUNTRY>-NAME"', () => {
    expect(regionProblem('MY', 'MY-SABAH')).toBeNull()
    expect(regionProblem('MY', 'my-sabah')).toBeNull()
    expect(regionProblem('MY', '')).toBeNull()
    expect(regionProblem('MY', 'TH-NORTH')).toMatch(/MY-NAME/)
    expect(regionProblem('MY', 'MY SABAH')).toMatch(/MY-NAME/)
  })

  it('requires every field the dashboard shows with a factor', () => {
    const empty = factorProblems(factorInputOf())
    expect(empty).toEqual(expect.arrayContaining(['Country: two-letter ISO code.', 'Publisher is required.', 'Source URL is required.', 'Table / page is required.', 'Licence is required.']))
    const ok = { ...factorInputOf(), countryCode: 'DE', value: 344, publisher: 'UBA', title: 'T', sourceUrl: 'https://x.example', sourceLocator: 'Tab. 1', licence: 'not stated' }
    expect(factorProblems(ok)).toEqual([])
    expect(factorProblems({ ...ok, origin: 'DERIVED' })).toEqual(['Derived factors need the derivation (formula and input figures).'])
    expect(factorProblems({ ...ok, gridRegion: 'FR-X' })[0]).toMatch(/Grid region/)
  })

  it('new drafts are never displayable by default', () => {
    expect(factorInputOf().displayPermitted).toBe(false)
  })

  it('shows the server reason, also for 403 (two-admin rule)', () => {
    expect(co2Error({ status: 403, data: { message: 'The creator of a factor may not verify it' } })).toBe('The creator of a factor may not verify it')
    expect(co2Error({ status: 403, data: {} })).toMatch(/administrator/)
    expect(co2Error({ data: { message: ['a', 'b'] } })).toBe('a; b')
  })
})
