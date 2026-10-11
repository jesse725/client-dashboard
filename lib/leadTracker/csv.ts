// CSV serialisation for the admin export. A spreadsheet treats a cell that
// begins with = + - @ (or tab / carriage return) as a formula, and the contact
// names and sources in here come from the outside world — so those cells are
// prefixed with an apostrophe to stay inert text.

const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s: string;
  if (typeof v === 'number') {
    return Number.isFinite(v) ? String(v) : '';
  } else if (typeof v === 'boolean') {
    s = v ? 'Yes' : 'No';
  } else {
    s = String(v);
  }
  if (FORMULA_START.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function toCsv(rows: unknown[][]): string {
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
