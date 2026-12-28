# Intelligence: site-hour feature view (engine M1)

The data foundation of the SolarAutopilot Learning Charging Engine. It is
admin-only, read-only and off by default (`INTELLIGENCE_FEATURE_VIEW_ENABLED=true`
turns it on).

**This is not the engine.** It is the layer every engine module reads.
There are no forecasts, prices, plans or control here.

## Endpoints (ADMIN)

| Endpoint | Returns |
|---|---|
| `GET /api/v1/admin/intelligence/sites/:siteId/hours?from=YYYY-MM-DD&to=YYYY-MM-DD` | the series of complete local hours (default: last 7 days, max 92) |
| `GET /api/v1/admin/intelligence/sites/:siteId/quality?from&to` | the data-quality report (default: last 30 days) |

## Contract (`feature-view/index.ts`, version 1)

- **One row per complete local hour** of the site's time zone, keyed like
  MongoDB `%Y-%m-%dT%H%z`.
  - A local day has 23, 24 or 25 rows.
  - Hours without readings are still listed, flagged `NO_DATA`, with null values.
- **Energy uses the energy-history method:** average power × 1 h per
  installation-hour, with charge and discharge split per reading.
  - The hours of a day add up to the energy-history day (tested end to end).
  - Hourly rollups are not used: they cannot separate charge from discharge within an hour.
- **Missing data is `null`, never `0`.**
- **Grid:**
  - Measured grid power is reported as its positive and negative parts. Which part is import is not assumed.
  - `gridEstimatedNetWh` is an energy-balance estimate (load + battery net − PV). It is not a measurement.
- **Battery power follows the site's battery source** (`solar/read/battery-source.ts`); + means charging.
- **SoC is only reported for single-installation hours.**
  - Several installations are flagged, and the quality report blocks the site: there is no source arbitration yet.
- **Versioning:** any change in a field's meaning bumps `FEATURE_VIEW_VERSION`. Consumers store the version with whatever they derive.

## Quality report

The report covers:
- coverage since the first reading, and gaps;
- the reading interval;
- signal presence;
- checks: SoC against battery sign, SoC range, negative PV;
- a dependency list: time zone, coordinates, signals, grid measurement, battery source and sign, battery limits, tariff, weather.

The thresholds in `QUALITY` mark data for review. They are not physical limits, and they don't decide whether a site is ready to learn.
