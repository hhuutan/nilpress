import { ident } from '../util/ident'
import { sqlString } from './cleanup'
import { columnSql, ddlFor, indexSql } from './ddl'
import { type ColumnSpec, type IndexSpec, index } from './model'
import type {
  SchemaSnapshot,
  SchemaSnapshotV1,
  SnapshotCollection,
  SnapshotTable,
} from './snapshot'

/**
 * Declared renames (`migrations/renames.json`): collections and singletons, fields as
 * `<collection>.<field>` (the new collection name when both are renamed in one run), and forms.
 */
export type Renames = {
  collections?: Record<string, string>
  fields?: Record<string, string>
  forms?: Record<string, string>
}

/** A field whose `localized` flag flipped (same name after renames, same kind). */
export type FieldMove = {
  collection: string
  field: string
  /** Whether the field is localized after the move. */
  localized: boolean
  /** Its columns (`<f>`, plus `<f>__html` for richText). */
  columns: string[]
  /** Table pairs, named after the renames: the live pair, then the draft pair. */
  tables: { from: string; to: string }[]
}

export type RenamePlan = {
  /** Run before the diff's statements (and after the cleanup statements). */
  statements: string[]
  /** Previous table name → its name after the renames. */
  tableMap: Record<string, string>
  /** Previous table name → previous column name → new column name. */
  columnMap: Record<string, Record<string, string>>
  /** Fields moved between the shared and the localized tables. */
  moves: FieldMove[]
  /** Previous full-text table → the table that replaces it (dropped, recreated empty). */
  ftsRebuilt: Record<string, string>
  /** The entries applied: all of them when there are no problems. */
  consumed: Renames
  /** Why the renames cannot be applied; nothing may be written when there are any. */
  problems: string[]
  warnings: string[]
  /** A field moves from localized to shared: the values of the other locales are dropped. */
  destructive: boolean
}

export const UPGRADE_PROBLEM =
  'migrations/_snapshot.json is a version-1 snapshot without the collection and form maps: run `nilpress migrate generate` once without renames to upgrade the snapshot'

const entries = (r: Record<string, string> | undefined) => Object.entries(r ?? {})

/** The tables of a collection in a snapshot, from its main table and the naming rules. */
function tablesOf(s: SchemaSnapshot, c: SnapshotCollection) {
  const names = new Set(s.tables.map((t) => t.name))
  const t = c.table.slice(2)
  const opt = (n: string) => (names.has(n) ? n : null)
  const relations: Record<string, { live: string; draft: string | null }> = {}
  for (const [f, d] of Object.entries(c.fields)) {
    const live = `r_${t}__${f}`
    if (d.kind === 'relation' && names.has(live)) {
      relations[f] = { live, draft: opt(`${live}__draft`) }
    }
  }
  return {
    base: t,
    main: c.table,
    locales: `${c.table}_locales`,
    draftMain: opt(`${c.table}__draft`),
    draftLocales: opt(`${c.table}_locales__draft`),
    fts: opt(`${c.table}_fts`),
    relations,
  }
}

const fieldColumnsOf = (field: string, kind: string) =>
  kind === 'richText' ? [field, `${field}__html`] : [field]

/** The previous snapshot as the database will be after the plan's statements. */
export function applyRenamePlan(
  prev: SchemaSnapshot,
  plan: Pick<RenamePlan, 'tableMap' | 'columnMap' | 'moves' | 'ftsRebuilt' | 'consumed'>,
  next: SchemaSnapshot,
): SchemaSnapshot {
  const nextByName = new Map(next.tables.map((t) => [t.name, t]))
  const tables: SnapshotTable[] = []
  for (const t of prev.tables) {
    if (t.kind === 'fts') {
      if (plan.ftsRebuilt[t.name] !== undefined) continue
      tables.push(t)
      continue
    }
    const name = plan.tableMap[t.name] ?? t.name
    const cols = plan.columnMap[t.name] ?? {}
    const col = (c: string) => cols[c] ?? c
    tables.push({
      name,
      db: t.db,
      kind: 'table',
      columns: t.columns.map((c) => ({ ...c, name: col(c.name) })),
      primaryKey: t.primaryKey.map(col),
      indexes: t.indexes.map((i) => renamedIndex(t.name, i, name, col)),
    })
  }
  const byName = new Map(tables.map((t) => [t.name, t]))
  for (const move of plan.moves) {
    for (const pair of move.tables) {
      const from = byName.get(pair.from)
      const to = byName.get(pair.to)
      if (from?.kind !== 'table' || to?.kind !== 'table') continue
      const moved = from.columns.filter((c) => move.columns.includes(c.name))
      from.columns = from.columns.filter((c) => !move.columns.includes(c.name))
      from.indexes = from.indexes.filter((i) => !i.columns.some((c) => move.columns.includes(c)))
      const target = nextByName.get(pair.to)
      to.columns.push(
        ...moved.map(
          (c) =>
            (target?.kind === 'table' ? target.columns.find((n) => n.name === c.name) : null) ?? c,
        ),
      )
    }
  }
  for (const created of Object.values(plan.ftsRebuilt)) {
    const spec = nextByName.get(created)
    if (spec?.kind === 'fts') tables.push(spec)
  }

  const collectionRenames = plan.consumed.collections ?? {}
  const fieldRenames = plan.consumed.fields ?? {}
  const collections: SchemaSnapshot['collections'] = {}
  for (const [name, c] of Object.entries(prev.collections)) {
    const to = collectionRenames[name] ?? name
    const fields: SnapshotCollection['fields'] = {}
    for (const [f, d] of Object.entries(c.fields)) {
      const renamed = fieldRenames[`${to}.${f}`]
      const g = renamed === undefined ? f : (renamed.split('.')[1] ?? f)
      const move = plan.moves.find((m) => m.collection === to && m.field === g)
      fields[g] = { kind: d.kind, localized: move === undefined ? d.localized : move.localized }
    }
    collections[to] = { table: plan.tableMap[c.table] ?? c.table, fields }
  }
  const formRenames = plan.consumed.forms ?? {}
  const forms: SchemaSnapshot['forms'] = {}
  for (const [name, f] of Object.entries(prev.forms)) {
    forms[formRenames[name] ?? name] = { table: plan.tableMap[f.table] ?? f.table }
  }
  return { version: 2, tables, collections, forms }
}

/** An index after its table and columns were renamed; a generated name follows them. */
function renamedIndex(
  table: string,
  i: IndexSpec,
  newTable: string,
  col: (c: string) => string,
): IndexSpec {
  const columns = i.columns.map(col)
  const generated = index(table, i.columns, i.unique).name === i.name
  return {
    name: generated ? index(newTable, columns, i.unique).name : i.name,
    columns,
    unique: i.unique,
  }
}

const empty = (): RenamePlan => ({
  statements: [],
  tableMap: {},
  columnMap: {},
  moves: [],
  ftsRebuilt: {},
  consumed: {},
  problems: [],
  warnings: [],
  destructive: false,
})

/** Checks the declared renames against both snapshots; the problems, or none. */
function check(renames: Renames, prev: SchemaSnapshot, next: SchemaSnapshot): string[] {
  const problems: string[] = []
  const pairs = (
    kind: 'collection' | 'form',
    map: Record<string, string> | undefined,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
  ) => {
    const targets = new Set<string>()
    for (const [from, to] of entries(map)) {
      const at = `renames.json ${kind}s: "${from}" → "${to}"`
      if (typeof to !== 'string') problems.push(`${at}: the new name must be a string`)
      else if (!Object.hasOwn(before, from)) {
        problems.push(`${at}: there is no ${kind} "${from}" in the previous snapshot`)
      } else if (!Object.hasOwn(after, to)) {
        problems.push(`${at}: there is no ${kind} "${to}" in nilpress.config.ts`)
      } else if (Object.hasOwn(after, from)) {
        problems.push(`${at}: "${from}" is still in nilpress.config.ts`)
      } else if (Object.hasOwn(before, to)) {
        problems.push(`${at}: "${to}" already exists in the previous snapshot`)
      } else if (targets.has(to)) {
        problems.push(`${at}: another ${kind} is renamed to "${to}" too`)
      }
      targets.add(to)
    }
  }
  pairs('collection', renames.collections, prev.collections, next.collections)
  pairs('form', renames.forms, prev.forms, next.forms)

  const back = new Map(entries(renames.collections).map(([from, to]) => [to, from]))
  const targets = new Set<string>()
  for (const [key, value] of entries(renames.fields)) {
    const at = `renames.json fields: "${key}" → "${value}"`
    if (typeof value !== 'string') {
      problems.push(`${at}: the new name must be a string`)
      continue
    }
    const from = key.split('.')
    const to = value.split('.')
    if (from.length > 2 || to.length > 2) {
      problems.push(
        `${at}: renaming a field inside a group is not supported; migrate it manually (drop and add, then copy the values)`,
      )
      continue
    }
    const [c, f] = from
    const [c2, g] = to
    if (from.length !== 2 || to.length !== 2 || !c || !f || !c2 || !g) {
      problems.push(`${at}: write fields as "<collection>.<field>"`)
      continue
    }
    if (c !== c2) {
      problems.push(`${at}: a field cannot move to another collection`)
      continue
    }
    const was = prev.collections[back.get(c) ?? c]
    const now = next.collections[c]
    if (now === undefined && Object.hasOwn(renames.collections ?? {}, c)) {
      problems.push(`${at}: "${c}" is renamed: write the field with the new collection name`)
    } else if (now === undefined) {
      problems.push(`${at}: there is no collection "${c}" in nilpress.config.ts`)
    } else if (was === undefined) {
      problems.push(`${at}: there is no collection "${c}" in the previous snapshot`)
    } else if (!Object.hasOwn(was.fields, f)) {
      problems.push(`${at}: there is no field "${key}" in the previous snapshot`)
    } else if (!Object.hasOwn(now.fields, g)) {
      problems.push(`${at}: there is no field "${value}" in nilpress.config.ts`)
    } else if (Object.hasOwn(now.fields, f)) {
      problems.push(`${at}: "${key}" is still in nilpress.config.ts`)
    } else if (Object.hasOwn(was.fields, g)) {
      problems.push(`${at}: "${value}" already exists in the previous snapshot`)
    } else if (targets.has(value)) {
      problems.push(`${at}: another field is renamed to "${value}" too`)
    } else if (was.fields[f]?.kind !== now.fields[g]?.kind) {
      problems.push(
        `${at}: the kind changes too (${was.fields[f]?.kind} to ${now.fields[g]?.kind}); rename in one run and change the kind in another, or migrate manually`,
      )
    }
    targets.add(value)
  }
  return problems
}

/**
 * The statements that apply declared renames (collections, fields, forms) and move fields whose
 * `localized` flag flipped, plus the maps `diffSnapshots` rewrites the previous snapshot with.
 * Table names come from the snapshots' maps, never from string replacement. Renamed or changed
 * full-text tables are dropped and recreated empty, with a reindex warning.
 */
export function planRenames(
  renames: Renames,
  prev: SchemaSnapshot | SchemaSnapshotV1,
  next: SchemaSnapshot,
  opts: { defaultLocale?: string } = {},
): RenamePlan {
  const plan = empty()
  const declared =
    entries(renames.collections).length +
      entries(renames.fields).length +
      entries(renames.forms).length >
    0
  if (prev.version === 1) {
    if (declared) plan.problems.push(UPGRADE_PROBLEM)
    return plan
  }
  plan.problems = check(renames, prev, next)
  if (plan.problems.length > 0) return plan
  if (renames.collections && entries(renames.collections).length > 0) {
    plan.consumed.collections = { ...renames.collections }
  }
  if (renames.fields && entries(renames.fields).length > 0) {
    plan.consumed.fields = { ...renames.fields }
  }
  if (renames.forms && entries(renames.forms).length > 0) {
    plan.consumed.forms = { ...renames.forms }
  }

  const prevNames = new Map(prev.tables.map((t) => [t.name, t]))
  const nextNames = new Map(next.tables.map((t) => [t.name, t]))
  const tableRenames: string[] = []
  const columnRenames: string[] = []
  const reindex = new Set<string>()
  const rename = (from: string, to: string) => {
    tableRenames.push(`ALTER TABLE ${from} RENAME TO ${to}`)
    plan.tableMap[from] = to
  }

  // Collections: every table keeps its rows under the new name; the FTS table is rebuilt.
  const collectionTo = new Map(entries(renames.collections))
  const collectionFrom = new Map(entries(renames.collections).map(([a, b]) => [b, a]))
  for (const [from, to] of collectionTo) {
    const a = tablesOf(prev, prev.collections[from] as SnapshotCollection)
    const b = tablesOf(next, next.collections[to] as SnapshotCollection)
    const t = b.base
    rename(a.main, b.main)
    rename(a.locales, b.locales)
    if (a.draftMain !== null) rename(a.draftMain, `c_${t}__draft`)
    if (a.draftLocales !== null) rename(a.draftLocales, `c_${t}_locales__draft`)
    for (const [f, r] of Object.entries(a.relations)) {
      rename(r.live, `r_${t}__${f}`)
      if (r.draft !== null) rename(r.draft, `r_${t}__${f}__draft`)
    }
    if (a.fts !== null) {
      plan.ftsRebuilt[a.fts] = `c_${t}_fts`
      reindex.add(to)
    }
  }
  for (const [from, to] of entries(renames.forms)) {
    rename(
      (prev.forms[from] as { table: string }).table,
      (next.forms[to] as { table: string }).table,
    )
  }

  // Fields: columns renamed in every table that holds them; a many-relation renames its tables.
  const current = (table: string) => plan.tableMap[table] ?? table
  for (const [key, value] of entries(renames.fields)) {
    const [c, f] = key.split('.') as [string, string]
    const g = value.split('.')[1] as string
    const was = prev.collections[collectionFrom.get(c) ?? c] as SnapshotCollection
    const field = was.fields[f] as { kind: string; localized: boolean }
    const a = tablesOf(prev, was)
    const t = tablesOf(next, next.collections[c] as SnapshotCollection).base
    const relation = a.relations[f]
    if (relation !== undefined) {
      tableRenames.push(`ALTER TABLE ${current(relation.live)} RENAME TO r_${t}__${g}`)
      plan.tableMap[relation.live] = `r_${t}__${g}`
      if (relation.draft !== null) {
        tableRenames.push(`ALTER TABLE ${current(relation.draft)} RENAME TO r_${t}__${g}__draft`)
        plan.tableMap[relation.draft] = `r_${t}__${g}__draft`
      }
      continue
    }
    const holders = field.localized ? [a.locales, a.draftLocales] : [a.main, a.draftMain]
    const columns = fieldColumnsOf(f, field.kind)
    for (const table of holders) {
      if (table === null) continue
      const spec = prevNames.get(table)
      for (const column of columns) {
        if (spec?.kind !== 'table' || !spec.columns.some((x) => x.name === column)) continue
        const renamed = g + column.slice(f.length)
        columnRenames.push(
          `ALTER TABLE ${current(table)} RENAME COLUMN ${ident(column)} TO ${ident(renamed)}`,
        )
        plan.columnMap[table] = { ...plan.columnMap[table], [column]: renamed }
      }
    }
    const fts = a.fts === null ? undefined : prevNames.get(a.fts)
    if (fts?.kind === 'fts' && a.fts !== null && fts.columns.includes(f)) {
      plan.ftsRebuilt[a.fts] = `c_${t}_fts`
      reindex.add(c)
    }
  }

  // Moves: a field whose `localized` flag flipped keeps its values.
  const moveStatements: string[] = []
  for (const [to, now] of Object.entries(next.collections)) {
    const from = collectionFrom.get(to) ?? to
    const was = prev.collections[from]
    if (was === undefined) continue
    const a = tablesOf(prev, was)
    const b = tablesOf(next, now)
    const fieldBack = new Map(
      entries(renames.fields)
        .filter(([k]) => k.startsWith(`${to}.`))
        .map(([k, v]) => [v.split('.')[1] as string, k.split('.')[1] as string]),
    )
    for (const [g, d] of Object.entries(now.fields)) {
      const f = fieldBack.get(g) ?? g
      const old = was.fields[f]
      if (old === undefined || old.kind !== d.kind || old.localized === d.localized) continue
      if (a.relations[f] !== undefined) continue
      const pairs = [{ main: current(a.main), locales: current(a.locales) }]
      if (a.draftMain !== null && a.draftLocales !== null && b.draftMain !== null) {
        pairs.push({ main: current(a.draftMain), locales: current(a.draftLocales) })
      }
      const move: FieldMove = {
        collection: to,
        field: g,
        localized: d.localized,
        columns: fieldColumnsOf(g, d.kind),
        tables: pairs.map((p) =>
          d.localized ? { from: p.main, to: p.locales } : { from: p.locales, to: p.main },
        ),
      }
      if (!d.localized && opts.defaultLocale === undefined) {
        plan.problems.push(`${to}.${g} becomes shared: planRenames needs the default locale`)
        continue
      }
      plan.moves.push(move)
      if (!d.localized) {
        plan.destructive = true
        plan.warnings.push(
          `${to}.${g} becomes shared: each entry keeps its ${opts.defaultLocale} value; the values of the other locales are dropped`,
        )
      }
      moveStatements.push(...moveSql(move, next, opts.defaultLocale ?? ''))
    }
  }
  if (plan.problems.length > 0) return { ...empty(), problems: plan.problems }

  // Indexes: generated names follow their table and columns; a moved column loses its index.
  const after = applyRenamePlan(prev, plan, next)
  const afterNames = new Map(after.tables.map((t) => [t.name, t]))
  const indexDrops: string[] = []
  const indexCreates: string[] = []
  for (const t of prev.tables) {
    if (t.kind !== 'table') continue
    const renamed = afterNames.get(plan.tableMap[t.name] ?? t.name)
    if (renamed?.kind !== 'table') continue
    const cols = plan.columnMap[t.name] ?? {}
    for (const i of t.indexes) {
      const target = renamedIndex(t.name, i, renamed.name, (c) => cols[c] ?? c)
      const kept = renamed.indexes.some((n) => n.name === target.name)
      if (kept && target.name === i.name) continue
      indexDrops.push(`DROP INDEX IF EXISTS ${i.name}`)
      if (kept) indexCreates.push(indexSql(renamed.name, target))
    }
  }

  const ftsStatements: string[] = []
  for (const [old, created] of Object.entries(plan.ftsRebuilt)) {
    ftsStatements.push(`DROP TABLE IF EXISTS ${old}`)
    const spec = nextNames.get(created)
    if (spec?.kind === 'fts') ftsStatements.push(...ddlFor(spec))
  }
  for (const c of [...reindex].sort()) {
    const fts = `${(next.collections[c] as SnapshotCollection).table}_fts`
    if (!nextNames.has(fts)) continue
    plan.warnings.push(
      `full-text index ${fts} is recreated empty: run \`nilpress reindex --collection ${c}\` after applying`,
    )
  }

  plan.statements = [
    ...tableRenames,
    ...columnRenames,
    ...indexDrops,
    ...moveStatements,
    ...indexCreates,
    ...ftsStatements,
  ]
  return plan
}

/** Add the columns to the target tables, copy the values, then drop them from the source. */
function moveSql(move: FieldMove, next: SchemaSnapshot, defaultLocale: string): string[] {
  const nextByName = new Map(next.tables.map((t) => [t.name, t]))
  const out: string[] = []
  const [live, draft] = move.tables
  for (const pair of move.tables) {
    const spec = nextByName.get(pair.to)
    const columns: ColumnSpec[] = move.columns.map(
      (c) =>
        (spec?.kind === 'table' ? spec.columns.find((x) => x.name === c) : undefined) ?? {
          name: c,
          type: 'TEXT',
        },
    )
    for (const c of columns) out.push(`ALTER TABLE ${pair.to} ADD COLUMN ${columnSql(c)}`)
    const isDraft = pair === draft
    const sets = move.columns.map((c) => {
      const col = ident(c)
      if (move.localized) {
        // Each locale row takes the entry's shared value (the draft main row, else the live one).
        const from = (main: string) =>
          `(SELECT ${col} FROM ${main} WHERE ${main}.id = ${pair.to}.entry_id)`
        if (!isDraft || live === undefined) return `${col} = ${from(pair.from)}`
        return `${col} = CASE WHEN EXISTS (SELECT 1 FROM ${pair.from} WHERE ${pair.from}.id = ${pair.to}.entry_id) THEN ${from(pair.from)} ELSE ${from(live.from)} END`
      }
      // The shared value is the default locale's (the draft row, else the live one).
      const locale = sqlString(defaultLocale)
      const from = (locales: string) =>
        `(SELECT ${col} FROM ${locales} WHERE ${locales}.entry_id = ${pair.to}.id AND ${locales}.locale = ${locale})`
      if (!isDraft || live === undefined) return `${col} = ${from(pair.from)}`
      return `${col} = CASE WHEN EXISTS (SELECT 1 FROM ${pair.from} WHERE ${pair.from}.entry_id = ${pair.to}.id AND ${pair.from}.locale = ${locale}) THEN ${from(pair.from)} ELSE ${from(live.from)} END`
    })
    out.push(`UPDATE ${pair.to} SET ${sets.join(', ')}`)
  }
  for (const pair of move.tables) {
    for (const c of move.columns) out.push(`ALTER TABLE ${pair.from} DROP COLUMN ${ident(c)}`)
  }
  return out
}
