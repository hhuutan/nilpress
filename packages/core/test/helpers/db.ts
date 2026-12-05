import type { ResolvedConfig } from '../../src/content/resolve'
import { ddlFor } from '../../src/schema/ddl'
import { allTablesFor } from '../../src/schema/model'

export async function applySchema(db: D1Database, config: ResolvedConfig): Promise<void> {
  const statements = allTablesFor(config).flatMap(ddlFor)
  await db.batch(statements.map((sql) => db.prepare(sql)))
}

/** Apply the schema and delete every row, so a test starts from empty tables. */
export async function resetContent(db: D1Database, config: ResolvedConfig): Promise<void> {
  await applySchema(db, config)
  await db.batch(allTablesFor(config).map((t) => db.prepare(`DELETE FROM ${t.name}`)))
}
