import type { ResolvedConfig } from '../content/resolve'
import type { FieldKind } from '../fields/types'
import { isAuxTable, type TableDb } from '../system/databases'
import { allTablesFor, type TableSpec } from './model'

/**
 * A table in a snapshot, with the database it lives in: `aux` (`DB_AUX`) for `isAuxTable`
 * tables when `auxDatabase` is on, else `main` (`DB`).
 */
export type SnapshotTable = TableSpec & { db: TableDb }

/** A collection or singleton in a snapshot: its main table and the kind of each field. */
export type SnapshotCollection = {
  table: string
  fields: Record<string, { kind: FieldKind; localized: boolean }>
}

/**
 * The schema a migration was generated for (`migrations/_snapshot.json`): every table, plus the
 * collections and forms that own them, so the next diff can see field kinds and (later) renames.
 */
export type SchemaSnapshot = {
  version: 2
  tables: SnapshotTable[]
  collections: Record<string, SnapshotCollection>
  forms: Record<string, { table: string }>
}

/** A snapshot written before the collection and form maps existed: tables only. */
export type SchemaSnapshotV1 = { version: 1; tables: TableSpec[] }

const byName = <T extends { name: string }>(a: T, b: T) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

const sortedKeys = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((k) => [k, record[k] as T]),
  )

/**
 * Deterministic snapshot: tables and indexes sorted by name, columns keep schema order, map keys
 * sorted (fields keep config order). Without maps, the snapshot has none. Every table gets its
 * database: `aux` for `isAuxTable` tables with `opts.auxDatabase`, else `main`.
 */
export function toSnapshot(
  tables: TableSpec[],
  maps: Pick<SchemaSnapshot, 'collections' | 'forms'> = { collections: {}, forms: {} },
  opts: { auxDatabase?: boolean } = {},
): SchemaSnapshot {
  const dbOf = (name: string): TableDb =>
    opts.auxDatabase === true && isAuxTable(name) ? 'aux' : 'main'
  const sorted = [...tables].sort(byName).map((t): SnapshotTable => {
    if (t.kind === 'fts') {
      return {
        name: t.name,
        db: dbOf(t.name),
        kind: 'fts',
        columns: [...t.columns],
        unindexed: [...t.unindexed],
      }
    }
    return {
      name: t.name,
      db: dbOf(t.name),
      kind: 'table',
      columns: t.columns.map((c) => ({ ...c })),
      primaryKey: [...t.primaryKey],
      indexes: [...t.indexes].sort(byName).map((i) => ({ ...i, columns: [...i.columns] })),
    }
  })
  const collections: Record<string, SnapshotCollection> = {}
  for (const [name, c] of Object.entries(maps.collections)) {
    const fields: SnapshotCollection['fields'] = {}
    for (const [f, d] of Object.entries(c.fields))
      fields[f] = { kind: d.kind, localized: d.localized }
    collections[name] = { table: c.table, fields }
  }
  const forms: SchemaSnapshot['forms'] = {}
  for (const [name, f] of Object.entries(maps.forms)) forms[name] = { table: f.table }
  return {
    version: 2,
    tables: sorted,
    collections: sortedKeys(collections),
    forms: sortedKeys(forms),
  }
}

/** The snapshot of a site's whole schema (system, content, form and plugin tables). */
export function snapshotFor(config: ResolvedConfig): SchemaSnapshot {
  const collections: Record<string, SnapshotCollection> = {}
  for (const c of config.collections.values()) {
    const fields: SnapshotCollection['fields'] = {}
    for (const [name, def] of Object.entries(c.fields)) {
      fields[name] = { kind: def.kind, localized: c.localizedFields.includes(name) }
    }
    collections[c.name] = { table: c.tables.main, fields }
  }
  const forms: SchemaSnapshot['forms'] = {}
  for (const f of config.forms.values()) forms[f.name] = { table: f.table }
  return toSnapshot(
    allTablesFor(config),
    { collections, forms },
    { auxDatabase: config.auxDatabase },
  )
}

/** A table of a snapshot written before tables had a database: in `main`. */
const withDb = (t: TableSpec & { db?: TableDb }): SnapshotTable =>
  t.db === 'aux' || t.db === 'main' ? (t as SnapshotTable) : { ...t, db: 'main' }

/**
 * A snapshot of either version as the current one: a version-1 snapshot gets empty maps, and a
 * table without a database (version 1, or version 2 before `auxDatabase`) is in `main`.
 */
export function upgradeSnapshot(s: SchemaSnapshot | SchemaSnapshotV1): SchemaSnapshot {
  const tables = (s.tables as (TableSpec & { db?: TableDb })[]).map(withDb)
  return s.version === 2 ? { ...s, tables } : { version: 2, tables, collections: {}, forms: {} }
}
