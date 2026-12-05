import { ident, idents } from '../util/ident'
import type { DbValue } from './rows'

/** D1 runs a compound SELECT (`… UNION ALL …`) of at most this many terms. */
export const MAX_COMPOUND_TERMS = 5

export function insertRow(
  db: D1Database,
  table: string,
  row: Record<string, DbValue>,
): D1PreparedStatement {
  const cols = Object.keys(row)
  const sql = `INSERT INTO ${table} (${idents(cols)}) VALUES (${cols.map(() => '?').join(', ')})`
  return db.prepare(sql).bind(...Object.values(row))
}

/** Full-row upsert. Unlike INSERT OR REPLACE it never deletes another row on a unique-index clash. */
export function upsertRow(
  db: D1Database,
  table: string,
  key: string[],
  row: Record<string, DbValue>,
): D1PreparedStatement {
  const cols = Object.keys(row)
  const set = cols.filter((c) => !key.includes(c)).map((c) => `${ident(c)} = excluded.${ident(c)}`)
  const sql = `INSERT INTO ${table} (${idents(cols)}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT (${idents(key)}) DO UPDATE SET ${set.join(', ')}`
  return db.prepare(sql).bind(...Object.values(row))
}

/**
 * Replace the relation rows of an entry with `ids`, keeping their order as `position`. With
 * `when`, each statement only acts while the condition holds.
 */
export function replaceRelation(
  db: D1Database,
  table: string,
  entryId: string,
  ids: string[],
  when?: SqlCondition,
): D1PreparedStatement[] {
  const cond = when === undefined ? '' : ` AND (${when.sql})`
  const params = when?.params ?? []
  const insert =
    when === undefined
      ? `INSERT INTO ${table} (entry_id, target_id, position) VALUES (?, ?, ?)`
      : `INSERT INTO ${table} (entry_id, target_id, position) SELECT ?, ?, ? WHERE ${when.sql}`
  return [
    db.prepare(`DELETE FROM ${table} WHERE entry_id = ?${cond}`).bind(entryId, ...params),
    ...ids.map((target, position) => db.prepare(insert).bind(entryId, target, position, ...params)),
  ]
}

/** A SQL condition with its parameters, appended to statements with `AND (…)` or `WHERE …`. */
export type SqlCondition = { sql: string; params: DbValue[] }

/** Insert a row unless its key is taken; the existing row is left as it is. */
export function insertRowIfAbsent(
  db: D1Database,
  table: string,
  row: Record<string, DbValue>,
): D1PreparedStatement {
  const cols = Object.keys(row)
  const sql = `INSERT INTO ${table} (${idents(cols)}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`
  return db.prepare(sql).bind(...Object.values(row))
}

/** Set `values` on the rows matching `where`. */
export function updateRows(
  db: D1Database,
  table: string,
  values: Record<string, DbValue>,
  where: SqlCondition,
): D1PreparedStatement {
  const set = Object.keys(values).map((c) => `${ident(c)} = ?`)
  return db
    .prepare(`UPDATE ${table} SET ${set.join(', ')} WHERE ${where.sql}`)
    .bind(...Object.values(values), ...where.params)
}
