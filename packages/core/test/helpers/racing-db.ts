/** A D1 binding that lets a test run another write between a repository's reads and its write. */
export interface RacingDb extends D1Database {
  /** How many write batches went through so far. */
  readonly writeBatches: number
}

/** The SQL of a statement: workerd's D1 statements carry it as `statement`. */
const sqlOf = (stmt: D1PreparedStatement): string =>
  (stmt as D1PreparedStatement & { statement?: string }).statement ?? ''

/** A batch writes when any of its statements is not a plain `SELECT`. */
const writes = (stmts: D1PreparedStatement[]): boolean =>
  stmts.some((s) => !/^\s*SELECT\b/i.test(sqlOf(s)))

/**
 * `db`, running `before()` once, just before it forwards the first write batch. Read batches
 * (such as the repository's state load) pass through untouched, so `before()` lands between a
 * write's reads and its batch.
 */
export function racingDb(
  db: D1Database,
  before: () => Promise<unknown> = async () => {},
): RacingDb {
  let raced = false
  let writeBatches = 0
  const batch = async <T>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
    if (writes(stmts)) {
      writeBatches++
      if (!raced) {
        raced = true
        await before()
      }
    }
    return db.batch<T>(stmts)
  }
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'batch') return batch
      if (prop === 'writeBatches') return writeBatches
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as RacingDb
}
