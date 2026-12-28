import { describe, expect, it } from 'vitest'
import { BATTERY_SOURCE_CHOICES, batterySourceBody, batterySourceChoice } from './model'

describe('site battery source (admin)', () => {
  it('shows the default for every site without a setting, like the server', () => {
    expect(batterySourceChoice({})).toBe('INVERTER')
    expect(batterySourceChoice({ batterySource: null, bmsPowerPositive: null })).toBe('INVERTER')
    // BMS without a sign is not usable: the server treats it as the default too.
    expect(batterySourceChoice({ batterySource: 'BMS', bmsPowerPositive: null })).toBe('INVERTER')
  })

  it('reads and writes BMS with its sign', () => {
    expect(batterySourceChoice({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' })).toBe('BMS:DISCHARGING')
    expect(batterySourceChoice({ batterySource: 'BMS', bmsPowerPositive: 'CHARGING' })).toBe('BMS:CHARGING')
    expect(batterySourceBody('BMS:DISCHARGING')).toEqual({ batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' })
    expect(batterySourceBody('BMS:CHARGING')).toEqual({ batterySource: 'BMS', bmsPowerPositive: 'CHARGING' })
  })

  it('choosing the inverter clears both fields (back to the default)', () => {
    expect(batterySourceBody('INVERTER')).toEqual({ batterySource: null, bmsPowerPositive: null })
  })

  it('offers exactly the three choices, the default first', () => {
    expect(BATTERY_SOURCE_CHOICES.map((c) => c.value)).toEqual(['INVERTER', 'BMS:DISCHARGING', 'BMS:CHARGING'])
  })
})
