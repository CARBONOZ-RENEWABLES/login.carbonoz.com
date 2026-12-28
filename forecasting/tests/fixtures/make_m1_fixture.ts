/**
 * Writes tests/fixtures/m1_series_v1.json with the REAL M1 builder
 * (server-api/src/intelligence/feature-view), so the Python loader is
 * tested against what the platform produces. Synthetic rows, no database.
 *
 *   cd server-api && npx ts-node -r tsconfig-paths/register \
 *     ../forecasting/tests/fixtures/make_m1_fixture.ts
 */
import { writeFileSync } from 'fs';
import { join } from 'path';
import { hourSlots } from 'src/intelligence/feature-view/local-hour';
import {
  buildSiteHours,
  FEATURE_VIEW_VERSION,
  InstallationHourRow,
} from 'src/intelligence/feature-view/site-hour';

const TZ = 'Europe/Berlin';
// Includes the autumn DST change (a 25-hour day).
const slots = hourSlots('2026-10-24', '2026-10-26', TZ, new Date('2030-01-01'));
const rows: InstallationHourRow[] = slots
  .filter((_, i) => i % 13 !== 5) // some hours without readings
  .map((s, i) => ({
    _id: { i: 'inst', h: s.key },
    samples: 360,
    first: { $date: s.start.toISOString() },
    last: { $date: new Date(s.start.getTime() + 3590_000).toISOString() },
    minutes: i % 17 === 3 ? 30 : 60,
    pv: [10, 11, 12, 13, 14].includes(+s.key.slice(11, 13)) ? 1500 : 0,
    pvRaw: 0,
    load: 400 + (i % 5) * 10,
    gridPos: null,
    gridNeg: null,
    batPos: 100,
    batNeg: 0,
    socFirst: { t: 1, v: 50 },
    socLast: { t: 2, v: 51 },
    socMin: 50,
    socMax: 51,
  }));
const series = {
  version: FEATURE_VIEW_VERSION,
  siteId: 'fixture-site-0000000000000000',
  timezone: TZ,
  timezoneSource: 'site',
  from: '2026-10-24',
  to: '2026-10-26',
  method: 'hourly-average-power',
  sources: { device: 'SYSTEM', pv: 'pv_power_w', load: 'load_power_w', grid: 'grid_power_w', battery: 'battery_power_w', soc: 'soc_pct' },
  batterySource: { source: 'INVERTER' },
  installations: 1,
  cadenceSeconds: 10,
  hours: buildSiteHours(slots, rows, { installations: 1, cadenceSeconds: 10 }),
};
// Wrapped exactly like the endpoint's response body.
writeFileSync(
  join(__dirname, 'm1_series_v1.json'),
  JSON.stringify({ message: 'intelligence-site-hours', data: series }, null, 1),
);
