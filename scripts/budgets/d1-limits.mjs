/**
 * The limits Cloudflare D1 puts on one SQL statement, for the test doubles (the D1 shim and the
 * fake wrangler), so a query that real D1 refuses also fails in the tests.
 *
 *   checkD1Statement(sql, params)  // throws D1's error when `sql` breaks a limit
 *   countCompoundTerms(sql)        // the most terms in one compound SELECT of `sql`
 *   splitStatements(sql)           // the statements of a script, split on `;`
 */

export const D1_LIMITS = { compoundTerms: 5, statementBytes: 100_000, boundParameters: 100 }

const WORD = /[A-Za-z0-9_$]/
const COMPOUND = new Set(['UNION', 'INTERSECT', 'EXCEPT'])

/**
 * Walks `sql`, skipping string literals ('…'), quoted identifiers ("…", `…`, […]) and comments
 * (`--` to the end of the line, `/* … *\/`). Calls `onToken(token, index)` with `(`, `)`, `;`
 * and each word, upper-cased.
 */
function scan(sql, onToken) {
  const n = sql.length
  let i = 0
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
      i = j + 1
    } else if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      i = nl < 0 ? n : nl + 1
    } else if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
    } else if (ch === '(' || ch === ')' || ch === ';') {
      onToken(ch, i)
      i++
    } else if (WORD.test(ch)) {
      let j = i + 1
      while (j < n && WORD.test(sql[j])) j++
      onToken(sql.slice(i, j).toUpperCase(), i)
      i = j
    } else {
      i++
    }
  }
}

/**
 * The most terms in any single compound SELECT of `sql`: each parenthesis group (and each
 * statement) counts its own `UNION [ALL]`, `INTERSECT` and `EXCEPT`, plus one.
 */
export function countCompoundTerms(sql) {
  let most = 1
  let groups = [1]
  const close = () => {
    most = Math.max(most, groups.pop())
    if (groups.length === 0) groups = [1]
  }
  scan(sql, (token) => {
    if (token === '(') groups.push(1)
    else if (token === ')') close()
    else if (token === ';') {
      while (groups.length > 1) close()
      close()
    } else if (COMPOUND.has(token)) groups[groups.length - 1] += 1
  })
  while (groups.length > 0) most = Math.max(most, groups.pop())
  return most
}

/** The non-empty statements of a script, split on the `;` outside literals and comments. */
export function splitStatements(sql) {
  const out = []
  let start = 0
  const push = (end) => {
    const statement = sql.slice(start, end).trim()
    if (statement !== '') out.push(statement)
  }
  scan(sql, (token, index) => {
    if (token !== ';') return
    push(index)
    start = index + 1
  })
  push(sql.length)
  return out
}

/** Throws the error D1 gives when `sql`, bound to `params`, breaks one of its limits. */
export function checkD1Statement(sql, params = []) {
  if (sql.includes('\u0000')) throw new Error('D1_ERROR: unrecognized token: SQLITE_ERROR')
  if (Buffer.byteLength(sql, 'utf8') > D1_LIMITS.statementBytes) {
    throw new Error('D1_ERROR: statement too long: SQLITE_TOOBIG')
  }
  if (params.length > D1_LIMITS.boundParameters) {
    throw new Error('D1_ERROR: too many SQL variables: SQLITE_ERROR')
  }
  if (countCompoundTerms(sql) > D1_LIMITS.compoundTerms) {
    throw new Error('D1_ERROR: too many terms in compound SELECT: SQLITE_ERROR')
  }
}
