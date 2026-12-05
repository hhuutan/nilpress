/** The real statement behind a counted one, for `batch`. */
const INNER = Symbol('inner')

type Counted = D1PreparedStatement & { [INNER]: D1PreparedStatement; sql: string }

/**
 * One D1 call: its method, the SQL of each statement it ran (one, except for a batch) and,
 * once it has answered, the rows it read and wrote: `meta.rows_read` of each statement
 * (`statementRowsRead`), and `rows_read` and `rows_written` summed over them (0 for `raw` and
 * `exec`, whose results carry no meta).
 */
export interface D1Call {
  method: 'first' | 'all' | 'run' | 'raw' | 'batch' | 'exec'
  sql: string[]
  statementRowsRead: number[]
  rowsRead: number
  rowsWritten: number
}

/** The column `first(column)` asks for is missing: D1's error. */
const columnNotFound = (column: string) =>
  new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`)

/**
 * `db` wrapped so that every D1 call counts: each `first`, `all`, `run` or `raw` of a
 * statement, each `batch` (whatever its size) and each `exec` is one call. `calls()` reads
 * the count, `statements()` the statements of each call in order (a batch's size, 1 for the
 * others), `rowsRead()` and `rowsWritten()` the rows they read and wrote, `log()` the calls
 * themselves; `reset()` forgets them. `onCall` sees each call as it is made (for a log shared
 * with other bindings); its rows are added to the call object when the call answers. `first`
 * runs as `all` (as D1 does), so that its rows are known.
 */
export function countDb(
  db: D1Database,
  onCall: (call: D1Call) => void = () => {},
): {
  db: D1Database
  calls: () => number
  statements: () => number[]
  rowsRead: () => number
  rowsWritten: () => number
  log: () => D1Call[]
  reset: () => void
} {
  let log: D1Call[] = []
  const record = (call: D1Call) => {
    log.push(call)
    onCall(call)
  }
  const call = (method: D1Call['method'], sql: string[]): D1Call => {
    const made: D1Call = { method, sql, statementRowsRead: [], rowsRead: 0, rowsWritten: 0 }
    record(made)
    return made
  }
  /** Adds the rows of `results` to `made`; returns them. */
  const metered = <R extends D1Result | D1Result[]>(made: D1Call, results: R): R => {
    for (const r of Array.isArray(results) ? results : [results]) {
      const read = r?.meta?.rows_read ?? 0
      made.statementRowsRead.push(read)
      made.rowsRead += read
      made.rowsWritten += r?.meta?.rows_written ?? 0
    }
    return results
  }
  const wrap = (inner: D1PreparedStatement, sql: string): Counted => {
    const stmt = {
      [INNER]: inner,
      sql,
      bind: (...values: unknown[]) => wrap(inner.bind(...values), sql),
      first: async (column?: string) => {
        const made = call('first', [sql])
        const row = metered(made, await inner.all()).results[0] as
          | Record<string, unknown>
          | undefined
        if (row === undefined) return null
        if (column === undefined) return row
        if (!Object.hasOwn(row, column)) throw columnNotFound(column)
        return row[column]
      },
      all: async () => metered(call('all', [sql]), await inner.all()),
      run: async () => metered(call('run', [sql]), await inner.run()),
      raw: (opts?: { columnNames?: boolean }) => {
        call('raw', [sql])
        // biome-ignore lint/suspicious/noExplicitAny: the overloads of raw() differ only in typing
        return inner.raw(opts as any)
      },
    }
    return stmt as unknown as Counted
  }
  const counted = {
    prepare: (sql: string) => wrap(db.prepare(sql), sql),
    batch: async (stmts: D1PreparedStatement[]) => {
      const made = call(
        'batch',
        stmts.map((s) => (s as Counted).sql ?? ''),
      )
      return metered(made, await db.batch(stmts.map((s) => (s as Counted)[INNER] ?? s)))
    },
    exec: (sql: string) => {
      call('exec', [sql])
      return db.exec(sql)
    },
    withSession: () => {
      throw new Error('countDb does not support sessions')
    },
  }
  return {
    db: counted as unknown as D1Database,
    calls: () => log.length,
    statements: () => log.map((c) => c.sql.length),
    rowsRead: () => log.reduce((n, c) => n + c.rowsRead, 0),
    rowsWritten: () => log.reduce((n, c) => n + c.rowsWritten, 0),
    log: () => [...log],
    reset: () => {
      log = []
    },
  }
}
