/**
 * Minimal, values-only XLSX reader for discovery imports.
 *
 * Downloaded spreadsheets are untrusted: this reads the cached cell values
 * (`<v>`, inline and shared strings) only. Formulas are never evaluated,
 * macros and external links are never touched. Zip64, encryption and
 * compression methods other than stored/deflate are rejected. Sizes are
 * capped against zip bombs.
 */
import { inflateRawSync } from 'zlib';

/** One expanded part (sheet XML, shared strings). */
export const MAX_ENTRY_BYTES = 24 * 1024 * 1024;
/** All parts of the workbook together, as declared and as actually expanded. */
export const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
/** Zip parts: a real workbook has a few dozen. */
export const MAX_ENTRIES = 2_000;
/** Expansion ratio of one part; XML compresses well, but not this well. */
export const MAX_RATIO = 200;
export const MAX_ROWS = 200_000;
/** Excel's own limit (XFD). */
export const MAX_COLUMNS = 16_384;
/** Cells of one sheet, empty padding included (rows × positions). */
export const MAX_CELLS = 2_000_000;
/** Distinct shared strings. */
export const MAX_SHARED_STRINGS = 500_000;

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  flags: number;
}

function zipEntries(buf: Buffer): ZipEntry[] {
  // End of central directory: last 22 bytes + up to 64 KiB comment.
  const min = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a zip file (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff)
    throw new Error('Zip64 archives are not supported');
  if (count > MAX_ENTRIES) throw new Error('Too many parts in the workbook');
  if (cdOffset + cdSize > buf.length) throw new Error('Truncated zip file');
  const out: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50)
      throw new Error('Corrupt zip central directory');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    out.push({ name, method, compressedSize, size, localOffset, flags });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/**
 * One part, expanded. `budget` is what the workbook may still expand in
 * total; sizes are checked as declared and as actually produced (a zip can
 * declare small sizes and expand to more).
 */
function readEntry(buf: Buffer, e: ZipEntry, budget: number): Buffer {
  if (e.flags & 0x1) throw new Error('Encrypted zip entries are not supported');
  if (e.size > MAX_ENTRY_BYTES) throw new Error(`${e.name} is too large`);
  if (e.size > budget) throw new Error('Spreadsheet is too large');
  if (e.compressedSize > 0 && e.size / e.compressedSize > MAX_RATIO)
    throw new Error(`${e.name} expands too much`);
  const p = e.localOffset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50)
    throw new Error('Corrupt zip entry');
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  if (start + e.compressedSize > buf.length)
    throw new Error('Truncated zip file');
  const data = buf.subarray(start, start + e.compressedSize);
  let out: Buffer;
  if (e.method === 0) out = Buffer.from(data);
  else if (e.method === 8) {
    try {
      // Never more than declared (and allowed), whatever the stream says.
      out = inflateRawSync(data, {
        maxOutputLength: Math.max(1, Math.min(e.size, MAX_ENTRY_BYTES, budget)),
      });
    } catch {
      throw new Error(`${e.name} is corrupt or larger than declared`);
    }
  } else throw new Error(`Unsupported zip compression method ${e.method}`);
  if (out.length !== e.size)
    throw new Error(`${e.name} is corrupt or larger than declared`);
  return out;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (m, e: string) => {
    if (e[0] === '#') {
      const n =
        e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

const attr = (tag: string, name: string) =>
  new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

/** Text of all <t> elements inside a fragment (rich text runs joined). */
const texts = (xml: string) =>
  [...xml.matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)]
    .map((m) => decodeXml(m[1]))
    .join('');

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export interface Workbook {
  sheetNames: string[];
  /** Rows of a sheet as arrays of cell texts ('' for empty cells). */
  rows(sheet?: string): string[][];
}

export function readXlsx(buf: Buffer): Workbook {
  const entries = zipEntries(buf);
  const total = entries.reduce((a, e) => a + e.size, 0);
  if (total > MAX_TOTAL_BYTES) throw new Error('Spreadsheet is too large');
  const byName = new Map(entries.map((e) => [e.name, e]));
  // Every expansion counts against one budget, also when a sheet is read again.
  let budget = MAX_TOTAL_BYTES;
  const file = (name: string) => {
    const e = byName.get(name);
    if (!e) return null;
    const data = readEntry(buf, e, budget);
    budget -= data.length;
    return data.toString('utf8');
  };

  const workbook = file('xl/workbook.xml');
  if (!workbook)
    throw new Error('Not an XLSX workbook (xl/workbook.xml missing)');
  const rels = file('xl/_rels/workbook.xml.rels') ?? '';
  const targets = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id');
    const target = attr(m[0], 'Target');
    if (id && target)
      targets.set(
        id,
        target.startsWith('/')
          ? target.slice(1)
          : `xl/${target.replace(/^\.\//, '')}`,
      );
  }
  const sheets: { name: string; path: string }[] = [];
  for (const m of workbook.matchAll(/<(?:\w+:)?sheet\b[^>]*>/g)) {
    const name = decodeXml(attr(m[0], 'name') ?? '');
    const rid = attr(m[0], 'r:id');
    const path = rid ? targets.get(rid) : undefined;
    if (name && path) sheets.push({ name, path });
  }

  const sharedXml = file('xl/sharedStrings.xml') ?? '';
  const shared: string[] = [];
  for (const m of sharedXml.matchAll(
    /<(?:\w+:)?si>([\s\S]*?)<\/(?:\w+:)?si>/g,
  )) {
    if (shared.length >= MAX_SHARED_STRINGS)
      throw new Error('Too many shared strings');
    shared.push(texts(m[1]));
  }

  return {
    sheetNames: sheets.map((s) => s.name),
    rows(sheet) {
      const s = sheet ? sheets.find((x) => x.name === sheet) : sheets[0];
      if (!s) throw new Error(`Sheet "${sheet ?? '(first)'}" not found`);
      const xml = file(s.path);
      if (!xml) throw new Error(`Sheet file ${s.path} missing`);
      const out: string[][] = [];
      let cells = 0; // positions held in memory, padding included
      for (const rm of xml.matchAll(
        /<(?:\w+:)?row\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?row>/g,
      )) {
        if (out.length >= MAX_ROWS) throw new Error('Too many rows');
        const rowNum = Number(attr(rm[0], 'r'));
        // Positions are padded below: refuse absurd ones before allocating.
        if (rowNum > MAX_ROWS) throw new Error('Too many rows');
        const row: string[] = [];
        for (const cm of rm[2].matchAll(
          /<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g,
        )) {
          const tag = cm[1];
          const body = cm[2] ?? '';
          const ref = attr(` ${tag}`, 'r');
          const type = attr(` ${tag}`, 't');
          const v = /<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/.exec(body)?.[1];
          let text = '';
          if (type === 's') text = v != null ? shared[Number(v)] ?? '' : '';
          else if (type === 'inlineStr') text = texts(body);
          else if (v != null) text = decodeXml(v); // n, str, b, e, d: cached value only
          const idx = ref ? columnIndex(ref) : row.length;
          if (!(idx < MAX_COLUMNS)) throw new Error('Too many columns');
          if (idx >= row.length) {
            cells += idx + 1 - row.length;
            if (cells > MAX_CELLS) throw new Error('Too many cells');
          }
          while (row.length < idx) row.push('');
          row[idx] = text;
        }
        // Keep row positions (1-based `r`), so "header row 3" means sheet row 3.
        if (Number.isFinite(rowNum) && rowNum > 0)
          while (out.length < rowNum - 1) out.push([]);
        out.push(row);
      }
      return out;
    },
  };
}
