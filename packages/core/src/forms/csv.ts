/** Prefixes that make a spreadsheet read a cell as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/

function cell(value: unknown): string {
  if (value === null || value === undefined) return ''
  let s = String(value)
  if (FORMULA_START.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

/**
 * Rows as RFC 4180 CSV (CRLF line ends, each row terminated). `null` and `undefined` are empty
 * cells; a cell starting with `=`, `+`, `-`, `@`, tab or CR is prefixed with `'` so a
 * spreadsheet never evaluates it. The BOM is the caller's to write once.
 */
export function toCsv(rows: unknown[][]): string {
  return rows.map((row) => `${row.map(cell).join(',')}\r\n`).join('')
}
