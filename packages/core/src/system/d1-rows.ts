/** The D1 rows an invocation read and wrote: `meta.rows_read` and `rows_written`, summed. */
export type D1Rows = { rowsRead: number; rowsWritten: number }

/** The binding behind each metered database. */
const bindings = new WeakMap<D1Database, D1Database>()

/** The binding `db` meters, or `db` itself: for caches kept per binding. */
export const unmetered = (db: D1Database): D1Database => bindings.get(db) ?? db

/**
 * `db` with the rows of every statement it runs added to `rows`: `all`, `run` and `batch`
 * results carry them, and `first` runs as `all` (as D1 itself does) to get them. `raw` and
 * `exec`, whose results carry none, and everything else go to `db` unmetered.
 */
export function meterD1(db: D1Database, rows: D1Rows): D1Database {
  const statements = new WeakMap<object, D1PreparedStatement>()
  const add = (r: D1Result | undefined) => {
    rows.rowsRead += r?.meta?.rows_read ?? 0
    rows.rowsWritten += r?.meta?.rows_written ?? 0
  }
  const own = <T extends object>(target: T, prop: string | symbol) => {
    const value = Reflect.get(target, prop, target)
    return typeof value === 'function' ? value.bind(target) : value
  }
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const metered = new Proxy(stmt, {
      get(target, prop) {
        switch (prop) {
          case 'bind':
            return (...values: unknown[]) => wrap(target.bind(...values))
          case 'all':
          case 'run':
            return async () => {
              const result = await target[prop]()
              add(result)
              return result
            }
          case 'first':
            return async (column?: string) => {
              const result = await target.all<Record<string, unknown>>()
              add(result)
              const row = result.results[0]
              if (row === undefined) return null
              if (column === undefined) return row
              if (row[column] === undefined) {
                throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`)
              }
              return row[column]
            }
          default:
            return own(target, prop)
        }
      },
    })
    statements.set(metered, stmt)
    return metered
  }
  const metered = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql))
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          const results = await target.batch(stmts.map((s) => statements.get(s) ?? s))
          for (const r of results) add(r)
          return results
        }
      }
      return own(target, prop)
    },
  })
  bindings.set(metered, db)
  return metered
}

/** `env` with its D1 bindings (`DB`, and `DB_AUX` when bound) metered into `rows`. */
export function meterEnv<E extends { DB: D1Database; DB_AUX?: D1Database }>(
  env: E,
  rows: D1Rows,
): E {
  return {
    ...env,
    DB: meterD1(env.DB, rows),
    ...(env.DB_AUX === undefined ? {} : { DB_AUX: meterD1(env.DB_AUX, rows) }),
  }
}
