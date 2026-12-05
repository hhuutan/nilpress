import { auditSystemTables } from '../audit/schema'
import { systemSchema } from '../auth/schema'
import type { ResolvedCollection, ResolvedConfig } from '../content/resolve'
import type { FieldDef } from '../fields/types'
import { formSystemTables, formTables } from '../forms/schema'
import { mediaSystemTables } from '../media/schema'
import { siteSystemTables } from '../site/schema'

export type ColumnSpec = { name: string; type: 'TEXT' | 'INTEGER' | 'REAL'; notNull?: boolean }

export type IndexSpec = { name: string; columns: string[]; unique: boolean }

export type TableSpec =
  | {
      name: string
      kind: 'table'
      columns: ColumnSpec[]
      primaryKey: string[]
      indexes: IndexSpec[]
    }
  | { name: string; kind: 'fts'; columns: string[]; unindexed: string[] }

/** The columns of a field: one mapping per field kind, shared by content and form tables. */
export function fieldColumns(name: string, field: FieldDef): ColumnSpec[] {
  switch (field.kind) {
    case 'number':
      return [{ name, type: field.integer ? 'INTEGER' : 'REAL' }]
    case 'boolean':
      return [{ name, type: 'INTEGER' }]
    case 'richText':
      return [
        { name, type: 'TEXT' },
        { name: `${name}__html`, type: 'TEXT' },
      ]
    default:
      return [{ name, type: 'TEXT' }]
  }
}

export const text = (name: string, notNull = false): ColumnSpec =>
  notNull ? { name, type: 'TEXT', notNull } : { name, type: 'TEXT' }

export function index(table: string, columns: string[], unique: boolean): IndexSpec {
  return { name: `${unique ? 'ux' : 'ix'}_${table}__${columns.join('_')}`, columns, unique }
}

function fieldsOf(c: ResolvedCollection, names: string[]): ColumnSpec[] {
  return names.flatMap((n) => fieldColumns(n, c.fields[n] as FieldDef))
}

function collectionSpecs(c: ResolvedCollection): TableSpec[] {
  const { tables } = c
  const out: TableSpec[] = []
  const slugLocalized = c.slugField !== null && c.localizedFields.includes(c.slugField)
  const sharedSlug = c.slugField !== null && !slugLocalized ? c.slugField : null

  const main = (name: string, live: boolean): TableSpec => ({
    name,
    kind: 'table',
    columns: [
      text('id', true),
      text('created_at'),
      text('updated_at'),
      text('created_by'),
      text('updated_by'),
      // A draft main row keeps the first publish time while every locale is offline.
      text('published_at'),
      ...(live ? [] : [text('review_requested_at'), text('review_requested_by')]),
      ...fieldsOf(c, c.sharedFields),
    ],
    primaryKey: ['id'],
    indexes: [
      ...(live && sharedSlug ? [index(name, [sharedSlug], true)] : []),
      index(name, ['created_at'], false),
      // Live lists newest-published first (feeds) read their page through it.
      ...(live && !c.singleton ? [index(name, ['published_at'], false)] : []),
    ],
  })

  const locales = (name: string, live: boolean): TableSpec => ({
    name,
    kind: 'table',
    columns: [
      text('entry_id', true),
      text('locale', true),
      text('updated_at'),
      ...(live ? [text('published_at')] : []),
      ...fieldsOf(c, c.localizedFields),
    ],
    primaryKey: ['entry_id', 'locale'],
    indexes:
      live && slugLocalized && c.slugField ? [index(name, ['locale', c.slugField], true)] : [],
  })

  const relation = (name: string): TableSpec => ({
    name,
    kind: 'table',
    columns: [
      text('entry_id', true),
      text('target_id', true),
      { name: 'position', type: 'INTEGER' },
    ],
    primaryKey: ['entry_id', 'target_id'],
    indexes: [index(name, ['target_id'], false)],
  })

  out.push(main(tables.main, true), locales(tables.locales, true))
  if (tables.draftMain !== null && tables.draftLocales !== null) {
    out.push(main(tables.draftMain, false), locales(tables.draftLocales, false))
  }
  for (const r of Object.values(tables.relations)) {
    out.push(relation(r.live))
    if (tables.draftMain !== null) out.push(relation(r.draft))
  }
  if (tables.fts !== null) {
    out.push({
      name: tables.fts,
      kind: 'fts',
      columns: ['entry_id', 'locale', 'v', ...c.searchableFields],
      unindexed: ['entry_id', 'locale', 'v'],
    })
  }
  return out
}

export function schemaFor(config: ResolvedConfig): TableSpec[] {
  return [...config.collections.values()]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap(collectionSpecs)
}

/** System tables, content tables, form tables, then plugin tables; for migrations and tests. */
export function allTablesFor(config: ResolvedConfig): TableSpec[] {
  return [
    ...systemSchema(),
    ...siteSystemTables(),
    ...auditSystemTables(),
    ...mediaSystemTables(),
    ...formSystemTables(),
    ...schemaFor(config),
    ...formTables(config),
    ...config.plugins.flatMap((p) => p.tables ?? []),
  ]
}
