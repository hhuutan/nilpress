import { auditSystemTables } from '../audit/schema'
import { systemSchema } from '../auth/schema'
import { contentSystemTables } from '../content/counters'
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

/**
 * The live main row's sort columns copied into the live locale table, by main column. A list in
 * a locale that few entries have selects its page through an index on (locale, copy, entry_id),
 * reading only the entries that have the locale. The `__` keeps the names clear of field names.
 */
export const LOCALE_SORT_COPIES = {
  created_at: 'main__created_at',
  published_at: 'main__published_at',
} as const

/**
 * Whether the live locale table of `c` holds `LOCALE_SORT_COPIES`: a collection whose lists read
 * locale rows (it has localized fields). A singleton is never listed.
 */
export function hasLocaleSortCopies(c: ResolvedCollection): boolean {
  return !c.singleton && c.localizedFields.length > 0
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
      // Every default sort reads its page through one of these. The id tie-breaker makes the
      // order total, so a page boundary never repeats or skips an entry whose time is shared.
      ...(c.singleton
        ? []
        : [
            index(name, ['created_at', 'id'], false),
            index(name, ['published_at', 'id'], false),
            index(name, ['updated_at', 'id'], false),
            ...(live ? [] : [index(name, ['review_requested_at', 'id'], false)]),
            // An anonymous filter on a `filterable` field reads its newest page through this.
            ...(live
              ? c.filterableFields.map((f) => index(name, [f, 'created_at', 'id'], false))
              : []),
          ]),
    ],
  })

  const locales = (name: string, live: boolean): TableSpec => {
    const copies = live && hasLocaleSortCopies(c) ? Object.values(LOCALE_SORT_COPIES) : []
    return {
      name,
      kind: 'table',
      columns: [
        text('entry_id', true),
        text('locale', true),
        text('updated_at'),
        ...(live ? [text('published_at')] : []),
        ...fieldsOf(c, c.localizedFields),
        ...copies.map((copy) => text(copy)),
      ],
      primaryKey: ['entry_id', 'locale'],
      indexes: [
        ...(live && slugLocalized && c.slugField
          ? [index(name, ['locale', c.slugField], true)]
          : []),
        ...copies.map((copy) => index(name, ['locale', copy, 'entry_id'], false)),
      ],
    }
  }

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
    ...contentSystemTables(),
    ...schemaFor(config),
    ...formTables(config),
    ...config.plugins.flatMap((p) => p.tables ?? []),
  ]
}
