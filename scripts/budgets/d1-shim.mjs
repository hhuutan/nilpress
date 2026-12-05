/**
 * A `D1Database`-compatible adapter over `node:sqlite` (`DatabaseSync`), for the CPU proxy
 * benchmark and for tests that want a local D1 without workerd.
 *
 *   const d1 = createD1()          // in memory; createD1('/path/to.sqlite') for a file
 *   d1.db                          // the D1Database: prepare().bind().first/all/run/raw, batch, exec
 *   d1.shimMs()                    // milliseconds spent inside SQLite since the last reset
 *   d1.resetShimMs()
 *   d1.calls()                     // the D1 calls since the last reset: [{ statements }, …]
 *   d1.resetCalls()
 *   d1.sqlite                      // the underlying DatabaseSync
 *   d1.close()
 *
 * Results have D1's shape (`{ results, success, meta }`). `meta.rows_read` and `rows_written`
 * are 0: SQLite does not report them (the rows-read test runs in workerd, against real D1).
 * Like D1, every statement is checked against D1's limits (d1-limits.mjs) before it runs.
 * Each `first`/`all`/`run`/`raw`, each `batch` and each `exec` is one call (a failed one too),
 * with its number of statements.
 * Not supported: sessions (`withSession`) and `dump`.
 */
import { DatabaseSync } from 'node:sqlite'
import { checkD1Statement, splitStatements } from './d1-limits.mjs'

/** Fails clearly when the runtime cannot host the shim. */
export function assertRuntime() {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 16)) {
    throw new Error(
      `The D1 shim needs Node 22.16 or newer: StatementSync.columns() and setReturnArrays() of node:sqlite arrived in 22.16 (this is ${process.versions.node}).`,
    )
  }
}

/** Fails clearly when this SQLite build has no FTS5, which core's search needs. */
function assertFts5(sqlite) {
  try {
    sqlite.exec(
      'CREATE VIRTUAL TABLE temp.__fts5_probe USING fts5(x); DROP TABLE temp.__fts5_probe',
    )
  } catch (cause) {
    throw new Error(
      `The SQLite built into this Node (${process.versions.node}) has no FTS5, which Nilpress search needs.`,
      { cause },
    )
  }
}

/** D1 binds JSON-like values; SQLite wants null, numbers, strings and bytes. */
function bindValue(v) {
  if (v === undefined || v === null) return null
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v instanceof ArrayBuffer) return new Uint8Array(v)
  if (Array.isArray(v)) return Uint8Array.from(v)
  return v
}

/** D1 returns a BLOB as an array of byte values. */
function outRow(row) {
  const out = { ...row }
  for (const key in out) if (out[key] instanceof Uint8Array) out[key] = Array.from(out[key])
  return out
}

export function createD1(location = ':memory:') {
  assertRuntime()
  const sqlite = new DatabaseSync(location)
  assertFts5(sqlite)
  let shim = 0
  let calls = []
  /** Records one D1 call of `statements` statements. */
  const count = (statements) => {
    calls.push({ statements })
  }

  /** Runs `fn` and adds the time it took to `shimMs`. */
  const timed = (fn) => {
    const t0 = performance.now()
    try {
      return fn()
    } finally {
      shim += performance.now() - t0
    }
  }

  const meta = (extra) => ({
    duration: 0,
    changes: 0,
    last_row_id: 0,
    changed_db: false,
    size_after: 0,
    rows_read: 0,
    rows_written: 0,
    served_by: 'nilpress-d1-shim',
    ...extra,
  })

  /** Runs one prepared statement; `rows` are objects, or arrays when `arrays` is set. */
  const execute = (sql, params, arrays = false) =>
    timed(() => {
      checkD1Statement(sql, params)
      const stmt = sqlite.prepare(sql)
      if (stmt.columns().length > 0) {
        if (arrays) stmt.setReturnArrays(true)
        const rows = stmt.all(...params)
        return { results: arrays ? rows : rows.map(outRow), meta: meta({}) }
      }
      const r = stmt.run(...params)
      return {
        results: [],
        meta: meta({
          changes: Number(r.changes),
          last_row_id: Number(r.lastInsertRowid),
          changed_db: r.changes > 0,
        }),
      }
    })

  const prepared = (sql, params) => ({
    bind: (...values) => prepared(sql, values.map(bindValue)),
    first: async (column) => {
      count(1)
      const { results } = execute(sql, params)
      const row = results[0]
      if (row === undefined) return null
      if (column === undefined) return row
      if (!(column in row)) throw new Error(`D1_ERROR: no such column: ${column}`)
      return row[column]
    },
    all: async () => {
      count(1)
      return { ...execute(sql, params), success: true }
    },
    run: async () => {
      count(1)
      return { ...execute(sql, params), success: true }
    },
    raw: async (opts) => {
      count(1)
      const { results } = execute(sql, params, true)
      const rows = results.map((r) => r.map((v) => (v instanceof Uint8Array ? Array.from(v) : v)))
      if (opts?.columnNames === true) {
        const names = timed(() =>
          sqlite
            .prepare(sql)
            .columns()
            .map((c) => c.name),
        )
        return [names, ...rows]
      }
      return rows
    },
    // For the batch: the SQL and bound values.
    sql,
    params,
  })

  const db = {
    prepare: (sql) => prepared(sql, []),
    batch: async (statements) => {
      count(statements.length)
      timed(() => sqlite.exec('BEGIN'))
      try {
        const out = statements.map((s) => ({ ...execute(s.sql, s.params), success: true }))
        timed(() => sqlite.exec('COMMIT'))
        return out
      } catch (err) {
        timed(() => sqlite.exec('ROLLBACK'))
        throw err
      }
    },
    exec: async (sql) => {
      const statements = splitStatements(sql)
      count(statements.length)
      for (const statement of statements) checkD1Statement(statement)
      timed(() => sqlite.exec(sql))
      return { count: statements.length, duration: 0 }
    },
    withSession: () => {
      throw new Error('The D1 shim does not support sessions')
    },
    dump: () => {
      throw new Error('The D1 shim does not support dump')
    },
  }

  return {
    db,
    sqlite,
    shimMs: () => shim,
    resetShimMs: () => {
      shim = 0
    },
    calls: () => calls.map((c) => ({ ...c })),
    resetCalls: () => {
      calls = []
    },
    close: () => sqlite.close(),
  }
}
