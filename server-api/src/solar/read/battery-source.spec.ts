import { toSolarBmsMessages } from '../normalize/ingest-readings.adapter';
import { normalizeSolarBms } from '../normalize/solarbms.normalizer';
import {
  batteryFigures,
  batteryText,
  SiteSnapshot,
} from '../../telegram/telegram-alerts';
import {
  applyBatterySource,
  applyBatterySourceToDevices,
  BatterySourceSetting,
  batteryPowerExpr,
  batterySourceKey,
  batterySourceOf,
  historySource,
  INVERTER_SOURCE,
  scaleStats,
} from './battery-source';

/** Solarblick's BMS: + = discharging (measured 4–5 Dec 2026 against the SOC). */
const BMS_PLUS_DISCHARGING: BatterySourceSetting = {
  source: 'BMS',
  bmsPositive: 'DISCHARGING',
};
/** A BMS that reports + = charging (other hardware). */
const BMS_PLUS_CHARGING: BatterySourceSetting = {
  source: 'BMS',
  bmsPositive: 'CHARGING',
};

/** SYSTEM metrics as the adapter stores them when both readings are present. */
const sys = (inverterW: number, bmsW?: number) => ({
  pv_power_w: 0,
  battery_power_w: inverterW,
  ...(bmsW !== undefined && { battery_bms_power_w: bmsW }),
  soc_pct: 40,
});

describe('battery source setting', () => {
  it('is INVERTER for every site without a setting (all existing sites)', () => {
    expect(batterySourceOf({})).toEqual(INVERTER_SOURCE);
    expect(batterySourceOf(null)).toEqual(INVERTER_SOURCE);
    expect(
      batterySourceOf({ batterySource: null, bmsPowerPositive: null }),
    ).toEqual(INVERTER_SOURCE);
    expect(batterySourceOf({ batterySource: 'INVERTER' })).toEqual(
      INVERTER_SOURCE,
    );
  });

  it('never guesses a BMS sign: BMS without a direction stays INVERTER', () => {
    expect(batterySourceOf({ batterySource: 'BMS' })).toEqual(INVERTER_SOURCE);
    expect(
      batterySourceOf({ batterySource: 'BMS', bmsPowerPositive: null }),
    ).toEqual(INVERTER_SOURCE);
  });

  it('reads BMS with its sign', () => {
    expect(
      batterySourceOf({
        batterySource: 'BMS',
        bmsPowerPositive: 'DISCHARGING',
      }),
    ).toEqual(BMS_PLUS_DISCHARGING);
  });

  it('has distinct cache keys per source and sign; INVERTER is the key of pre-existing cache rows', () => {
    expect(batterySourceKey(INVERTER_SOURCE)).toBe('INVERTER');
    expect(batterySourceKey(BMS_PLUS_DISCHARGING)).toBe('BMS:+DISCHARGING');
    expect(batterySourceKey(BMS_PLUS_CHARGING)).toBe('BMS:+CHARGING');
  });
});

describe('applyBatterySource (+ = charging after conversion)', () => {
  it('INVERTER leaves the metrics exactly as stored (same object)', () => {
    const m = sys(270, 240);
    expect(applyBatterySource('SYSTEM', m, INVERTER_SOURCE)).toBe(m);
  });

  it('charging: BMS −1,950 W (+ = discharging) → +1,950 W', () => {
    const out = applyBatterySource(
      'SYSTEM',
      sys(2000, -1950),
      BMS_PLUS_DISCHARGING,
    );
    expect(out.battery_power_w).toBe(1950);
    expect(out.battery_inverter_power_w).toBe(2000);
  });

  it('discharging: BMS +1,520 W → −1,520 W', () => {
    const out = applyBatterySource(
      'SYSTEM',
      sys(-1500, 1520),
      BMS_PLUS_DISCHARGING,
    );
    expect(out.battery_power_w).toBe(-1520);
  });

  it('standby: the inverters report their draw as +270 W "charging", the BMS a 240 W discharge → −240 W', () => {
    const stored = sys(270, 240);
    expect(
      applyBatterySource('SYSTEM', stored, INVERTER_SOURCE).battery_power_w,
    ).toBe(270);
    const out = applyBatterySource('SYSTEM', stored, BMS_PLUS_DISCHARGING);
    expect(out.battery_power_w).toBe(-240);
    expect(out.battery_inverter_power_w).toBe(270);
    // Stored metrics are never changed.
    expect(stored.battery_power_w).toBe(270);
  });

  it('a BMS with + = charging is used as is', () => {
    expect(
      applyBatterySource('SYSTEM', sys(-500, 480), BMS_PLUS_CHARGING)
        .battery_power_w,
    ).toBe(480);
  });

  it('without a BMS reading the battery power is missing, never the inverter value', () => {
    const out = applyBatterySource('SYSTEM', sys(300), BMS_PLUS_DISCHARGING);
    expect(out).not.toHaveProperty('battery_power_w');
    // Not relabelled either: without a BMS reading the stored value may be
    // the inverters' or an unconverted BMS reading.
    expect(out).not.toHaveProperty('battery_inverter_power_w');
    expect(out.soc_pct).toBe(40);
  });

  it('BATTERY device: power_w from bms_power_w; the inverter value under its explicit name', () => {
    const bank = { power_w: 270, bms_power_w: 240, soc_pct: 40 };
    const out = applyBatterySource('BATTERY', bank, BMS_PLUS_DISCHARGING);
    expect(out).toMatchObject({
      power_w: -240,
      battery_inverter_power_w: 270,
      bms_power_w: 240,
    });
    // `inverter_power_w` means an inverter's output power: never used here.
    expect(out).not.toHaveProperty('inverter_power_w');
  });

  it('BATTERY device without bms_power_w (F1): power missing, no fallback to the stored value', () => {
    // The battery bank on a reading where the BMS value was not reported:
    // power_w is the inverters' value (standby counted as charging).
    const bank = { power_w: 270, soc_pct: 40 };
    const out = applyBatterySource('BATTERY', bank, BMS_PLUS_DISCHARGING);
    expect(out).not.toHaveProperty('power_w');
    expect(out).not.toHaveProperty('battery_inverter_power_w');
    expect(out.soc_pct).toBe(40);
    // A pack's own power is an unconverted BMS reading: also missing.
    expect(
      applyBatterySource('BATTERY', { power_w: -900 }, BMS_PLUS_CHARGING),
    ).not.toHaveProperty('power_w');
    // INVERTER source: unchanged, same object.
    expect(applyBatterySource('BATTERY', bank, INVERTER_SOURCE)).toBe(bank);
    expect(bank.power_w).toBe(270);
  });

  it('other device kinds are never changed', () => {
    const inv = { battery_power_w: 45, pv_power_w: 0 };
    expect(applyBatterySource('INVERTER', inv, BMS_PLUS_DISCHARGING)).toBe(inv);
  });

  it('per site: the same readings give each site its own configured value', () => {
    const devices = [
      { kind: 'SYSTEM', metrics: sys(270, 240) },
      { kind: 'INVERTER', metrics: { battery_power_w: 45 } },
    ];
    const siteA = applyBatterySourceToDevices(devices, INVERTER_SOURCE);
    const siteB = applyBatterySourceToDevices(devices, BMS_PLUS_DISCHARGING);
    expect(siteA).toBe(devices);
    expect(siteA[0].metrics.battery_power_w).toBe(270);
    expect(siteB[0].metrics.battery_power_w).toBe(-240);
    expect(siteB[1].metrics).toBe(devices[1].metrics);
  });
});

describe('charts and energy history', () => {
  it('maps the battery power series to the BMS reading; the inverter series stays reachable', () => {
    expect(historySource('SYSTEM', 'battery_power_w', INVERTER_SOURCE)).toEqual(
      {
        metric: 'battery_power_w',
        factor: 1,
      },
    );
    expect(
      historySource('SYSTEM', 'battery_power_w', BMS_PLUS_DISCHARGING),
    ).toEqual({
      metric: 'battery_bms_power_w',
      factor: -1,
    });
    expect(
      historySource('SYSTEM', 'battery_power_w', BMS_PLUS_CHARGING),
    ).toEqual({
      metric: 'battery_bms_power_w',
      factor: 1,
    });
    expect(
      historySource('SYSTEM', 'battery_inverter_power_w', BMS_PLUS_DISCHARGING),
    ).toEqual({ metric: 'battery_power_w', factor: 1 });
    expect(historySource('BATTERY', 'power_w', BMS_PLUS_DISCHARGING)).toEqual({
      metric: 'bms_power_w',
      factor: -1,
    });
    expect(
      historySource(
        'BATTERY',
        'battery_inverter_power_w',
        BMS_PLUS_DISCHARGING,
      ),
    ).toEqual({ metric: 'power_w', factor: 1 });
    expect(historySource('SYSTEM', 'pv_power_w', BMS_PLUS_DISCHARGING)).toEqual(
      {
        metric: 'pv_power_w',
        factor: 1,
      },
    );
  });

  it('negating a bucket swaps min and max', () => {
    expect(scaleStats({ avg: 100, min: -50, max: 300, n: 4 }, -1)).toEqual({
      avg: -100,
      min: -300,
      max: 50,
      n: 4,
    });
    const r = { avg: 1, min: 0, max: 2 };
    expect(scaleStats(r, 1)).toBe(r);
  });

  it('energy pipeline expression: INVERTER reads the stored field as before; BMS converts and keeps missing missing', () => {
    expect(batteryPowerExpr(INVERTER_SOURCE)).toBe('$metrics.battery_power_w');
    expect(batteryPowerExpr(BMS_PLUS_DISCHARGING)).toEqual({
      $cond: [
        { $isNumber: '$metrics.battery_bms_power_w' },
        { $multiply: ['$metrics.battery_bms_power_w', -1] },
        null,
      ],
    });
  });
});

describe('Solarblick-shaped reading through the real adapter (SYNTHETIC values, real names)', () => {
  const ts = '2026-12-05T02:00:00Z';
  /** One night-time reading: 6 inverters idle, the BMS sees a small discharge. */
  const reading = {
    'battery.power_w': 240,
    'battery.state_of_charge_pct': 41,
    'inverter.total.battery_power_w': 270,
    'inverter.total.load_power_w': 230,
    'inverter.total.pv_power_w': 0,
  };
  const normalized = () => {
    const [msg] = toSolarBmsMessages('s', '1-0', {
      site: 'solarblick-main',
      readings: [{ ts, metrics: reading }],
      meta: {},
    });
    return normalizeSolarBms(msg, new Date(ts));
  };

  it('stores both values; the setting decides which one is the battery power', () => {
    const system =
      normalized().samples.find((s) => s.kind === 'SYSTEM')?.metrics ?? {};
    expect(system).toMatchObject({
      battery_power_w: 270,
      battery_bms_power_w: 240,
    });
    expect(
      applyBatterySource('SYSTEM', system, INVERTER_SOURCE).battery_power_w,
    ).toBe(270);
    expect(
      applyBatterySource('SYSTEM', system, BMS_PLUS_DISCHARGING)
        .battery_power_w,
    ).toBe(-240);
  });

  it('Telegram: the same idle night reads "charging" from the inverters and "discharging" from the BMS', () => {
    const n = normalized();
    const snapshot = (s: BatterySourceSetting): SiteSnapshot => ({
      siteId: 'site',
      siteName: 'Solarblick',
      timezone: 'Europe/Berlin',
      updatedAt: ts,
      installations: [{ id: 'i1', name: 'Pi', active: true }],
      devices: applyBatterySourceToDevices(
        n.samples.map((d) => ({
          installationId: 'i1',
          kind: d.kind as 'SYSTEM',
          externalId: d.externalId,
          ts,
          metrics: d.metrics as Record<string, unknown>,
        })),
        s,
      ),
      alarms: [],
    });
    const now = Date.parse(ts) + 5_000;
    expect(batteryFigures(snapshot(INVERTER_SOURCE), now).powerW).toBe(270);
    expect(batteryFigures(snapshot(BMS_PLUS_DISCHARGING), now).powerW).toBe(
      -240,
    );
    const inverterText = batteryText(snapshot(INVERTER_SOURCE), now);
    const bmsText = batteryText(snapshot(BMS_PLUS_DISCHARGING), now);
    expect(inverterText).toMatch(/Power: charging/);
    expect(inverterText).not.toMatch(/discharging/);
    expect(bmsText).toMatch(/Power: discharging/);
  });

  it('F1: a reading without the BMS value has no battery power in BMS mode (no fallback to the battery bank)', () => {
    const withoutBms = Object.fromEntries(
      Object.entries(reading).filter(([k]) => k !== 'battery.power_w'),
    );
    const [msg] = toSolarBmsMessages('s', '1-1', {
      site: 'solarblick-main',
      readings: [{ ts, metrics: withoutBms }],
      meta: {},
    });
    const samples = normalizeSolarBms(msg, new Date(ts)).samples;
    const devices = (s: BatterySourceSetting) =>
      applyBatterySourceToDevices(
        samples.map((d) => ({
          installationId: 'i1',
          kind: d.kind as 'SYSTEM',
          externalId: d.externalId,
          ts,
          metrics: d.metrics as Record<string, unknown>,
        })),
        s,
      );
    const snapshot = (s: BatterySourceSetting): SiteSnapshot => ({
      siteId: 'site',
      siteName: 'Solarblick',
      timezone: 'Europe/Berlin',
      updatedAt: ts,
      installations: [{ id: 'i1', name: 'Pi', active: true }],
      devices: devices(s),
      alarms: [],
    });
    const now = Date.parse(ts) + 5_000;
    // The inverters' "charging" standby stays the inverter source's value…
    expect(batteryFigures(snapshot(INVERTER_SOURCE), now).powerW).toBe(270);
    // …and is never shown as the BMS source's value.
    expect(
      batteryFigures(snapshot(BMS_PLUS_DISCHARGING), now).powerW,
    ).toBeNull();
    expect(batteryText(snapshot(BMS_PLUS_DISCHARGING), now)).not.toMatch(
      /Power: charging/,
    );
    for (const d of devices(BMS_PLUS_DISCHARGING))
      if (d.kind === 'SYSTEM' || d.kind === 'BATTERY') {
        expect(d.metrics).not.toHaveProperty('battery_power_w');
        expect(d.metrics).not.toHaveProperty('power_w');
      }
  });
});
