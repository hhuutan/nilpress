export interface Statement {
  sql: string
  params: unknown[]
}

/**
 * A string as a hex BLOB cast to TEXT: `CAST(X'<UTF-8, upper case>' AS TEXT)`. D1 refuses a
 * U+0000 in SQL text, but not in a value built this way.
 */
export const hexText = (s: string) =>
  `CAST(X'${Buffer.from(s, 'utf8').toString('hex').toUpperCase()}' AS TEXT)`

/**
 * A value as a SQL literal: `'` doubled in strings, a string holding a U+0000 as `hexText`,
 * booleans as 0/1; anything else throws. Other control characters stay raw: D1 takes them.
 */
export function literal(value: unknown, where: string): string {
  if (value === null) return 'NULL'
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${where}: ${value} is not a SQL number`)
    return String(value)
  }
  if (typeof value === 'string') {
    return value.includes('\u0000') ? hexText(value) : `'${value.replaceAll("'", "''")}'`
  }
  throw new Error(
    `${where}: cannot render a ${typeof value} parameter (only string, number, null, boolean)`,
  )
}

/** Copies a quoted run starting at `i` (the quote char), returning the index after it. */
function skipQuoted(sql: string, i: number, close: string, doubled: boolean): number {
  let j = i + 1
  while (j < sql.length) {
    if (sql[j] === close) {
      if (doubled && sql[j + 1] === close) {
        j += 2
        continue
      }
      return j + 1
    }
    j++
  }
  return sql.length
}

/**
 * One statement with its parameters inlined as literals. Placeholders are either all numbered
 * (`?N`, parameter N-1, may repeat) or all plain (`?`, left to right); a mix, an unused
 * parameter or a missing one throws. `?` inside string literals, quoted identifiers and
 * comments is left alone.
 */
function renderOne(stmt: Statement, index: number): { text: string; endsInLineComment: boolean } {
  const where = `statement ${index + 1}`
  const { sql, params } = stmt
  let out = ''
  let i = 0
  let plain = 0
  let numbered = false
  let plainSeen = false
  const used = new Set<number>()
  let endsInLineComment = false
  while (i < sql.length) {
    const ch = sql[i] as string
    let end = i + 1
    if (ch === "'" || ch === '"' || ch === '`') end = skipQuoted(sql, i, ch, true)
    else if (ch === '[') end = skipQuoted(sql, i, ']', false)
    else if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      end = nl < 0 ? sql.length : nl
      endsInLineComment = nl < 0
    } else if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2)
      end = close < 0 ? sql.length : close + 2
    } else if (ch === '?') {
      const digits = /^\d+/.exec(sql.slice(i + 1))?.[0]
      let n: number
      if (digits !== undefined) {
        numbered = true
        n = Number(digits)
        end = i + 1 + digits.length
        if (n < 1) throw new Error(`${where}: ?${digits} is not a valid placeholder`)
        n -= 1
      } else {
        plainSeen = true
        n = plain++
      }
      if (numbered && plainSeen) throw new Error(`${where}: mixes ? and ?N placeholders`)
      if (n >= params.length) throw new Error(`${where}: missing parameter ${n + 1}`)
      used.add(n)
      out += literal(params[n], `${where} parameter ${n + 1}`)
      i = end
      continue
    }
    out += sql.slice(i, end)
    i = end
  }
  for (let n = 0; n < params.length; n++) {
    if (!used.has(n)) throw new Error(`${where}: parameter ${n + 1} is never used`)
  }
  return { text: out, endsInLineComment }
}

/**
 * SQL text for `wrangler d1 execute --file`: each statement with literals, ended by `;`. A
 * statement that ends inside a `--` comment gets a newline first, so the `;` is not part of the
 * comment.
 */
export function renderStatements(stmts: Statement[]): string {
  return stmts
    .map((s, i) => {
      const { text, endsInLineComment } = renderOne(s, i)
      return endsInLineComment ? `${text}\n;\n` : `${text.replace(/;\s*$/, '')};\n`
    })
    .join('')
}

/**
 * The statements of a SQL text, as wrangler splits it for `d1 execute --file`: each ends with
 * `;` outside string literals ('…' with doubled quotes), quoted identifiers ("…", `…`, […]) and
 * comments (`--` to the end of the line, `/* … *\/`). Comments are left out; empty statements
 * are dropped. The fake wrangler keeps a plain JS copy (test/fixtures/split-sql.mjs).
 */
export function splitSql(sql: string): string[] {
  return scanSql(sql).statements
}

/** `splitSql`, and whether the text ends inside a quoted literal or identifier. */
export function scanSql(sql: string): { statements: string[]; unterminated: boolean } {
  const statements: string[] = []
  let current = ''
  let unterminated = false
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i] as string
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch
      let j = i + 1
      let closed = false
      while (j < n) {
        if (sql[j] === close) {
          if (close !== ']' && sql[j + 1] === close) {
            j += 2
            continue
          }
          closed = true
          break
        }
        j++
      }
      if (!closed) unterminated = true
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
      if (current.trim() !== '') statements.push(current.trim())
      current = ''
      i++
    } else {
      current += ch
      i++
    }
  }
  if (current.trim() !== '') statements.push(current.trim())
  return { statements, unterminated }
}
