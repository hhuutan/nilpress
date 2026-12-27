import type { FieldKind } from '../fields/types'
import { ident } from '../util/ident'
import { backfillStatements } from './backfill'
import { columnSql, ddlFor, indexSql } from './ddl'
import type { TableSpec } from './model'
import { applyRenamePlan, type RenamePlan } from './renames'
import { type SchemaSnapshot, type SchemaSnapshotV1, upgradeSnapshot } from './snapshot'

export type MigrationPlan = {
  statements: string[]
  warnings: string[]
  destructive: boolean
  manual: string[]
  /** The migration renames tables or columns (`-- nilpress: renames` in its header). */
  renames?: boolean
}

type Plain = Extract<TableSpec, { kind: 'table' }>
type Fts = Extract<TableSpec, { kind: 'fts' }>

const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])

/** Field kinds stored as JSON text: a move into or out of them needs a data migration. */
const JSON_KINDS: ReadonlySet<FieldKind> = new Set(['richText', 'json', 'group', 'images'])

/**
 * The migration from `prev` (the last generated snapshot, `null` for an empty database) to
 * `next`. A version-1 `prev` has no field kinds, so the kind checks are skipped for that run.
 * With `renames` (from `planRenames`), `prev` is first rewritten to the schema its statements
 * leave behind, so a completed rename produces no drop/add pair.
 */
export function diffSnapshots(
  prev: SchemaSnapshot | SchemaSnapshotV1 | null,
  next: SchemaSnapshot,
  opts: { renames?: RenamePlan } = {},
): MigrationPlan {
  const upgraded = prev === null ? null : upgradeSnapshot(prev)
  const old =
    upgraded === null || opts.renames === undefined
      ? upgraded
      : applyRenamePlan(upgraded, opts.renames, next)
  const before = new Map((old?.tables ?? []).map((t) => [t.name, t]))
  const after = new Map(next.tables.map((t) => [t.name, t]))
  const names = (m: Map<string, TableSpec>) => [...m.keys()].sort()

  const created: string[] = []
  const columnAdds: string[] = []
  const indexChanges: string[] = []
  const indexCreates: string[] = []
  const columnDrops: string[] = []
  const tableDrops: string[] = []
  const ftsRebuilds: string[] = []
  const warnings: string[] = []
  const manual: string[] = []
  let destructive = false
  // Indexes created on tables that already exist (a new table starts empty).
  let newIndexes = 0

  const diffTable = (a: Plain, b: Plain) => {
    const oldCols = new Map(a.columns.map((c) => [c.name, c]))
    const newCols = new Map(b.columns.map((c) => [c.name, c]))
    for (const c of b.columns) {
      const old = oldCols.get(c.name)
      if (!old) {
        if (c.notNull) {
          manual.push(`${a.name}.${c.name}: cannot add a NOT NULL column to an existing table`)
        } else columnAdds.push(`ALTER TABLE ${a.name} ADD COLUMN ${columnSql(c)}`)
      } else if (old.type !== c.type || Boolean(old.notNull) !== Boolean(c.notNull)) {
        manual.push(
          `${a.name}.${c.name}: definition changed from ${columnSql(old)} to ${columnSql(c)}; migrate the data manually`,
        )
      }
    }
    for (const c of a.columns) {
      if (newCols.has(c.name)) continue
      columnDrops.push(`ALTER TABLE ${a.name} DROP COLUMN ${ident(c.name)}`)
      warnings.push(`column ${c.name} will be dropped from ${a.name}; its data is lost`)
      destructive = true
    }
    if (!same(a.primaryKey, b.primaryKey)) {
      manual.push(
        `${a.name}: primary key changed from (${a.primaryKey.join(', ')}) to (${b.primaryKey.join(', ')}); rebuild the table manually`,
      )
    }
    const oldIdx = new Map(a.indexes.map((i) => [i.name, i]))
    const newIdx = new Map(b.indexes.map((i) => [i.name, i]))
    for (const i of a.indexes) {
      const n = newIdx.get(i.name)
      if (!n || n.unique !== i.unique || !same(n.columns, i.columns)) {
        indexChanges.push(`DROP INDEX IF EXISTS ${i.name}`)
      }
    }
    for (const i of b.indexes) {
      const o = oldIdx.get(i.name)
      if (!o || o.unique !== i.unique || !same(o.columns, i.columns)) {
        indexCreates.push(indexSql(a.name, i))
        newIndexes++
      }
    }
  }

  const diffFts = (a: Fts, b: Fts) => {
    if (same(a.columns, b.columns) && same(a.unindexed, b.unindexed)) return
    ftsRebuilds.push(`DROP TABLE IF EXISTS ${a.name}`, ...ddlFor(b))
    warnings.push(`full-text index for ${a.name} must be rebuilt (nilpress reindex)`)
  }

  // A field moving into or out of the JSON-encoded kinds keeps its column, but not its values.
  for (const [cName, c] of Object.entries(next.collections)) {
    const was = old?.collections[cName]
    if (!was) continue
    for (const [fName, f] of Object.entries(c.fields)) {
      const from = was.fields[fName]?.kind
      if (from === undefined || JSON_KINDS.has(from) === JSON_KINDS.has(f.kind)) continue
      manual.push(
        `${cName}.${fName}: kind changed from ${from} to ${f.kind}, which stores its values differently; convert the existing values manually`,
      )
    }
  }

  // A full-text table new to an existing collection starts empty: its entries must be indexed.
  for (const [cName, c] of Object.entries(next.collections)) {
    const fts = `${c.table}_fts`
    if (after.get(fts)?.kind === 'fts' && !before.has(fts) && before.has(c.table)) {
      warnings.push(
        `full-text index ${fts} is new and empty: run \`nilpress reindex --collection ${cName}\` after applying`,
      )
    }
  }

  for (const name of names(after)) {
    const b = after.get(name) as TableSpec
    const a = before.get(name)
    if (!a) created.push(...ddlFor(b))
    else if (a.kind === 'table' && b.kind === 'table') diffTable(a, b)
    else if (a.kind === 'fts' && b.kind === 'fts') diffFts(a, b)
    else manual.push(`${name}: table kind changed (${a.kind} to ${b.kind}); migrate manually`)
  }
  for (const name of names(before)) {
    if (after.has(name)) continue
    tableDrops.push(`DROP TABLE IF EXISTS ${name}`)
    // A full-text table holds only a copy of the content: dropping it loses nothing.
    if (before.get(name)?.kind === 'fts') continue
    warnings.push(`table ${name} will be dropped; its data is lost`)
    destructive = true
  }

  // Filled right after the columns are added, before any index on them exists: an UPDATE of an
  // indexed column also rewrites its index entries (measured at 10,000 entries on local D1: 3
  // rows written per row with the index, 1 without).
  const localizedNow = (opts.renames?.moves ?? []).filter((m) => m.localized)
  const backfills = backfillStatements(
    old,
    next,
    localizedNow.map((m) => `${m.collection}.${m.field}`),
  )
  for (const s of backfills) {
    // The counters write a few rows per collection, whatever its size.
    const table = /^UPDATE (\w+) /.exec(s)?.[1]
    if (table === undefined) continue
    warnings.push(`fills copied columns: writes one row per row of ${table}`)
  }

  // Creating an index writes about one row per row of its table.
  if (newIndexes > 0) {
    warnings.push(
      `new indexes on existing tables (${newIndexes}): creating one writes about one row per row of its table; on Workers Free (100,000 rows written a day) apply this migration on a day with room`,
    )
  }

  return {
    statements: [
      ...created,
      ...columnAdds,
      ...backfills,
      ...indexChanges,
      ...indexCreates,
      ...columnDrops,
      ...tableDrops,
      ...ftsRebuilds,
    ],
    warnings,
    destructive,
    manual,
  }
}

export function renderMigration(plan: MigrationPlan, title: string): string {
  const head = [
    `-- ${title}`,
    ...(plan.destructive ? ['-- nilpress: destructive'] : []),
    ...(plan.renames === true ? ['-- nilpress: renames'] : []),
    ...plan.warnings.map((w) => `-- WARNING: ${w}`),
    ...plan.manual.map((m) => `-- MANUAL: ${m}`),
  ].join('\n')
  if (plan.statements.length === 0) return `${head}\n`
  return `${head}\n\n${plan.statements.map((s) => `${s};\n`).join('')}`
}
