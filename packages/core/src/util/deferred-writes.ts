import type { Databases, TableDb } from '../system/databases'

/**
 * Writes that can wait until after the response (a session's sliding refresh, the audit rows
 * of non-content events, the purge queue), collected during a request and sent in one `batch`
 * per database. Each statement must be prepared on the database it targets.
 */
export class DeferredWrites {
  private readonly writes: Record<TableDb, D1PreparedStatement[]> = { main: [], aux: [] }

  add(target: TableDb, stmt: D1PreparedStatement): void {
    this.writes[target].push(stmt)
  }

  /** How many statements are waiting. */
  get size(): number {
    return this.writes.main.length + this.writes.aux.length
  }

  /**
   * Send the waiting statements, at most one batch per database, `main` first (one batch in
   * all when both are the same database), and forget them. A failure is logged, never thrown.
   */
  async flush(dbs: Databases): Promise<void> {
    const { main, aux } = this.writes
    this.writes.main = []
    this.writes.aux = []
    const batches: [string, D1Database, D1PreparedStatement[]][] =
      dbs.main === dbs.aux
        ? [['main', dbs.main, [...main, ...aux]]]
        : [
            ['main', dbs.main, main],
            ['aux', dbs.aux, aux],
          ]
    for (const [name, db, stmts] of batches) {
      if (stmts.length === 0) continue
      try {
        await db.batch(stmts)
      } catch (err) {
        console.error(`Deferred writes to the ${name} database failed`, err)
      }
    }
  }
}
