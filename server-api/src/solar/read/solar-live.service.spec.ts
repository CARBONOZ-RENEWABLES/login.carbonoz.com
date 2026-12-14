import { Subscription } from 'rxjs';
import { SolarLiveService } from './solar-live.service';

/**
 * An open live stream picks up a changed battery source without
 * reconnecting: the setting is re-read with the installation list (every
 * 30 s), not on every 1-second tick.
 */
describe('SolarLiveService: battery source of open streams', () => {
  let setting: {
    batterySource: string | null;
    bmsPowerPositive: string | null;
  };
  let sub: Subscription | undefined;

  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date('2026-12-05T02:00:00Z'),
      doNotFake: ['setImmediate', 'nextTick'],
    });
    setting = { batterySource: null, bmsPowerPositive: null };
  });
  afterEach(() => {
    sub?.unsubscribe();
    jest.useRealTimers();
  });

  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  /** RxJS schedules even the first tick on a (faked) timer. */
  const start = async () => {
    jest.advanceTimersByTime(1);
    await flush();
  };
  /** Advances the clock second by second, letting each tick's read finish. */
  const advance = async (ms: number) => {
    for (let t = 0; t < ms; t += 1000) {
      jest.advanceTimersByTime(1000);
      await flush();
    }
  };

  it('switches an open stream to the BMS value within the refresh interval', async () => {
    const findUnique = jest.fn(async () => ({ ...setting }));
    const prisma = {
      installation: { findMany: jest.fn(async () => [{ id: 'i1' }]) },
      site: { findUnique },
    };
    const redis = {
      ready: true,
      raw: {
        hGetAll: jest.fn(async () => ({
          'SYSTEM|sys': JSON.stringify({
            kind: 'SYSTEM',
            externalId: 'sys',
            ts: '2026-12-05T01:59:58Z',
            // Standby: inverters +270 W "charging", BMS +240 W (+ = discharging).
            metrics: { battery_power_w: 270, battery_bms_power_w: 240 },
          }),
        })),
      },
    };
    const live = new SolarLiveService(prisma as never, redis as never);
    const snapshots: Record<string, unknown>[] = [];
    sub = live.stream('site-1').subscribe((e) => {
      if (e.type === 'snapshot')
        snapshots.push(
          (e.data as { devices: { metrics: Record<string, unknown> }[] })
            .devices[0].metrics,
        );
    });

    await start();
    expect(snapshots).toEqual([
      { battery_power_w: 270, battery_bms_power_w: 240 },
    ]);

    // The admin switches the site; the stream stays open.
    setting = { batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' };
    await advance(10_000);
    expect(snapshots).toHaveLength(1); // not re-read on every tick

    await advance(25_000);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toEqual({
      battery_power_w: -240,
      battery_inverter_power_w: 270,
      battery_bms_power_w: 240,
    });
    // ~35 ticks, two reads of the setting.
    expect(findUnique).toHaveBeenCalledTimes(2);

    // And back to the default.
    setting = { batterySource: null, bmsPowerPositive: null };
    await advance(31_000);
    expect(snapshots[snapshots.length - 1]).toEqual({
      battery_power_w: 270,
      battery_bms_power_w: 240,
    });
  });

  it('BMS site, frame without the BMS value: no battery power at all (F1)', async () => {
    setting = { batterySource: 'BMS', bmsPowerPositive: 'DISCHARGING' };
    const prisma = {
      installation: { findMany: jest.fn(async () => [{ id: 'i1' }]) },
      site: { findUnique: jest.fn(async () => ({ ...setting })) },
    };
    const redis = {
      ready: true,
      raw: {
        hGetAll: jest.fn(async () => ({
          'SYSTEM|sys': JSON.stringify({
            kind: 'SYSTEM',
            externalId: 'sys',
            ts: '2026-12-05T01:59:58Z',
            metrics: { battery_power_w: 270, soc_pct: 41 },
          }),
          'BATTERY|battery-bank': JSON.stringify({
            kind: 'BATTERY',
            externalId: 'battery-bank',
            ts: '2026-12-05T01:59:58Z',
            metrics: { power_w: 270, soc_pct: 41 },
          }),
        })),
      },
    };
    const live = new SolarLiveService(prisma as never, redis as never);
    let devices: { kind: string; metrics: Record<string, unknown> }[] = [];
    sub = live.stream('site-2').subscribe((e) => {
      if (e.type === 'snapshot')
        devices = (e.data as { devices: typeof devices }).devices;
    });
    await start();
    expect(devices).toHaveLength(2);
    for (const d of devices) {
      expect(d.metrics).toEqual({ soc_pct: 41 });
    }
  });
});
