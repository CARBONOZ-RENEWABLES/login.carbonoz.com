import { deflateRawSync } from 'zlib';
import {
  countryCode,
  countryName,
  gridRegionOf,
  ISO_COUNTRIES,
  toAlpha2,
} from './countries';
import { parseCsv } from './discovery/csv';
import {
  isPrivateAddress,
  parseRobots,
  robotsAllows,
  watchUrlProblem,
  fingerprint,
} from './discovery/fetcher';
import {
  DatasetMapping,
  extractRows,
  mappingProblems,
} from './discovery/mapping';
import { readXlsx } from './discovery/xlsx';
import { toGramsPerKwh } from './units';

/** Minimal zip writer (deflate, no CRC check needed by the reader) for XLSX fixtures. */
export function zip(
  files: Record<string, string>,
  /** Test only: a false uncompressed size to write into the headers. */
  declared: Record<string, number> = {},
): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const comp = deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(declared[name] ?? data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(declared[name] ?? data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** XLSX with one sheet "Data"; a formula cell keeps only its cached value. */
export function xlsxFixture(rows: (string | number)[][], extra = ''): Buffer {
  const shared: string[] = [];
  const s = (t: string) => {
    const i = shared.indexOf(t);
    return i >= 0 ? i : shared.push(t) - 1;
  };
  const col = (i: number) => String.fromCharCode(65 + i);
  const sheetRows = rows
    .map(
      (r, ri) =>
        `<row r="${ri + 1}">${r
          .map((v, ci) =>
            typeof v === 'number'
              ? `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>`
              : `<c r="${col(ci)}${ri + 1}" t="s"><v>${s(v)}</v></c>`,
          )
          .join('')}</row>`,
    )
    .join('');
  return zip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'xl/workbook.xml':
      '<?xml version="1.0"?><workbook xmlns:r="r"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="ws" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst>${shared
      .map(
        (t) =>
          `<si><t>${t.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</t></si>`,
      )
      .join('')}</sst>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet><sheetData>${sheetRows}${extra}</sheetData></worksheet>`,
  });
}

describe('countries', () => {
  it('has the 249 assigned ISO 3166-1 codes, unique alpha-3, all with display names', () => {
    const codes = Object.keys(ISO_COUNTRIES);
    expect(codes).toHaveLength(249);
    expect(new Set(Object.values(ISO_COUNTRIES)).size).toBe(249);
    for (const c of codes) expect(countryName(c)).not.toBe(c);
  });
  it('validates and maps codes, never names', () => {
    expect(countryCode(' de ')).toBe('DE');
    expect(countryCode('Germany')).toBeNull();
    expect(countryCode('XK')).toBeNull();
    expect(toAlpha2('RWA')).toBe('RW');
    expect(toAlpha2('DEU')).toBe('DE');
    expect(toAlpha2('Rwanda')).toBeNull();
    expect(gridRegionOf('MY', 'my-peninsular')).toBe('MY-PENINSULAR');
    expect(gridRegionOf('MY', 'ID-JAMALI')).toBeNull();
  });
});

describe('units', () => {
  it('normalises to g/kWh', () => {
    expect(toGramsPerKwh(344, 'g/kWh')).toBe(344);
    expect(toGramsPerKwh(0.5306, 'kg/kWh')).toBe(530.6);
    expect(toGramsPerKwh(0.7521, 't/MWh')).toBe(752.1);
    expect(toGramsPerKwh(0.0461, 't/MWh')).toBe(46.1);
    expect(toGramsPerKwh(684.74, 'kg/MWh')).toBe(684.74);
    expect(() => toGramsPerKwh(1, 'lb/MWh')).toThrow('Unknown unit');
    expect(() => toGramsPerKwh(-1, 'g/kWh')).toThrow();
    expect(() => toGramsPerKwh(3, 't/MWh')).toThrow('implausibly high');
  });
});

describe('csv', () => {
  it('handles quotes, doubled quotes, CRLF, BOM and other delimiters', () => {
    expect(parseCsv('﻿a,b\r\n"x, y","he said ""hi"""\n1,2')).toEqual([
      ['a', 'b'],
      ['x, y', 'he said "hi"'],
      ['1', '2'],
    ]);
    expect(parseCsv('a;b\n1;2', ';')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(() => parseCsv('"open')).toThrow('Unterminated');
  });
});

describe('xlsx', () => {
  it('reads shared strings and cached values; formulas are not evaluated', () => {
    const buf = xlsxFixture(
      [
        ['Country', 'Year', 'Value'],
        ['DEU', 2025, 344],
      ],
      '<row r="3"><c r="A3" t="s"><v>0</v></c><c r="B3"><f>1+1</f><v>2024</v></c><c r="C3"><f>EVIL()</f><v>353</v></c></row>',
    );
    const wb = readXlsx(buf);
    expect(wb.sheetNames).toEqual(['Data']);
    expect(wb.rows('Data')).toEqual([
      ['Country', 'Year', 'Value'],
      ['DEU', '2025', '344'],
      ['Country', '2024', '353'],
    ]);
  });
  it('rejects non-zip input and missing sheets', () => {
    expect(() => readXlsx(Buffer.from('not a zip'))).toThrow('Not a zip');
    // Huge row / column positions are refused before any padding is allocated.
    expect(() =>
      readXlsx(
        xlsxFixture(
          [['a']],
          '<row r="100000000"><c r="A100000000"><v>1</v></c></row>',
        ),
      ).rows('Data'),
    ).toThrow('Too many rows');
    expect(() =>
      readXlsx(
        xlsxFixture([['a']], '<row r="2"><c r="ZZZZZZZ2"><v>1</v></c></row>'),
      ).rows('Data'),
    ).toThrow('Too many columns');
    expect(() => readXlsx(xlsxFixture([['a']])).rows('Nope')).toThrow(
      'not found',
    );
  });

  it('limits what an untrusted workbook can make us hold in memory', () => {
    // Sparse rows far to the right: padding would be millions of cells.
    const wide = Array.from(
      { length: 200 },
      (_, i) => `<row r="${i + 2}"><c r="XFD${i + 2}"><v>1</v></c></row>`,
    ).join('');
    expect(() => readXlsx(xlsxFixture([['a']], wide)).rows('Data')).toThrow(
      'Too many cells',
    );
    // A part that compresses far better than any real sheet (zip bomb).
    const bomb = `<x>${'a'.repeat(4_000_000)}</x>`;
    expect(() => readXlsx(xlsxFixture([['a']], bomb)).rows('Data')).toThrow(
      'expands too much',
    );
    // A part that expands to more than its header declares.
    const sheet = `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row>${'<row/>'.repeat(
      1000,
    )}</sheetData></worksheet>`;
    const liar = zip(
      {
        'xl/workbook.xml':
          '<workbook xmlns:r="r"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
        'xl/_rels/workbook.xml.rels':
          '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
        'xl/worksheets/sheet1.xml': sheet,
      },
      { 'xl/worksheets/sheet1.xml': 200 },
    );
    expect(() => readXlsx(liar).rows('Data')).toThrow('larger than declared');
    // Thousands of parts.
    const many: Record<string, string> = {};
    for (let i = 0; i < 2001; i++) many[`p${i}.xml`] = 'x';
    expect(() => readXlsx(zip(many))).toThrow('Too many parts');
  });
});

const MAPPING: DatasetMapping = {
  columns: {
    country: 'ISO 3 code',
    year: 'Year',
    value: 'Value',
    unit: 'Unit',
  },
  countryFormat: 'alpha3',
  filters: { Variable: 'CO2 intensity' },
  unitMap: { 'gCO2e/kWh': 'g/kWh' },
  factor: {
    basis: 'GRID_AVERAGE',
    gas: 'CO2E',
    includesUpstream: true,
    denominator: 'GENERATION',
    dataStatus: 'FINAL',
    title: 'Yearly electricity data',
  },
};

describe('dataset mapping', () => {
  it('validates mappings', () => {
    expect(mappingProblems('csv', MAPPING)).toEqual([]);
    expect(mappingProblems('pdf', MAPPING)).toEqual([
      'format must be csv, xlsx or json',
    ]);
    expect(
      mappingProblems('csv', { ...MAPPING, columns: { country: 'c' } }),
    ).toContain('columns.country, columns.year and columns.value are required');
    expect(
      mappingProblems('csv', { ...MAPPING, unitMap: undefined }),
    ).toContain('columns.unit needs unitMap (dataset unit texts → units)');
  });

  it('reads CSV rows with filters, alpha-3 codes and unit map; bad rows are counted, not guessed', () => {
    const csv = [
      'Area,ISO 3 code,Year,Variable,Unit,Value',
      'Germany,DEU,2025,CO2 intensity,gCO2e/kWh,355.5',
      'Germany,DEU,2025,Demand,TWh,500',
      'World,,2025,CO2 intensity,gCO2e/kWh,470',
      'Rwanda,RWA,2024,CO2 intensity,gCO2e/kWh,n/a',
      'Kosovo,XKX,2024,CO2 intensity,gCO2e/kWh,900',
    ].join('\n');
    const r = extractRows(Buffer.from(csv), 'csv', MAPPING);
    expect(r.rows).toEqual([
      {
        countryCode: 'DE',
        gridRegion: null,
        year: 2025,
        month: null,
        value: 355.5,
        unit: 'g/kWh',
        locator: 'row 2',
        raw: '355.5',
      },
    ]);
    expect(r.skipped).toBe(3);
    expect(r.problems.join(' ')).toMatch(/not an ISO alpha3/);
  });

  it('reads XLSX with grid regions and a decimal comma', () => {
    const buf = xlsxFixture([
      ['Title row'],
      ['Grid', 'Country', 'Year', 'tCO2/MWh'],
      ['Peninsular', 'MY', 2024, '0,740'],
      ['Sabah', 'MY', 2024, '0,539'],
      ['Unknown', 'MY', 2024, '0,5'],
    ]);
    const r = extractRows(buf, 'xlsx', {
      sheet: 'Data',
      headerRow: 2,
      columns: {
        country: 'Country',
        region: 'Grid',
        year: 'Year',
        value: 'tCO2/MWh',
      },
      countryFormat: 'alpha2',
      regionMap: { Peninsular: 'MY-PENINSULAR', Sabah: 'MY-SABAH' },
      unit: 't/MWh',
      decimalComma: true,
      factor: MAPPING.factor,
    });
    expect(r.rows.map((x) => [x.gridRegion, x.value, x.locator])).toEqual([
      ['MY-PENINSULAR', 0.74, 'sheet Data, row 3'],
      ['MY-SABAH', 0.539, 'sheet Data, row 4'],
    ]);
    expect(r.skipped).toBe(1);
  });

  it('reads JSON rows at a path, with months', () => {
    const json = JSON.stringify({
      data: { rows: [{ c: 'BR', y: 2025, m: 3, v: 0.05 }] },
    });
    const r = extractRows(Buffer.from(json), 'json', {
      rowsPath: 'data.rows',
      columns: { country: 'c', year: 'y', month: 'm', value: 'v' },
      countryFormat: 'alpha2',
      unit: 't/MWh',
      factor: MAPPING.factor,
    });
    expect(r.rows[0]).toMatchObject({
      countryCode: 'BR',
      year: 2025,
      month: 3,
      value: 0.05,
      locator: 'data.rows[0]',
    });
  });

  it('fails loudly on a missing column', () => {
    expect(() => extractRows(Buffer.from('a,b\n1,2'), 'csv', MAPPING)).toThrow(
      'Column "ISO 3 code" not found',
    );
  });
});

describe('fetcher safety', () => {
  it('accepts only public https URLs', () => {
    expect(watchUrlProblem('https://www.umweltbundesamt.de/x.pdf')).toBeNull();
    expect(watchUrlProblem('http://example.org/')).toBe(
      'Only https URLs are allowed',
    );
    expect(watchUrlProblem('https://localhost/')).toBe(
      'Local host names are not allowed',
    );
    expect(watchUrlProblem('https://10.0.0.5/')).toBe(
      'Private addresses are not allowed',
    );
    const withPassword = 'https://user:pw@example.org/'; // secret-scan:allow (fake credentials: test fixture)
    expect(watchUrlProblem(withPassword)).toBe(
      'URLs with credentials are not allowed',
    );
    expect(watchUrlProblem('http://127.0.0.1:9/', true)).toBeNull(); // tests only
  });
  it('knows private ranges', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.1',
      '169.254.1.1',
      '100.64.0.1',
      '::1',
      'fd00::1',
      '::ffff:10.0.0.1',
      '::7f00:1', // IPv4-compatible 127.0.0.1
      '64:ff9b::a00:1', // NAT64
      '2002:7f00:1::', // 6to4
      'fec0::1', // site-local
      'fe80::1',
      '2001:db8::1',
    ])
      expect(isPrivateAddress(ip)).toBe(true);
    for (const ip of ['8.8.8.8', '193.175.0.1', '2a00:1450::1'])
      expect(isPrivateAddress(ip)).toBe(false);
  });
  it('matches only our whole product token in robots.txt', () => {
    // An empty agent or a fragment like "c" is not our group; "*" applies.
    const r = parseRobots(
      'User-agent:\nDisallow: /\n\nUser-agent: c\nDisallow: /\n\nUser-agent: *\nAllow: /',
    );
    expect(robotsAllows(r, '/data.csv')).toBe(true);
    const ours = parseRobots(
      'User-agent: CarbonOzFactorMonitor/1.0\nDisallow: /x\n\nUser-agent: *\nAllow: /',
    );
    expect(robotsAllows(ours, '/x/y')).toBe(false);
  });
  it('respects robots.txt (own group before *, longest match, Allow wins ties)', () => {
    const r = parseRobots(
      'User-agent: *\nDisallow: /private\nAllow: /private/open$\n\nUser-agent: OtherBot\nDisallow: /',
    );
    expect(robotsAllows(r, '/data.csv')).toBe(true);
    expect(robotsAllows(r, '/private/x')).toBe(false);
    expect(robotsAllows(r, '/private/open')).toBe(true);
    const mine = parseRobots(
      'User-agent: *\nAllow: /\n\nUser-agent: CarbonOzFactorMonitor\nDisallow: /data',
    );
    expect(robotsAllows(mine, '/data/x.csv')).toBe(false);
    expect(
      robotsAllows(parseRobots('User-agent: *\nDisallow: /*.pdf$'), '/a/b.pdf'),
    ).toBe(false);
  });
  it('fingerprints HTML without scripts and whitespace', () => {
    const a = fingerprint(
      Buffer.from('<p>2025: 344</p><script>t=1</script>'),
      'text/html',
    );
    const b = fingerprint(
      Buffer.from('<p>2025:   344</p>\n<script>t=2</script>'),
      'text/html',
    );
    const c = fingerprint(Buffer.from('<p>2025: 343</p>'), 'text/html');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
