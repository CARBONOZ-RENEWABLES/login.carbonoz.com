/** RFC 4180 CSV (quoted fields, doubled quotes, CRLF/LF), configurable delimiter, BOM stripped. */
export function parseCsv(
  text: string,
  delimiter = ',',
  maxRows = 500_000,
): string[][] {
  if (delimiter.length !== 1)
    throw new Error('CSV delimiter must be one character');
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      if (rows.length > maxRows) throw new Error('Too many rows');
      row = [];
      field = '';
    } else field += ch;
  }
  if (quoted) throw new Error('Unterminated quoted CSV field');
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
