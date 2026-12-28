/**
 * Column mapping of a DATASET source, stored as data on EmissionSource.mapping,
 * so a new structured source needs no code (design 7a). Countries are read
 * from ISO codes only (alpha-2 or alpha-3): names are ambiguous and are never
 * guessed.
 */
import {
  EEmissionBasis,
  EEmissionDenominator,
  EEmissionGas,
  EFactorDataStatus,
} from '@prisma/client';
import { gridRegionOf, toAlpha2 } from '../countries';
import { FactorUnit, isFactorUnit } from '../units';
import { parseCsv } from './csv';
import { readXlsx } from './xlsx';

export type DatasetFormat = 'csv' | 'xlsx' | 'json';

export interface DatasetMapping {
  /** XLSX: sheet name (default: first sheet). */
  sheet?: string;
  /** CSV/XLSX: 1-based row with the column names (default 1). */
  headerRow?: number;
  /** CSV: field delimiter (default ","). */
  delimiter?: string;
  /** JSON: dot path to the array of row objects ("" or absent = the document). */
  rowsPath?: string;
  columns: {
    country: string;
    region?: string;
    year: string;
    month?: string;
    value: string;
    unit?: string;
  };
  countryFormat: 'alpha2' | 'alpha3';
  /** Dataset region value → grid region code ("MY-PENINSULAR"). Unmapped region values are skipped. */
  regionMap?: Record<string, string>;
  /** Only rows whose column equals the given text are read, e.g. {"Variable": "CO2 intensity"}. */
  filters?: Record<string, string>;
  /** Unit when there is no unit column. */
  unit?: FactorUnit;
  /** Dataset unit text → unit, e.g. {"gCO2e/kWh": "g/kWh"}. */
  unitMap?: Record<string, FactorUnit>;
  /** Values use a decimal comma ("0,7521"). */
  decimalComma?: boolean;
  /** Attributes every imported factor carries (as the source documents them). */
  factor: {
    basis: EEmissionBasis;
    basisDetail?: string;
    gas: EEmissionGas;
    includesUpstream: boolean;
    denominator: EEmissionDenominator;
    dataStatus: EFactorDataStatus;
    title: string;
    edition?: string;
  };
}

export interface ImportedRow {
  countryCode: string;
  gridRegion: string | null;
  year: number;
  month: number | null;
  value: number;
  unit: FactorUnit;
  locator: string;
  raw: string;
}

export interface ExtractResult {
  rows: ImportedRow[];
  skipped: number;
  problems: string[];
}

const oneOf = <T extends string>(v: unknown, values: readonly T[]): v is T =>
  typeof v === 'string' && (values as readonly string[]).includes(v);

const isText = (v: unknown, max = 200): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max;

const isTextMap = (v: unknown) =>
  v === undefined ||
  (typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.entries(v).every(([k, x]) => isText(k) && typeof x === 'string'));

/** Problems of a mapping (empty = valid). */
export function mappingProblems(format: unknown, m: unknown): string[] {
  const p: string[] = [];
  if (!oneOf(format, ['csv', 'xlsx', 'json'] as const))
    return ['format must be csv, xlsx or json'];
  if (typeof m !== 'object' || m === null || Array.isArray(m))
    return ['mapping must be an object'];
  const x = m as Partial<DatasetMapping>;
  const c = x.columns as DatasetMapping['columns'] | undefined;
  if (!c || !isText(c.country) || !isText(c.year) || !isText(c.value))
    p.push('columns.country, columns.year and columns.value are required');
  for (const k of ['region', 'month', 'unit'] as const)
    if (c && c[k] !== undefined && !isText(c[k]))
      p.push(`columns.${k} must be text`);
  if (!oneOf(x.countryFormat, ['alpha2', 'alpha3'] as const))
    p.push('countryFormat must be alpha2 or alpha3');
  if (
    x.headerRow !== undefined &&
    !(Number.isInteger(x.headerRow) && x.headerRow >= 1)
  )
    p.push('headerRow must be an integer ≥ 1');
  if (
    x.delimiter !== undefined &&
    !(typeof x.delimiter === 'string' && x.delimiter.length === 1)
  )
    p.push('delimiter must be one character');
  if (x.sheet !== undefined && !isText(x.sheet)) p.push('sheet must be text');
  if (x.rowsPath !== undefined && typeof x.rowsPath !== 'string')
    p.push('rowsPath must be text');
  if (!isTextMap(x.filters)) p.push('filters must map column names to texts');
  if (!isTextMap(x.regionMap))
    p.push('regionMap must map texts to region codes');
  if (x.unit !== undefined && !isFactorUnit(x.unit))
    p.push('unit is not a known unit');
  if (x.unitMap !== undefined) {
    if (!isTextMap(x.unitMap) || !Object.values(x.unitMap).every(isFactorUnit))
      p.push('unitMap values must be known units');
  }
  if (!x.unit && !c?.unit) p.push('either unit or columns.unit is required');
  if (c?.unit && !x.unitMap && !x.unit)
    p.push('columns.unit needs unitMap (dataset unit texts → units)');
  const f = x.factor;
  if (!f) p.push('factor attributes are required');
  else {
    if (!oneOf(f.basis, Object.values(EEmissionBasis)))
      p.push('factor.basis is invalid');
    if (!oneOf(f.gas, Object.values(EEmissionGas)))
      p.push('factor.gas is invalid');
    if (typeof f.includesUpstream !== 'boolean')
      p.push('factor.includesUpstream must be true/false');
    if (!oneOf(f.denominator, Object.values(EEmissionDenominator)))
      p.push('factor.denominator is invalid');
    if (!oneOf(f.dataStatus, Object.values(EFactorDataStatus)))
      p.push('factor.dataStatus is invalid');
    if (!isText(f.title, 500)) p.push('factor.title is required');
  }
  return p;
}

const get = (obj: unknown, path: string): unknown =>
  path
    .split('.')
    .filter(Boolean)
    .reduce<unknown>(
      (o, k) =>
        o && typeof o === 'object'
          ? (o as Record<string, unknown>)[k]
          : undefined,
      obj,
    );

/** Rows as {column → text} with a locator for provenance. */
function tableRows(
  buf: Buffer,
  format: DatasetFormat,
  m: DatasetMapping,
): { cells: Record<string, string>; locator: string }[] {
  if (format === 'json') {
    let doc: unknown;
    try {
      doc = JSON.parse(buf.toString('utf8'));
    } catch {
      throw new Error('Not valid JSON');
    }
    const arr = get(doc, m.rowsPath ?? '');
    if (!Array.isArray(arr))
      throw new Error(`No array at "${m.rowsPath ?? ''}"`);
    return arr.map((r, i) => ({
      cells: Object.fromEntries(
        Object.entries((r ?? {}) as Record<string, unknown>).map(([k, v]) => [
          k,
          v == null ? '' : String(v),
        ]),
      ),
      locator: `${m.rowsPath || '$'}[${i}]`,
    }));
  }
  const grid =
    format === 'csv'
      ? parseCsv(buf.toString('utf8'), m.delimiter ?? ',')
      : readXlsx(buf).rows(m.sheet);
  const h = (m.headerRow ?? 1) - 1;
  const header = (grid[h] ?? []).map((x) => x.trim());
  if (!header.length) throw new Error(`Header row ${h + 1} is empty`);
  const where = format === 'xlsx' ? `sheet ${m.sheet ?? '(first)'}, ` : '';
  return grid.slice(h + 1).flatMap((r, i) =>
    r.every((x) => x.trim() === '')
      ? []
      : [
          {
            cells: Object.fromEntries(
              header.map((name, j) => [name, r[j] ?? '']),
            ),
            locator: `${where}row ${h + 2 + i}`,
          },
        ],
  );
}

function number(s: string, decimalComma?: boolean): number | null {
  const t = s.trim().replace(/\s/g, '');
  if (!t) return null;
  const n = Number(decimalComma ? t.replace(/\./g, '').replace(',', '.') : t);
  return Number.isFinite(n) ? n : null;
}

/** Read the factor rows of a dataset file. Unreadable rows are counted, never guessed. */
export function extractRows(
  buf: Buffer,
  format: DatasetFormat,
  m: DatasetMapping,
): ExtractResult {
  const problems: string[] = [];
  let skipped = 0;
  const skip = (why: string) => {
    skipped++;
    if (problems.length < 20) problems.push(why);
  };
  const rows: ImportedRow[] = [];
  const header = (r: Record<string, string>, col: string, where: string) => {
    if (!(col in r)) throw new Error(`Column "${col}" not found (${where})`);
    return r[col];
  };
  const table = tableRows(buf, format, m);
  // A renamed or missing column must fail the import, not silently filter everything out.
  if (table.length) {
    const present = new Set(Object.keys(table[0].cells));
    const needed = [
      ...Object.values(m.columns).filter((c): c is string => !!c),
      ...Object.keys(m.filters ?? {}),
    ];
    const missing = needed.find((c) => !present.has(c));
    if (missing)
      throw new Error(`Column "${missing}" not found (${table[0].locator})`);
  }
  for (const { cells, locator } of table) {
    if (
      m.filters &&
      !Object.entries(m.filters).every(
        ([k, v]) => (cells[k] ?? '').trim() === v,
      )
    )
      continue;
    const raw = header(cells, m.columns.country, locator);
    const country =
      m.countryFormat === 'alpha3'
        ? raw.trim().length === 3
          ? toAlpha2(raw)
          : null
        : raw.trim().length === 2
        ? toAlpha2(raw)
        : null;
    if (!country) {
      skip(
        `${locator}: "${raw}" is not an ISO ${m.countryFormat} country code`,
      );
      continue;
    }
    let region: string | null = null;
    if (m.columns.region) {
      const rv = header(cells, m.columns.region, locator).trim();
      if (rv) {
        const mapped = m.regionMap?.[rv];
        region = mapped ? gridRegionOf(country, mapped) : null;
        if (!region) {
          skip(
            `${locator}: region "${rv}" has no grid region code for ${country}`,
          );
          continue;
        }
      }
    }
    const year = number(header(cells, m.columns.year, locator));
    if (
      year === null ||
      !Number.isInteger(year) ||
      year < 1990 ||
      year > 2100
    ) {
      skip(`${locator}: year is not a year`);
      continue;
    }
    let month: number | null = null;
    if (m.columns.month) {
      const mv = header(cells, m.columns.month, locator).trim();
      if (mv) {
        const n = number(mv);
        if (n === null || !Number.isInteger(n) || n < 1 || n > 12) {
          skip(`${locator}: month is not 1–12`);
          continue;
        }
        month = n;
      }
    }
    const valueText = header(cells, m.columns.value, locator);
    const value = number(valueText, m.decimalComma);
    if (value === null || value < 0) {
      skip(`${locator}: value "${valueText}" is not a number ≥ 0`);
      continue;
    }
    let unit: FactorUnit | undefined = m.unit;
    if (m.columns.unit) {
      const ut = header(cells, m.columns.unit, locator).trim();
      unit = m.unitMap?.[ut] ?? (isFactorUnit(ut) ? ut : undefined);
      if (!unit) {
        skip(`${locator}: unit "${ut}" is not mapped`);
        continue;
      }
    }
    if (!unit) {
      skip(`${locator}: no unit`);
      continue;
    }
    rows.push({
      countryCode: country,
      gridRegion: region,
      year,
      month,
      value,
      unit,
      locator,
      raw: valueText.trim(),
    });
  }
  return { rows, skipped, problems };
}
