// Splits a SQL text into statements, as wrangler does for `d1 execute --file`. Shared by the
// fake wrangler (fake-wrangler-sqlite.mjs) and `sql.test.ts`.
/**
 * The statements of a SQL text: each ends with `;` outside string literals ('…' with doubled
 * quotes), quoted identifiers ("…", `…`, […]) and comments (`--` to the end of the line,
 * `/* … *\/`). Comments are left out; empty statements are dropped.
 */
export function splitSql(sql) {
  const out = []
  let current = ''
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch
      let j = i + 1
      while (j < n) {
        if (sql[j] === close) {
          if (close !== ']' && sql[j + 1] === close) {
            j += 2
            continue
          }
          break
        }
        j++
      }
      current += sql.slice(i, j + 1)
      i = j + 1
    } else if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      i = nl < 0 ? n : nl
    } else if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
      current += ' '
    } else if (ch === ';') {
      if (current.trim() !== '') out.push(current.trim())
      current = ''
      i++
    } else {
      current += ch
      i++
    }
  }
  if (current.trim() !== '') out.push(current.trim())
  return out
}
