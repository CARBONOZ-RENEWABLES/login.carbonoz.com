import type { Co2Factor } from './api'

/** Test fixture: a verified German factor as the API returns it. */
export const DE_2025: Co2Factor = {
  id: 'f-de-2025',
  countryCode: 'DE',
  gridRegion: null,
  basis: 'GRID_AVERAGE',
  basisDetail: null,
  gas: 'CO2',
  includesUpstream: false,
  denominator: 'CONSUMPTION',
  year: 2025,
  month: null,
  value: 344,
  unit: 'g/kWh',
  gPerKwh: 344,
  dataStatus: 'PRELIMINARY',
  origin: 'PUBLISHED',
  derivation: null,
  publisher: 'Umweltbundesamt',
  publisherKind: 'GOVERNMENT',
  title: 'Entwicklung der spezifischen Treibhausgas-Emissionen des deutschen Strommix',
  edition: 'Climate Change 16/2026',
  sourceUrl: 'https://www.umweltbundesamt.de/publikationen/example',
  sourceLocator: 'Tabelle 1',
  licence: 'not stated',
}
