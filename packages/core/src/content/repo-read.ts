import type { FieldDef } from '../fields/types'
import { MEDIA_RECORD_COLUMNS } from '../media/store'
import { hasLocaleSortCopies, LOCALE_SORT_COPIES } from '../schema/model'
import { ident } from '../util/ident'
import { type Cursor, decodeCursor, encodeCursor } from './cursor'
import {
  ftsCreatedAtSql,
  ftsGaps,
  ftsQuery,
  ftsRanges,
  ftsTimeSql,
  LEFTOVER_ROWIDS,
  OLD_ROWID_MAX,
} from './fts'
import { DEFAULT_SORT } from './indexed'
import { type ResolvedCollection, SCALAR_KINDS } from './resolve'
import { type DbValue, decodeField, type Row } from './rows'
import { MAX_COMPOUND_TERMS } from './sql'
import { type EntryView, type ListQuery, RepoError } from './types'

/** What the read operations need from ContentRepo. Internal, not public API. */
export interface ReadContext {
  db: D1Database
  locales: { default: string; available: string[] }
  collection(name: string): ResolvedCollection
}

type Version = 'live' | 'draft'
export type ViewRef = { id: string } | { slug: string }

const DEFAULT_LIMIT = 20
export const MAX_LIMIT = 100
const SORTABLE_COLUMNS = ['created_at', 'updated_at', 'published_at']

/**
 * The rows one version shows, as two CTEs: `m` (main rows, with the live `published_at` and a
 * `_draft` flag) and `lc` (locale rows). The draft version overlays draft rows on live rows.
 */
interface Sources {
  cte: string
  /** The parameters `cte` binds, before those of any statement built on it. */
  params: DbValue[]
  drafted: boolean
}

/**
 * The entries a draft read is about: a SELECT of their ids, as one column. The draft overlay is
 * then built over them alone (`sources`).
 */
interface EntryPick {
  sql: string
  params: DbValue[]
  /** Run the SELECT once a statement, not once for each table of the overlay (a slug lookup). */
  once?: true
}

/** A filter being built: SQL conditions joined with AND, and their bound parameters. */
export interface Filter {
  sql: string[]
  params: DbValue[]
}

/** The locales a view may come from: the requested one, then the default one on fallback. */
interface Scope {
  locale: string
  fallback: string | null
  /** No localized fields: every entry shows in every locale, without needing a locale row. */
  everyLocale: boolean
}

const badRequest = (message: string) => new RepoError('bad_request', message)

/** The conditions of a filter as one SQL expression (`1` when there are none). */
export const conditions = (filter: Filter) =>
  filter.sql.length === 0 ? '1' : filter.sql.join(' AND ')

const marks = (n: number) => Array.from({ length: n }, () => '?').join(', ')

/** The stored columns of fields `names`: a rich-text field's document, and its HTML with `html`. */
function columnsOf(col: ResolvedCollection, names: string[], html = true): string[] {
  return names.flatMap((n) =>
    html && (col.fields[n] as FieldDef).kind === 'richText' ? [n, `${n}__html`] : [n],
  )
}

/** Whether `version` of `col` overlays draft rows on live ones. */
const overlaid = (col: ResolvedCollection, version: Version): boolean =>
  version === 'draft' && col.tables.draftMain !== null && col.tables.draftLocales !== null

/**
 * The CTEs of `version`, with the columns of every field, or only of the fields `kept` names
 * (and the columns every row has); without `html`, a rich-text field's document only.
 *
 * With `pick`, the draft version holds the rows of those entries only. A read of a few entries
 * needs it: SQLite builds a compound `m` or `lc` whole, over every entry of the collection, for a
 * statement that uses it twice (the entry, then its locale rows), whatever condition the
 * statement puts on it. The live version needs none: its `m` and `lc` are plain tables to SQLite.
 */
function sources(
  col: ResolvedCollection,
  version: Version,
  kept?: ReadonlySet<string>,
  html = true,
  pick?: EntryPick,
): Sources {
  const t = col.tables
  const only = (names: string[]) => (kept === undefined ? names : names.filter((n) => kept.has(n)))
  const main = ['id', 'created_at', 'updated_at', 'created_by', 'updated_by']
  main.push(...columnsOf(col, only(col.sharedFields), html))
  const loc = [
    'entry_id',
    'locale',
    'updated_at',
    ...columnsOf(col, only(col.localizedFields), html),
  ]
  const cols = (names: string[], alias: string) =>
    names.map((c) => `${alias}.${ident(c)}`).join(', ')

  if (!overlaid(col, version)) {
    return {
      drafted: false,
      params: [],
      cte:
        `WITH m AS (SELECT ${cols(main, 'l')}, l.published_at, 0 AS _draft FROM ${t.main} l), ` +
        `lc AS (SELECT ${cols(loc, 'l')}, 0 AS _draft FROM ${t.locales} l)`,
    }
  }
  const dm = t.draftMain
  const dl = t.draftLocales
  const picked = (id: string) => `${id} IN (SELECT id FROM pick)`
  const where = (id: string) => (pick === undefined ? '' : ` WHERE ${picked(id)}`)
  const and = (id: string) => (pick === undefined ? '' : ` AND ${picked(id)}`)
  return {
    drafted: true,
    params: pick?.params ?? [],
    cte:
      `WITH ${pick === undefined ? '' : `pick(id) AS ${pick.once ? 'MATERIALIZED ' : ''}(${pick.sql}), `}` +
      `m AS (SELECT ${cols(main, 'd')}, l.published_at, 1 AS _draft FROM ${dm} d ` +
      `LEFT JOIN ${t.main} l ON l.id = d.id${where('d.id')} ` +
      `UNION ALL SELECT ${cols(main, 'l')}, l.published_at, 0 FROM ${t.main} l ` +
      `WHERE NOT EXISTS (SELECT 1 FROM ${dm} d WHERE d.id = l.id)${and('l.id')}), ` +
      `lc AS (SELECT ${cols(loc, 'd')}, 1 AS _draft FROM ${dl} d${where('d.entry_id')} ` +
      `UNION ALL SELECT ${cols(loc, 'l')}, 0 FROM ${t.locales} l WHERE NOT EXISTS ` +
      `(SELECT 1 FROM ${dl} d WHERE d.entry_id = l.entry_id AND d.locale = l.locale)${and('l.entry_id')})`,
  }
}

function checkVersion(version: unknown): Version {
  if (version !== 'live' && version !== 'draft') throw badRequest(`Unknown version "${version}"`)
  return version
}

/**
 * Whether a view of an entry of `col` in another locale than the default one falls back to the
 * default locale's row where the entry has none in its own (`fallback: 'default'`, with
 * localized fields).
 */
export const fallsBackToDefault = (col: ResolvedCollection): boolean =>
  col.fallback === 'default' && col.localizedFields.length > 0

function scopeFor(ctx: ReadContext, col: ResolvedCollection, locale: string): Scope {
  if (!ctx.locales.available.includes(locale)) throw badRequest(`Unknown locale "${locale}"`)
  const def = ctx.locales.default
  const everyLocale = col.localizedFields.length === 0
  const fallback = fallsBackToDefault(col) && locale !== def ? def : null
  return { locale, fallback, everyLocale }
}

/**
 * An SQL condition: the entry whose id is the SQL expression `entry` has a locale row in one of
 * `locales`, that is a row of `lc` (`sources`): a live row or, with `drafted`, a draft row. It
 * reads the locale tables by primary key, never `lc`: SQLite materializes a compound `lc` that a
 * statement reads twice, and a correlated use then scans it for every row.
 */
export function localeRowExists(
  col: ResolvedCollection,
  drafted: boolean,
  entry: string,
  locales: string[],
): { sql: string; params: DbValue[] } {
  const exists = (table: string) =>
    `EXISTS (SELECT 1 FROM ${table} x WHERE x.entry_id = ${entry} ` +
    `AND x.locale IN (${marks(locales.length)}))`
  const draft = col.tables.draftLocales
  if (!drafted || draft === null) return { sql: exists(col.tables.locales), params: locales }
  return {
    sql: `(${exists(draft)} OR ${exists(col.tables.locales)})`,
    params: [...locales, ...locales],
  }
}

/**
 * The entry (whose id is the SQL expression `entry`) has a row in a locale the view may come from
 * (applied before pagination).
 */
function visible(
  filter: Filter,
  col: ResolvedCollection,
  src: { drafted: boolean },
  scope: Scope,
  entry = 'm.id',
): void {
  if (scope.everyLocale) return
  const locales = scope.fallback === null ? [scope.locale] : [scope.locale, scope.fallback]
  const exists = localeRowExists(col, src.drafted, entry, locales)
  filter.sql.push(exists.sql)
  filter.params.push(...exists.params)
}

/**
 * The row of `alias` (with `entry_id` and `locale` columns) is the one the view uses: the
 * requested locale, or the fallback locale for an entry without the requested one.
 */
function localeMatch(
  col: ResolvedCollection,
  src: { drafted: boolean },
  alias: string,
  scope: Scope,
): { sql: string; params: DbValue[] } {
  if (scope.fallback === null) return { sql: `${alias}.locale = ?`, params: [scope.locale] }
  const requested = localeRowExists(col, src.drafted, `${alias}.entry_id`, [scope.locale])
  return {
    sql: `(${alias}.locale = ? OR (${alias}.locale = ? AND NOT ${requested.sql}))`,
    params: [scope.locale, scope.fallback, ...requested.params],
  }
}

/** A shared field stored in a plain column, or `null`. */
export function scalarField(col: ResolvedCollection, name: string): FieldDef | null {
  if (!col.sharedFields.includes(name)) return null
  const def = col.fields[name] as FieldDef
  return SCALAR_KINDS.has(def.kind) ? def : null
}

/**
 * Keep the entries whose fields hold the values of `where`. With `byIds` (a list of `ids`), the
 * conditions are written so that no index serves them (`+(…)`): SQLite would else read every
 * entry the filter matches through the index of a filterable field, not the listed entries by
 * their id.
 */
export function whereFilter(
  filter: Filter,
  col: ResolvedCollection,
  where: ListQuery['where'],
  byIds: boolean,
): void {
  const keep = (condition: string) => filter.sql.push(byIds ? `+(${condition})` : condition)
  for (const [name, value] of Object.entries(where ?? {})) {
    if (scalarField(col, name) === null) throw badRequest(`Cannot filter on "${name}"`)
    if (value === null) {
      keep(`m.${ident(name)} IS NULL`)
    } else if (typeof value === 'boolean') {
      keep(`m.${ident(name)} = ?`)
      filter.params.push(value ? 1 : 0)
    } else if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) {
      keep(`m.${ident(name)} = ?`)
      filter.params.push(value)
    } else {
      throw badRequest(`Invalid filter value for "${name}"`)
    }
  }
}

/** Keep entries whose FTS row of the version and locale the view uses matches `match`. */
function searchFilter(
  filter: Filter,
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  match: string,
): void {
  const fts = col.tables.fts
  if (fts === null) throw badRequest(`"${col.name}" has no searchable fields`)
  // Draft FTS rows exist only while the entry has a draft; otherwise its live rows stand in.
  const v = src.drafted
    ? `(${fts}.v = 'draft' OR (${fts}.v = 'live' AND NOT EXISTS ` +
      `(SELECT 1 FROM ${col.tables.draftMain} d WHERE d.id = ${fts}.entry_id)))`
    : `${fts}.v = 'live'`
  // Without localized fields every FTS row of the entry holds the same text.
  const locale = scope.everyLocale ? { sql: '1', params: [] } : localeMatch(col, src, fts, scope)
  filter.sql.push(
    `m.id IN (SELECT ${fts}.entry_id FROM ${fts} WHERE ${fts} MATCH ? AND ${v} AND ${locale.sql})`,
  )
  filter.params.push(match, ...locale.params)
}

/** Columns that are never NULL in any source: an ascending sort on them needs no NULLS LAST. */
const NEVER_NULL = new Set(['created_at'])
/** Columns that are never NULL in live rows (a draft never published has no `published_at`). */
const NEVER_NULL_LIVE = new Set(['created_at', 'published_at'])

/**
 * A sort (`-created_at`, `title`…) as its column, direction and the NULLS clause it needs, and
 * whether the column may be NULL in the rows read (`live`: of the live version).
 * NULLs sort last either way. A descending sort puts them last by itself; an ascending one needs
 * NULLS LAST, except on a column that is never NULL, where the clause would keep SQLite from
 * reading the order from an index.
 */
function sortOf(
  col: ResolvedCollection,
  sort: string,
  live: boolean,
): { key: string; dir: 'ASC' | 'DESC'; nulls: string; nullable: boolean } {
  const desc = sort.startsWith('-')
  const key = desc ? sort.slice(1) : sort
  if (!SORTABLE_COLUMNS.includes(key) && scalarField(col, key) === null) {
    throw badRequest(`Cannot sort by "${sort}"`)
  }
  const nullable = !(live ? NEVER_NULL_LIVE : NEVER_NULL).has(key)
  return { key, dir: desc ? 'DESC' : 'ASC', nulls: desc || nullable ? ' NULLS LAST' : '', nullable }
}

/** The ORDER BY of `sort` over the rows of `alias` (`m` by default), live rows with `live`. */
export function orderBy(
  col: ResolvedCollection,
  sort: string = DEFAULT_SORT,
  alias = 'm',
  live = false,
): string {
  const { key, dir, nulls } = sortOf(col, sort, live)
  return `${alias}.${ident(key)} ${dir}${nulls}, ${alias}.id ${dir}`
}

export function pageOf(query: { limit?: number | undefined; offset?: number | undefined }): {
  limit: number
  offset: number
} {
  const limit = query.limit ?? DEFAULT_LIMIT
  const offset = query.offset ?? 0
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw badRequest(`limit must be an integer from 1 to ${MAX_LIMIT}`)
  }
  if (!Number.isInteger(offset) || offset < 0) throw badRequest('offset must be an integer ≥ 0')
  return { limit, offset }
}

/**
 * A query over `m` (`SELECT * FROM m …`) that selects the entries of a read, with its bound
 * parameters. The read's other statements select their rows through it, so all of them go in
 * one batch. It selects every column: SQLite flattens the draft overlay (a compound `m`) into
 * a query whose ORDER BY names only selected columns, and then reads just the page through the
 * sort indexes, where `SELECT m.id …` would sort every entry.
 */
interface Page {
  sql: string
  params: DbValue[]
  /** `Select.everyKey`. */
  everyKey: boolean
}

/**
 * The statements that read the locale and relation rows of the entries `page` selects: they
 * follow the read of the main rows in its batch, and `toViews` merges their results.
 */
function hydrateStatements(
  ctx: ReadContext,
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  page: Page,
): D1PreparedStatement[] {
  const { db } = ctx
  const head = `${src.cte}, p AS (${page.sql})`
  const locales = scope.fallback === null ? [scope.locale] : [scope.locale, scope.fallback]
  const stmts: D1PreparedStatement[] = []
  if (!scope.everyLocale) {
    stmts.push(
      db
        .prepare(
          `${head} SELECT * FROM lc WHERE lc.entry_id IN (SELECT id FROM p) ` +
            `AND lc.locale IN (${marks(locales.length)})`,
        )
        .bind(...src.params, ...page.params, ...locales),
    )
  }

  // An entry with a draft shows its draft relations, any other its live ones. One term per
  // field and version, in statements of at most MAX_COMPOUND_TERMS terms (D1's limit).
  const terms: string[] = []
  const fields: string[] = []
  for (const [field, r] of Object.entries(col.tables.relations)) {
    const versions = src.drafted
      ? [
          [r.live, ' WHERE _draft = 0'],
          [r.draft, ' WHERE _draft = 1'],
        ]
      : [[r.live, '']]
    for (const [table, where] of versions) {
      terms.push(
        `SELECT ? AS field, entry_id, target_id, position FROM ${table} ` +
          `WHERE entry_id IN (SELECT id FROM p${where})`,
      )
      fields.push(field)
    }
  }
  for (let i = 0; i < terms.length; i += MAX_COMPOUND_TERMS) {
    stmts.push(
      db
        .prepare(
          `${head} ${terms.slice(i, i + MAX_COMPOUND_TERMS).join(' UNION ALL ')} ` +
            'ORDER BY entry_id, field, position',
        )
        .bind(...src.params, ...page.params, ...fields.slice(i, i + MAX_COMPOUND_TERMS)),
    )
  }
  return stmts
}

/** The locale and relation rows of a read's entries, as `hydrateStatements` read them. */
interface Hydration {
  /** The locale rows (none without localized fields). */
  locales: Row[]
  /** The relation rows, each `(entry, field)` pair in position order. */
  relations: Row[]
}

/** The results of a read's `hydrateStatements`, in their order. */
function hydrationOf(scope: Scope, results: D1Result<Row>[]): Hydration {
  const rest = [...results]
  const localeResult = scope.everyLocale ? undefined : rest.shift()
  return { locales: localeResult?.results ?? [], relations: rest.flatMap((r) => r.results) }
}

/**
 * Merge the main rows of a read with the locale and relation rows of its entries into views of
 * the fields `names` (every field of the collection by default).
 */
function toViews(
  col: ResolvedCollection,
  scope: Scope,
  mains: Row[],
  hydration: Hydration,
  names: string[] = Object.keys(col.fields),
): EntryView[] {
  const localeRows = new Map<string, Row>()
  for (const row of hydration.locales) {
    localeRows.set(`${row.entry_id} ${row.locale}`, row)
  }
  const related = new Map<string, string[]>()
  // Each (entry, field) pair comes from one term, so its rows stay in position order.
  for (const row of hydration.relations) {
    const key = `${row.entry_id} ${row.field}`
    const list = related.get(key) ?? []
    list.push(String(row.target_id))
    related.set(key, list)
  }

  const views: EntryView[] = []
  for (const main of mains) {
    const id = String(main.id)
    let locale = scope.locale
    let localeRow = localeRows.get(`${id} ${locale}`)
    if (localeRow === undefined && scope.fallback !== null) {
      locale = scope.fallback
      localeRow = localeRows.get(`${id} ${locale}`)
    }
    // Defensive: the page and its locale rows are read in one batch, so they agree.
    if (localeRow === undefined && !scope.everyLocale) continue

    const fields: Record<string, unknown> = {}
    for (const name of names) {
      const def = col.fields[name] as FieldDef
      if (Object.hasOwn(col.tables.relations, name)) {
        fields[name] = related.get(`${id} ${name}`) ?? []
      } else {
        const row = col.localizedFields.includes(name) ? (localeRow as Row) : main
        fields[name] = decodeField(name, def, row)
      }
    }
    views.push({
      id,
      locale,
      updatedAt: String(main.updated_at ?? ''),
      publishedAt: typeof main.published_at === 'string' ? main.published_at : null,
      fields,
    })
  }
  return views
}

/**
 * The media the entries of a read use, by `np_media_usage` (both versions, every locale): each
 * row has the used id as `media_id` and the `np_media` columns of that item (null when it is
 * gone). A media resolver seeded with them looks up only ids the usage rows miss.
 */
export interface MediaUsage {
  rows: Row[]
}

/**
 * A result column `_media`: the media the entry whose id is the SQL expression `entry` uses
 * (`MediaUsage` rows), as a JSON array. A main row carries its own media this way, so a read
 * gets them without a statement of its own that selects its entries again (a list's page costs
 * about 3 rows an entry, each time it is selected). Its one parameter is the collection's name.
 */
function usageColumn(entry: string): string {
  const columns = MEDIA_RECORD_COLUMNS.map((c) => `, '${c}', md.${ident(c)}`).join('')
  return (
    `(SELECT json_group_array(json_object('media_id', u.media_id${columns})) ` +
    'FROM np_media_usage u LEFT JOIN np_media md ON md.id = u.media_id ' +
    `WHERE u.collection = ? AND u.entry_id = ${entry}) AS _media`
  )
}

/**
 * The JSON paths (`$."a"."b"`) of the media values a group's `fields` hold at any depth, below
 * `path`, each with whether it holds a list of ids (`images`) or one (`image`, `file`).
 */
function groupMediaPaths(
  fields: Record<string, FieldDef>,
  path: string,
): { path: string; many: boolean }[] {
  return Object.entries(fields).flatMap(([name, def]) => {
    const at = `${path}.${JSON.stringify(name)}`
    if (def.kind === 'image' || def.kind === 'file') return [{ path: at, many: false }]
    if (def.kind === 'images') return [{ path: at, many: true }]
    return def.kind === 'group' ? groupMediaPaths(def.fields, at) : []
  })
}

/**
 * The result columns `_media`, `_media1`, … of a summary list row (`summaryListStatement`, one
 * locale), one per media value its own fields `names` hold, in the main row `s` or the locale row
 * `lc` it was read with (the read's version, and the locale its view uses): the items that value
 * names, as `MediaUsage` rows (JSON arrays). Not the media of the other version, of other
 * locales or of other fields, which `usageColumn` reads too, and each item is looked up by key,
 * without its usage row (about a third of the rows). As with the usage rows, an id that names
 * no item gives a row with null `np_media` columns (an outer join), which the resolver takes as
 * looked up: it never costs a D1 call of its own. `null` when a field is rich text
 * (`described`): its images are read from the usage rows (`usageColumn`).
 */
function summaryMediaColumns(col: ResolvedCollection, names: string[]): string[] | null {
  const from: { id: string; from: string }[] = []
  for (const name of names) {
    const def = col.fields[name] as FieldDef
    if (def.kind === 'richText') return null
    const column = `${col.localizedFields.includes(name) ? 'lc' : 's'}.${ident(name)}`
    // A value that is not JSON holds no ids (as `decodeField` reads it).
    const json = `iif(json_valid(${column}), ${column}, NULL)`
    const one = (id: string) =>
      from.push({
        id: 'x.v',
        from: `FROM (SELECT ${id} AS v) x LEFT JOIN np_media md ON md.id = x.v WHERE x.v IS NOT NULL`,
      })
    const many = (path: string) =>
      from.push({
        id: 'j.value',
        from: `FROM json_each(${json}, '${path}') j LEFT JOIN np_media md ON md.id = j.value`,
      })
    if (def.kind === 'image' || def.kind === 'file') one(column)
    else if (def.kind === 'images') many('$')
    else if (def.kind === 'group') {
      for (const at of groupMediaPaths(def.fields, '$')) {
        if (at.many) many(at.path)
        else one(`json_extract(${json}, '${at.path}')`)
      }
    }
  }
  const columns = MEDIA_RECORD_COLUMNS.map((c) => `, '${c}', md.${ident(c)}`).join('')
  return from.map(
    (f, n) =>
      `(SELECT json_group_array(json_object('media_id', ${f.id}${columns})) ${f.from}) ` +
      `AS _media${n === 0 ? '' : n}`,
  )
}

/**
 * The `MediaUsage` rows of the `_media` columns of `rows` (`usageColumn`), or of its `count`
 * columns `_media`, `_media1`, … (`summaryMediaColumns`).
 */
function usageRows(rows: Row[], count = 1): Row[] {
  const out: Row[] = []
  for (const row of rows) {
    for (let n = 0; n < count; n++) {
      const value = row[n === 0 ? '_media' : `_media${n}`]
      if (typeof value === 'string') out.push(...(JSON.parse(value) as Row[]))
    }
  }
  return out
}

/** What a view read reads besides the views. */
export interface ViewReadOptions {
  /** Also read the media the entries use (`MediaUsage`), in the same batch. */
  media?: boolean
  /**
   * A list read only: its entries as summaries (`summaryFields`), not whole views. `related`
   * gives related views; `described` also keeps what an entry's description is made of.
   */
  summary?: Summary
}

/**
 * What a summary of an entry holds (`summaryFields`): `related`, a related view (what a card
 * shows); `described`, a related view with the documents of its rich-text fields too, which
 * `entryDescription` falls back to (the feed).
 */
export type Summary = 'related' | 'described'

/**
 * A read as statements and the decoder of their results, so that several reads can share one
 * batch: `decode` takes the results of `statements`, in order.
 */
export interface ReadStatements<T> {
  statements: D1PreparedStatement[]
  decode(results: D1Result<Row>[]): T
}

/** Run `read` in one batch (no call when it has no statements). */
export async function runRead<T>(db: D1Database, read: ReadStatements<T>): Promise<T> {
  if (read.statements.length === 0) return read.decode([])
  return read.decode(await db.batch<Row>(read.statements))
}

/**
 * The rows of `m` a read selects: `SELECT <columns> <from>`, bound to `params`. `columns` is `*`
 * unless `from` joins another table to `m` (then `m.*`, with what else the page needs). With
 * `everyKey`, a key of the page whose entry is gone is a row too, with a null `id` (`pageByKeys`).
 */
interface Select {
  from: string
  params: DbValue[]
  columns?: string
  everyKey?: boolean
}

const pageQuery = (select: Select): Page => ({
  sql: `SELECT ${select.columns ?? '*'} ${select.from}`,
  params: select.params,
  everyKey: select.everyKey === true,
})

/**
 * What `viewsRead` and `summaryRead` decode to: the views, the rows they were made from (a main
 * row each, with its locale columns in a summary; with `Select.everyKey`, also a row for each key
 * that gives no view), the results of the read's `extra` statements and the media its entries use.
 */
interface ViewsResult {
  views: EntryView[]
  rows: Row[]
  extra: D1Result<Row>[]
  media?: MediaUsage
}

/** The rows of a page that have an entry (`Select.everyKey`). */
const entriesOf = (rows: Row[]): Row[] => rows.filter((row) => row.id !== null)

/**
 * The read of the main rows `select` (`SELECT * FROM m …`, bound to `params`) picks, with the
 * locale and relation rows of the same entries, the statements of `extra` and, with `media`,
 * the media those entries use: each main row carries its own (`usageColumn`), read for the rows
 * `select` picks only (its query is a subquery of the main statement). Decodes to the views and
 * the results of `extra`.
 */
function viewsRead(
  ctx: ReadContext,
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  select: Select,
  extra: D1PreparedStatement[] = [],
  opts: ViewReadOptions = {},
): ReadStatements<ViewsResult> {
  const page = pageQuery(select)
  const media = opts.media === true
  const main = media
    ? ctx.db
        .prepare(`${src.cte} SELECT s.*, ${usageColumn('s.id')} FROM (${page.sql}) s`)
        .bind(...src.params, col.name, ...page.params)
    : ctx.db.prepare(`${src.cte} ${page.sql}`).bind(...src.params, ...page.params)
  return {
    statements: [main, ...extra, ...hydrateStatements(ctx, col, src, scope, page)],
    decode(results) {
      const [mains, ...rest] = results
      const extraResults = rest.splice(0, extra.length)
      const rows = mains?.results ?? []
      return {
        views: toViews(col, scope, entriesOf(rows), hydrationOf(scope, rest)),
        rows,
        extra: extraResults,
        ...(media ? { media: { rows: usageRows(rows) } } : {}),
      }
    },
  }
}

/** The slug field of `col`; a collection without one → `bad_request`. */
function slugFieldOf(col: ResolvedCollection): string {
  if (col.slugField === null) throw badRequest(`"${col.name}" has no slug field`)
  return col.slugField
}

/** The conditions that pick the entry `ref` names: by id, or by the slug of the locale. */
function refFilter(
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  ref: ViewRef,
  filter: Filter,
): void {
  if ('id' in ref) {
    filter.sql.push('m.id = ?')
    filter.params.push(ref.id)
    return
  }
  const slug = slugFieldOf(col)
  if (col.localizedFields.includes(slug)) {
    // The locale's slug; a draft row wins over a live row holding the same slug.
    const match = localeMatch(col, src, 'lc', scope)
    filter.sql.push(
      `m.id = (SELECT lc.entry_id FROM lc WHERE lc.${ident(slug)} = ? AND ${match.sql} ` +
        'ORDER BY lc.locale = ? DESC, lc._draft DESC LIMIT 1)',
    )
    filter.params.push(ref.slug, ...match.params, scope.locale)
  } else {
    filter.sql.push(`m.${ident(slug)} = ?`)
    filter.params.push(ref.slug)
  }
}

/** The main-row query of the one entry `filter` picks: a draft before a live entry, then by id. */
const firstEntry = (filter: Filter): Select => ({
  from: `FROM m WHERE ${conditions(filter)} ORDER BY m._draft DESC, m.id LIMIT 1`,
  params: filter.params,
})

/** The main-row query of the entry `ref` names, as `getEntryView` picks it. */
function entrySelect(col: ResolvedCollection, src: Sources, scope: Scope, ref: ViewRef): Select {
  const filter: Filter = { sql: [], params: [] }
  visible(filter, col, src, scope)
  refFilter(col, src, scope, ref, filter)
  return firstEntry(filter)
}

/**
 * The entry `ref` names in the draft version, for a draft overlay of that entry alone
 * (`sources`): its id, or the entry `refFilter` picks by the slug. The slug is looked up in the
 * draft and in the live table, each on its own: the live one by the index of its slugs, the draft
 * one, which has none, over the rows of the entries that have a draft. Two drafts may hold the
 * same slug until one is published: the lower id is picked, in every statement of the read.
 */
function draftPick(col: ResolvedCollection, scope: Scope, ref: ViewRef): EntryPick {
  if ('id' in ref) return { sql: 'SELECT ?', params: [ref.id] }
  const slug = slugFieldOf(col)
  const t = col.tables
  const drafted = { drafted: true }
  if (col.localizedFields.includes(slug)) {
    const match = (alias: string) => localeMatch(col, drafted, alias, scope)
    const draft = match('d')
    const live = match('l')
    // Every locale of `match`, so that the live lookup reads the index (locale, slug).
    const locales = scope.fallback === null ? [scope.locale] : [scope.locale, scope.fallback]
    return {
      sql:
        'SELECT entry_id FROM (' +
        `SELECT d.entry_id, d.locale, 1 AS _draft FROM ${t.draftLocales} d ` +
        `WHERE d.${ident(slug)} = ? AND ${draft.sql} ` +
        `UNION ALL SELECT l.entry_id, l.locale, 0 FROM ${t.locales} l ` +
        `WHERE l.locale IN (${marks(locales.length)}) AND l.${ident(slug)} = ? AND ${live.sql} ` +
        `AND NOT EXISTS (SELECT 1 FROM ${t.draftLocales} d ` +
        'WHERE d.entry_id = l.entry_id AND d.locale = l.locale)' +
        ') ORDER BY locale = ? DESC, _draft DESC, entry_id LIMIT 1',
      params: [ref.slug, ...draft.params, ...locales, ref.slug, ...live.params, scope.locale],
      once: true,
    }
  }
  // A shared slug: the first entry that shows in the locale.
  const holds = (alias: string): Filter => {
    const filter: Filter = { sql: [`${alias}.${ident(slug)} = ?`], params: [ref.slug] }
    visible(filter, col, drafted, scope, `${alias}.id`)
    return filter
  }
  const draft = holds('d')
  const live = holds('l')
  return {
    sql:
      `SELECT id FROM (SELECT d.id, 1 AS _draft FROM ${t.draftMain} d WHERE ${conditions(draft)} ` +
      `UNION ALL SELECT l.id, 0 FROM ${t.main} l WHERE ${conditions(live)} ` +
      `AND NOT EXISTS (SELECT 1 FROM ${t.draftMain} d WHERE d.id = l.id)` +
      ') ORDER BY _draft DESC, id LIMIT 1',
    params: [...draft.params, ...live.params],
    once: true,
  }
}

/**
 * The CTEs and the main-row query of the entry `ref` names in `version` (`entrySelect`), with the
 * fields `kept` names. The draft version is overlaid for that entry alone (`draftPick`), so its
 * read costs the rows of one entry, not of the collection.
 */
function entrySource(
  col: ResolvedCollection,
  version: Version,
  scope: Scope,
  ref: ViewRef,
  kept?: ReadonlySet<string>,
): { src: Sources; select: Select } {
  if (!overlaid(col, version)) {
    const src = sources(col, version, kept)
    return { src, select: entrySelect(col, src, scope, ref) }
  }
  const src = sources(col, version, kept, true, draftPick(col, scope, ref))
  // `m` holds the picked entry only.
  const filter: Filter = { sql: [], params: [] }
  visible(filter, col, src, scope)
  return { src, select: firstEntry(filter) }
}

/** The read of `getEntryView`. */
export function entryViewRead(
  ctx: ReadContext,
  collection: string,
  ref: ViewRef,
  locale: string,
  version: Version,
  opts: ViewReadOptions = {},
): ReadStatements<{ view: EntryView | null; media?: MediaUsage }> {
  const col = ctx.collection(collection)
  checkVersion(version)
  const scope = scopeFor(ctx, col, locale)
  const { src, select } = entrySource(col, version, scope, ref)
  const read = viewsRead(ctx, col, src, scope, select, [], opts)
  return {
    statements: read.statements,
    decode(results) {
      const { views, media } = read.decode(results)
      return { view: views[0] ?? null, ...(media === undefined ? {} : { media }) }
    },
  }
}

export async function getEntryView(
  ctx: ReadContext,
  collection: string,
  ref: ViewRef,
  locale: string,
  version: Version,
  opts: ViewReadOptions = {},
): Promise<{ view: EntryView | null; media?: MediaUsage }> {
  return runRead(ctx.db, entryViewRead(ctx, collection, ref, locale, version, opts))
}

/** One locale an entry is published in, as hreflang alternates need it. */
export interface LiveLocaleRow {
  /** The slug field's live value in that locale (`null` when unset or without a slug field). */
  slug: unknown
  /** Whether the live `seo.noindex` of that locale is `true`. */
  noindex: boolean
}

/** The live slug and `seo.noindex` of an entry in each locale it is published in itself. */
export interface LiveLocaleRows {
  /** The entry's id; `null` when it has no live row. */
  id: string | null
  /** locale → its row, in the order of the available locales. */
  rows: Map<string, LiveLocaleRow>
}

/**
 * Which entry `liveLocaleRowsRead` reads: the one `getEntryView` with `ref`, `locale` and
 * `version` picks, or the entry `id`.
 */
export type LiveEntry = { ref: ViewRef; locale: string; version: Version } | { id: string }

/** Field kinds stored as JSON that a view decodes (a group's `noindex` is read from it). */
const JSON_KINDS = new Set(['json', 'group'])

/**
 * The SQL value of `seo.noindex` in the stored column `column`: 1 when it holds a JSON object
 * whose `noindex` is `true`, else 0, as `groupOf(view.fields.seo).noindex === true` decides
 * it (invalid JSON reads as null, so 0). `0` when the field is not stored as JSON.
 */
function noindexColumn(def: FieldDef | undefined, column: string): string {
  if (def === undefined || !JSON_KINDS.has(def.kind)) return '0'
  const value = `coalesce(json_type(${column}, '$.noindex') = 'true', 0)`
  return `(CASE WHEN json_valid(${column}) THEN ${value} ELSE 0 END)`
}

/**
 * The read of the live slug and `seo.noindex` of `entry` in each locale it is published in
 * itself (no fallback): what `getEntryView(…, { id }, l, 'live')` gives for each locale `l`
 * whose view is in `l`, narrowed to what hreflang alternates need. One statement: the live main
 * row (by primary key) and the live locale rows of the entry, as `entry_id`, `locale`, `slug`
 * and `noindex` (no body, no relation rows).
 */
export function liveLocaleRowsRead(
  ctx: ReadContext,
  collection: string,
  entry: LiveEntry,
): ReadStatements<LiveLocaleRows> {
  const col = ctx.collection(collection)
  const t = col.tables
  const everyLocale = col.localizedFields.length === 0
  let head = ''
  let params: DbValue[] = []
  let picked = 'l.id = ?'
  if ('id' in entry) {
    params = [entry.id]
  } else {
    // Only the slug's column: the pick by slug reads it, nothing else does.
    const kept = new Set(col.slugField === null ? [] : [col.slugField])
    checkVersion(entry.version)
    const scope = scopeFor(ctx, col, entry.locale)
    const { src, select } = entrySource(col, entry.version, scope, entry.ref, kept)
    head = `${src.cte}, p AS (SELECT * ${select.from}) `
    params = [...src.params, ...select.params]
    picked = 'l.id IN (SELECT id FROM p)'
  }
  // A localized field is read from the locale row, a shared one from the main row.
  const columnOf = (field: string) =>
    `${col.localizedFields.includes(field) ? 'x' : 'l'}.${ident(field)}`
  const slug = col.slugField === null ? 'NULL' : columnOf(col.slugField)
  const noindex = noindexColumn(col.fields.seo, columnOf('seo'))
  // Without localized fields every locale shows the main row: no locale rows to read.
  const from = everyLocale
    ? `${t.main} l`
    : `${t.main} l LEFT JOIN ${t.locales} x ON x.entry_id = l.id`
  const locale = everyLocale ? 'NULL' : 'x.locale'
  const stmt = ctx.db
    .prepare(
      `${head}SELECT l.id AS entry_id, ${locale} AS locale, ${slug} AS slug, ` +
        `${noindex} AS noindex FROM ${from} WHERE ${picked}`,
    )
    .bind(...params)
  return {
    statements: [stmt],
    decode(results) {
      const found = results[0]?.results ?? []
      const first = found[0]
      const byLocale = new Map(found.map((row) => [String(row.locale), row]))
      const rows = new Map<string, LiveLocaleRow>()
      for (const l of ctx.locales.available) {
        const row = everyLocale ? first : byLocale.get(l)
        if (row === undefined) continue
        rows.set(l, { slug: row.slug ?? null, noindex: Number(row.noindex) === 1 })
      }
      return { id: first === undefined ? null : String(first.entry_id), rows }
    },
  }
}

/** `liveLocaleRowsRead` run on its own. */
export function getLiveLocaleRows(
  ctx: ReadContext,
  collection: string,
  entry: LiveEntry,
): Promise<LiveLocaleRows> {
  return runRead(ctx.db, liveLocaleRowsRead(ctx, collection, entry))
}

/** How many entries `getEntryViews` (and a list's `ids`) reads at once. */
export const MAX_VIEW_IDS = 100

/** `ids` without repeats; more than 100 distinct ids → `bad_request`. */
export function uniqueIds(ids: string[]): string[] {
  const unique = [...new Set(ids)]
  if (unique.length > MAX_VIEW_IDS) {
    throw badRequest(`At most ${MAX_VIEW_IDS} ids can be read at once`)
  }
  return unique
}

/**
 * Keep only the entries `ids` (bound as one JSON parameter, however many: D1 caps the bound
 * parameters of a statement). Returns the ORDER BY that lists them in the order of `ids`,
 * bound to `list`.
 */
export function idsFilter(filter: Filter, ids: string[]): { order: string; list: string } {
  onlyIds(filter, ids)
  return orderOfIds(ids)
}

/** Keep only the entries `ids`. */
function onlyIds(filter: Filter, ids: string[]): void {
  filter.sql.push('m.id IN (SELECT value FROM json_each(?))')
  filter.params.push(JSON.stringify(ids))
}

/** The entries `ids`, for a draft overlay of them alone (`sources`). */
const idsPick = (ids: string[]): EntryPick => ({
  sql: 'SELECT value FROM json_each(?)',
  params: [JSON.stringify(ids)],
})

/**
 * The ORDER BY that lists the rows of `alias` in the order of the ids bound as `idsList`: by the
 * place of the entry's id in that text. A lookup in the ids as rows (`json_each`) would read them
 * all again for each entry, in each statement of the read.
 *
 * The ids of the list may be any text of a request, and an entry's id is found at its own place
 * only: a quote within an id is escaped (`\"`), so `,"` followed by an id and a quote is a whole id
 * of the list, not a part of one or the start of a longer one. (It could also be the end of an id
 * with a comma last, for an entry whose own id starts with a comma; `newId` makes none.)
 */
const idsOrder = (alias: string) => `instr(?, ',' || json_quote(${alias}.id))`

/** `ids` as `idsOrder` searches them: `,"a","b"`, each id quoted as JSON, as `json_quote` does. */
const idsList = (ids: string[]) => ids.map((id) => `,${JSON.stringify(id)}`).join('')

/** The ORDER BY that lists the rows of `m` in the order of `ids`, and the `list` it binds. */
const orderOfIds = (ids: string[]) => ({ order: idsOrder('m'), list: idsList(ids) })

/**
 * The read of `getEntryViews`: the views of entries `ids` in input order, with the media they
 * use when `opts.media` is set.
 */
export function entryViewsRead(
  ctx: ReadContext,
  collection: string,
  ids: string[],
  locale: string,
  version: Version,
  opts: ViewReadOptions = {},
): ReadStatements<{ views: EntryView[]; media?: MediaUsage }> {
  const col = ctx.collection(collection)
  checkVersion(version)
  const scope = scopeFor(ctx, col, locale)
  const unique = uniqueIds(ids)
  const src = sources(col, version, undefined, true, idsPick(unique))
  if (unique.length === 0) {
    return {
      statements: [],
      decode: () => ({ views: [], ...(opts.media ? { media: { rows: [] } } : {}) }),
    }
  }
  const filter: Filter = { sql: [], params: [] }
  visible(filter, col, src, scope)
  // The draft overlay is built over these entries alone.
  if (!src.drafted) onlyIds(filter, unique)
  const read = viewsRead(
    ctx,
    col,
    src,
    scope,
    { from: `FROM m WHERE ${conditions(filter)}`, params: filter.params },
    [],
    opts,
  )
  return {
    statements: read.statements,
    decode(results) {
      const { views, media } = read.decode(results)
      const byId = new Map(views.map((view) => [view.id, view]))
      return {
        views: unique.flatMap((id) => byId.get(id) ?? []),
        ...(media === undefined ? {} : { media }),
      }
    },
  }
}

/**
 * The views of entries `ids` in input order; missing or hidden ones (and repeats) are left
 * out. More than 100 distinct ids → `bad_request`.
 */
export async function getEntryViews(
  ctx: ReadContext,
  collection: string,
  ids: string[],
  locale: string,
  version: Version,
): Promise<EntryView[]> {
  return (await runRead(ctx.db, entryViewsRead(ctx, collection, ids, locale, version))).views
}

/**
 * The fields of a related view of an entry of `col`: every field but rich text and relations.
 */
export function relatedFields(col: ResolvedCollection): string[] {
  return Object.entries(col.fields)
    .filter(([, def]) => def.kind !== 'richText' && def.kind !== 'relation')
    .map(([name]) => name)
}

/** Whether a related view of an entry of `col` holds every field: the entry's view itself. */
export const relatedViewIsWhole = (col: ResolvedCollection): boolean =>
  relatedFields(col).length === Object.keys(col.fields).length

/**
 * The fields of a `summary` of an entry of `col`, in field order: its `relatedFields`, and for
 * `described` its rich-text fields too (their documents, not their HTML).
 */
export function summaryFields(col: ResolvedCollection, summary: Summary): string[] {
  return Object.entries(col.fields)
    .filter(
      ([, def]) => def.kind !== 'relation' && (def.kind !== 'richText' || summary === 'described'),
    )
    .map(([name]) => name)
}

/**
 * The value of the localized rich-text field `name` of a `described` summary, read from `lc`:
 * `NULL` when a `textarea` field before it (in field order) holds an ASCII letter or digit.
 * Such a text is never blank, so `entryDescription` takes it (or an earlier field) first and
 * never reads this one; any other text leaves the document to read.
 */
function describedColumn(col: ResolvedCollection, name: string): string {
  const before: string[] = []
  for (const [field, def] of Object.entries(col.fields)) {
    if (field === name) break
    if (def.kind !== 'textarea') continue
    const alias = col.localizedFields.includes(field) ? 'lc' : 's'
    before.push(`${alias}.${ident(field)} GLOB '*[0-9A-Za-z]*'`)
  }
  const column = `lc.${ident(name)}`
  if (before.length === 0) return `, ${column}`
  return `, CASE WHEN ${before.join(' OR ')} THEN NULL ELSE ${column} END AS ${ident(name)}`
}

/**
 * The statement of a summary list: the main rows `page` (`SELECT * FROM m …`) selects, each with
 * the locale row its view uses (an entry without one is hidden) and, with `media`, the media it
 * uses (`_media`: of one locale, the media its summary's fields hold, `summaryMediaColumns`,
 * whose count it gives; of every locale or with rich text, all it uses, `usageColumn`), in one
 * statement: each row is both, as `toViews` takes them. `CROSS JOIN`
 * keeps the page the outer loop, so the locale rows are read by key, once per entry. The page's
 * order is applied again (`order`, over `s`): SQLite keeps it through the join for live rows,
 * not always for the draft overlay (a compound `m`). Only the columns of `names` (and of what
 * the page filters and sorts on). With `everyKey` the join is a `LEFT JOIN`, which keeps the page
 * outer as well, and every row of it.
 */
function summaryListStatement(
  ctx: ReadContext,
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  names: string[],
  summary: Summary,
  page: Page,
  order: { sql: string; params: DbValue[] },
  media: boolean,
): { statement: D1PreparedStatement; mediaColumns: number } {
  const narrow = media && !scope.everyLocale ? summaryMediaColumns(col, names) : null
  if (narrow === null) {
    // Every locale, or a rich-text field: all the media of each entry.
    const usage = media ? `, ${usageColumn('s.id')}` : ''
    const usageParams = media ? [col.name] : []
    if (scope.everyLocale) {
      const statement = ctx.db
        .prepare(`${src.cte} SELECT s.*${usage} FROM (${page.sql}) s ORDER BY ${order.sql}`)
        .bind(...src.params, ...usageParams, ...page.params, ...order.params)
      return { statement, mediaColumns: 1 }
    }
    return {
      statement: localizedSummaries(ctx, col, src, scope, names, summary, page, order, {
        sql: usage,
        params: usageParams,
      }),
      mediaColumns: 1,
    }
  }
  const usage = { sql: narrow.map((c) => `, ${c}`).join(''), params: [] }
  return {
    statement: localizedSummaries(ctx, col, src, scope, names, summary, page, order, usage),
    mediaColumns: narrow.length,
  }
}

/** `summaryListStatement` of one locale, with the media columns `usage`. */
function localizedSummaries(
  ctx: ReadContext,
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  names: string[],
  summary: Summary,
  page: Page,
  order: { sql: string; params: DbValue[] },
  usage: { sql: string; params: DbValue[] },
): D1PreparedStatement {
  const localized = col.localizedFields
    .filter((n) => names.includes(n))
    .map((n) =>
      summary === 'described' && (col.fields[n] as FieldDef).kind === 'richText'
        ? describedColumn(col, n)
        : `, lc.${ident(n)}`,
    )
  const match = localeMatch(col, src, 'lc', scope)
  return ctx.db
    .prepare(
      `${src.cte} SELECT s.*, lc.entry_id, lc.locale${localized.join('')}${usage.sql} ` +
        `FROM (${page.sql}) s ${page.everyKey ? 'LEFT' : 'CROSS'} JOIN lc ON lc.entry_id = s.id AND ${match.sql} ` +
        `ORDER BY ${order.sql}`,
    )
    .bind(...src.params, ...usage.params, ...page.params, ...match.params, ...order.params)
}

/** Where a related views read takes its entry ids from. */
interface IdsSource {
  /** CTE definitions (`name AS (…)`, comma-separated) the ids come from, or `''`. */
  with: string
  withParams: DbValue[]
  /** The FROM item that lists the ids, as column `value`. */
  from: string
  fromParams: DbValue[]
}

/**
 * The statement of the related views of the entries `ids` lists, with their media (`_media`)
 * when `media` is set: each id picks its main row, then the locale row the view uses (an entry
 * without one is hidden), in one statement: each row is both, as `toViews` takes them.
 * `CROSS JOIN` keeps the ids the outer loop, so every table is read by key, once per id.
 */
function relatedViewsStatement(
  ctx: ReadContext,
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  names: string[],
  ids: IdsSource,
  media: boolean,
): D1PreparedStatement {
  const head = ids.with === '' ? src.cte : `${src.cte}, ${ids.with}`
  const byIds = `FROM ${ids.from} j CROSS JOIN m ON m.id = j.value`
  const usage = media ? `, ${usageColumn('m.id')}` : ''
  const usageParams = media ? [col.name] : []
  if (scope.everyLocale) {
    return ctx.db
      .prepare(`${head} SELECT m.*${usage} ${byIds}`)
      .bind(...src.params, ...ids.withParams, ...usageParams, ...ids.fromParams)
  }
  const localized = columnsOf(
    col,
    col.localizedFields.filter((n) => names.includes(n)),
  ).map((c) => `, lc.${ident(c)}`)
  const match = localeMatch(col, src, 'lc', scope)
  return ctx.db
    .prepare(
      `${head} SELECT m.*, lc.entry_id, lc.locale${localized.join('')}${usage} ${byIds} ` +
        `JOIN lc ON lc.entry_id = m.id AND ${match.sql}`,
    )
    .bind(...src.params, ...ids.withParams, ...usageParams, ...ids.fromParams, ...match.params)
}

/** The related views of the rows of a `relatedViewsStatement`, in no particular order. */
function relatedViewsOf(
  col: ResolvedCollection,
  scope: Scope,
  names: string[],
  rows: Row[],
): EntryView[] {
  const locales = scope.everyLocale ? [] : rows
  return toViews(col, scope, rows, { locales, relations: [] }, names)
}

/**
 * The read of `getRelatedViews`: the related views of entries `ids` in input order, with the
 * media they use when `opts.media` is set. A related view is the view `getEntryViews` gives
 * (the same entries, locale and fallback) with only the `relatedFields` of the entry: no rich
 * text and no relations of its own. Its main row comes with its locale row and its media in one
 * statement (`relatedViewsStatement`), looked up by id: a few rows per entry, where a view also
 * reads its relation rows.
 */
export function relatedViewsRead(
  ctx: ReadContext,
  collection: string,
  ids: string[],
  locale: string,
  version: Version,
  opts: ViewReadOptions = {},
): ReadStatements<{ views: EntryView[]; media?: MediaUsage }> {
  const col = ctx.collection(collection)
  const names = relatedFields(col)
  const src = sources(col, checkVersion(version), new Set(names))
  const scope = scopeFor(ctx, col, locale)
  const unique = uniqueIds(ids)
  if (unique.length === 0) {
    return {
      statements: [],
      decode: () => ({ views: [], ...(opts.media ? { media: { rows: [] } } : {}) }),
    }
  }
  const media = opts.media === true
  const json = JSON.stringify(unique)
  const source = { with: '', withParams: [], from: 'json_each(?)', fromParams: [json] }
  return {
    statements: [relatedViewsStatement(ctx, col, src, scope, names, source, media)],
    decode(results) {
      const rows = results[0]?.results ?? []
      const byId = new Map(relatedViewsOf(col, scope, names, rows).map((view) => [view.id, view]))
      return {
        views: unique.flatMap((id) => byId.get(id) ?? []),
        ...(media ? { media: { rows: usageRows(rows) } } : {}),
      }
    },
  }
}

/**
 * The most relation fields `relationTargetsRead` reads in one statement: two compound SELECTs
 * of `MAX_COMPOUND_TERMS` terms. D1 refuses a statement whose subqueries nest much deeper
 * ("VIEWs and/or subqueries nested too deep", from 18 fields in three).
 */
export const MAX_TARGET_FIELDS = 2 * MAX_COMPOUND_TERMS

/**
 * The CTE definitions of `name`: the `UNION ALL` of `terms` (at most `MAX_COMPOUND_TERMS`
 * squared), in parts so that no compound SELECT has more than `MAX_COMPOUND_TERMS` terms (D1's
 * limit). Each term names its columns itself.
 */
function unionAllCtes(name: string, terms: string[]): string[] {
  if (terms.length <= MAX_COMPOUND_TERMS) return [`${name} AS (${terms.join(' UNION ALL ')})`]
  const defs: string[] = []
  const parts: string[] = []
  for (let i = 0; i < terms.length; i += MAX_COMPOUND_TERMS) {
    const part = `${name}_${parts.length}`
    defs.push(`${part} AS (${terms.slice(i, i + MAX_COMPOUND_TERMS).join(' UNION ALL ')})`)
    parts.push(`SELECT * FROM ${part}`)
  }
  return [...defs, `${name} AS (${parts.join(' UNION ALL ')})`]
}

/**
 * The read of the related views (see `relatedViewsRead`), with the media they use, of the
 * relation targets in collection `to` of the entry `getEntryView(…, collection, ref, locale,
 * 'live')` picks, in `locale`: one statement, run before that entry is known. Its targets come
 * from a subquery of the entry's relation rows and single relation columns (the locale row its
 * view uses, for a localized one), cut as a page cuts them: the relation fields in the order
 * they are declared, each in its own order, at most `limit` ids in all (a repeated id counts
 * again), then at most `MAX_VIEW_IDS` distinct ids in `to`. Decodes to the views found, in no
 * particular order; no statement when no relation field of `collection` points to `to`. More
 * than `MAX_TARGET_FIELDS` relation fields up to the last one that does → `bad_request`: the
 * page then reads those targets with a query of their own.
 */
export function relationTargetsRead(
  ctx: ReadContext,
  collection: string,
  ref: ViewRef,
  locale: string,
  to: string,
  limit: number,
): ReadStatements<{ views: EntryView[]; media: MediaUsage }> {
  const col = ctx.collection(collection)
  const fields: [string, FieldDef & { kind: 'relation' }][] = []
  for (const [name, def] of Object.entries(col.fields)) {
    if (def.kind === 'relation') fields.push([name, def])
  }
  // The fields after the last one that points to `to` cannot change its cut.
  let last = -1
  fields.forEach(([, def], i) => {
    if (def.to === to) last = i
  })
  if (last < 0) return { statements: [], decode: () => ({ views: [], media: { rows: [] } }) }
  if (last >= MAX_TARGET_FIELDS) {
    throw badRequest(`At most ${MAX_TARGET_FIELDS} relation fields can be read at once`)
  }
  const kept = new Set(fields.map(([name]) => name))
  if (col.slugField !== null) kept.add(col.slugField)
  const itemSrc = sources(col, 'live', kept)
  const itemScope = scopeFor(ctx, col, locale)
  const item = entrySelect(col, itemSrc, itemScope, ref)
  // One term per field: `f` its place, `position` the id's place in it.
  const terms: string[] = []
  const termParams: DbValue[] = []
  const toFields: number[] = []
  fields.slice(0, last + 1).forEach(([name, def], f) => {
    if (def.to === to) toFields.push(f)
    const r = col.tables.relations[name]
    const c = ident(name)
    if (r !== undefined) {
      terms.push(
        `SELECT ${f} AS f, position, target_id FROM ${r.live} ` +
          'WHERE entry_id = (SELECT id FROM it)',
      )
    } else if (!col.localizedFields.includes(name)) {
      terms.push(
        `SELECT ${f} AS f, 0 AS position, it.${c} AS target_id FROM it WHERE it.${c} IS NOT NULL`,
      )
    } else {
      const match = localeMatch(col, itemSrc, 'il', itemScope)
      terms.push(
        `SELECT ${f} AS f, 0 AS position, il.${c} AS target_id FROM ${col.tables.locales} il ` +
          `WHERE il.entry_id = (SELECT id FROM it) AND ${match.sql} AND il.${c} IS NOT NULL`,
      )
      termParams.push(...match.params)
    }
  })
  const inTo = `FROM cut WHERE f IN (${toFields.join(', ')})`
  const ctes = [
    // The entry's own CTEs (`m`, `lc`) hide the target collection's inside it.
    `it AS (${itemSrc.cte} SELECT * ${item.from})`,
    ...unionAllCtes('rel', terms),
    'cut AS (SELECT f, position, target_id FROM rel ORDER BY f, position LIMIT ?)',
    // At most `limit` ids, so at most MAX_VIEW_IDS distinct ones unless `limit` is higher. A
    // repeated id is read again, which costs less than making them distinct.
    limit <= MAX_VIEW_IDS
      ? `ids AS (SELECT target_id AS value ${inTo})`
      : `ids AS (SELECT target_id AS value ${inTo} GROUP BY target_id ` +
        `ORDER BY MIN(f * 4294967296 + position) LIMIT ${MAX_VIEW_IDS})`,
  ]
  const target = ctx.collection(to)
  const names = relatedFields(target)
  const src = sources(target, 'live', new Set(names))
  const scope = scopeFor(ctx, target, locale)
  const source = {
    with: ctes.join(', '),
    withParams: [...item.params, ...termParams, limit],
    from: 'ids',
    fromParams: [],
  }
  return {
    statements: [relatedViewsStatement(ctx, target, src, scope, names, source, true)],
    decode(results) {
      const rows = results[0]?.results ?? []
      return { views: relatedViewsOf(target, scope, names, rows), media: { rows: usageRows(rows) } }
    },
  }
}

/**
 * The related views of entries `ids` in input order (see `relatedViewsRead`); missing or hidden
 * ones (and repeats) are left out. More than 100 distinct ids → `bad_request`.
 */
export async function getRelatedViews(
  ctx: ReadContext,
  collection: string,
  ids: string[],
  locale: string,
  version: Version,
): Promise<EntryView[]> {
  return (await runRead(ctx.db, relatedViewsRead(ctx, collection, ids, locale, version))).views
}

/**
 * A page of `listEntries`. `total` is the number of matches (`null` with `count: false`);
 * `hasNext` tells whether entries follow the page: from the total, or with `peek` or `after`
 * from the entry read past the page (`null` with neither). A search read from the search index in
 * date order (`searchPage`) always reads that entry. Its page may then have fewer entries than
 * `limit`: a search row whose entry was deleted by hand takes a place. `next` is the cursor of the page's
 * last entry when `hasNext` is `true`, for `ListQuery.after`; else `null`, and always for a
 * list of `ids`.
 */
export interface ListPage {
  items: EntryView[]
  total: number | null
  hasNext: boolean | null
  next: string | null
  media?: MediaUsage
}

/**
 * `viewsRead` for summaries (`summaryFields` `names`): the page with its entries' locale rows
 * and media in one statement (`summaryListStatement`, in the page's `order`), and no relation
 * rows; then `extra`.
 */
function summaryRead(
  ctx: ReadContext,
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  names: string[],
  summary: Summary,
  select: Select,
  order: { sql: string; params: DbValue[] },
  extra: D1PreparedStatement[],
  media: boolean,
): ReadStatements<ViewsResult> {
  const page = pageQuery(select)
  const main = summaryListStatement(ctx, col, src, scope, names, summary, page, order, media)
  return {
    statements: [main.statement, ...extra],
    decode(results) {
      const [mains, ...extraResults] = results
      const rows = mains?.results ?? []
      const locales = scope.everyLocale ? [] : rows
      return {
        views: toViews(col, scope, entriesOf(rows), { locales, relations: [] }, names),
        rows,
        extra: extraResults,
        ...(media ? { media: { rows: usageRows(rows, main.mediaColumns) } } : {}),
      }
    },
  }
}

/**
 * The key a list's page is selected by, over the rows of its source: the sort column `sort` and
 * the id `id` (SQL expressions), in direction `dir`, with `nulls`; `nullable` when `sort` may be
 * NULL (`sortOf`), and `indexed` when an index of the source reads the rows in its order.
 */
interface PageKey {
  sort: string
  id: string
  dir: 'ASC' | 'DESC'
  nulls: string
  nullable: boolean
  indexed: boolean
}

/** The ORDER BY of `key`, over its own expressions or over the columns `sort` and `id`. */
const keyOrder = (key: PageKey, sort = key.sort, id = key.id) =>
  `${sort} ${key.dir}${key.nulls}, ${id} ${key.dir}`

/**
 * Where a list selects its page from: `from` (a FROM clause and its WHERE) bound to `params`,
 * ordered by `key`. `keys`, when set, is a FROM clause over the same entries that names only
 * columns of an index (no row of `m`), for the covering skip (`coveringSelect`).
 */
interface PageSource {
  from: string
  params: DbValue[]
  key: PageKey
  keys?: { from: string; params: DbValue[] }
  /**
   * The row of entry `id` in the table the key is read from, as a FROM clause and its WHERE,
   * where `column` is the key: for a cursor without its key (`afterCursor`).
   */
  entry(id: string): { column: string; from: string; params: DbValue[] }
}

/**
 * How a list that shows only the entries with a row in one locale selects its page through the
 * live locale table's sort copies (`LOCALE_SORT_COPIES`), keyed (locale, copy, entry_id), or
 * `null` when it selects its page through the main table. A list in a locale that few entries
 * have then reads the entries that have it, not every entry it passes over in the main table's
 * order.
 *
 * It applies to an unfiltered list of live rows, in a scope without fallback, by `created_at` or
 * `published_at` (either direction). The copies equal the main row's columns, so the order is
 * the main table's, and like those columns they are never NULL, but for the rows of an entry
 * that a Worker of the previous version wrote between the migration that added the copies and
 * its deploy, until the entry's next live write fills them in. A filtered or searched list
 * keeps the main table, where a filterable field's index or the search's matches bound what it
 * reads in the locales most entries have. The list has no filter, so its source has no other
 * condition than the locale.
 */
function localeDriver(
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  query: ListQuery,
): PageSource | null {
  if (src.drafted || scope.everyLocale || scope.fallback !== null) return null
  if (!hasLocaleSortCopies(col)) return null
  if (query.ids !== undefined || query.q !== undefined) return null
  if (Object.keys(query.where ?? {}).length > 0) return null
  const { key, dir, nulls } = sortOf(col, query.sort ?? DEFAULT_SORT, true)
  if (!Object.hasOwn(LOCALE_SORT_COPIES, key)) return null
  const copy = ident(LOCALE_SORT_COPIES[key as keyof typeof LOCALE_SORT_COPIES])
  const locales = col.tables.locales
  return {
    from: `FROM ${locales} x CROSS JOIN m ON m.id = x.entry_id WHERE x.locale = ?`,
    params: [scope.locale],
    // A copy may be NULL until its entry's next live write (see above).
    key: { sort: `x.${copy}`, id: 'x.entry_id', dir, nulls, nullable: true, indexed: true },
    keys: { from: `FROM ${locales} x WHERE x.locale = ?`, params: [scope.locale] },
    entry: (id) => ({
      column: `ck.${copy}`,
      from: `FROM ${locales} ck WHERE ck.locale = ? AND ck.entry_id = ?`,
      params: [scope.locale, id],
    }),
  }
}

/**
 * The page of `source` at `offset` (`limit` entries), selected through the covering index
 * before any row is read: the subquery `k` reads only the ids and sort keys of the entries up
 * to the page, from the index of the sort (with the columns its filters name, or the index of
 * the locale's sort copies), skips `offset` of them and keeps the page's; then the page's main
 * rows are read by id. A skipped entry costs about one row, its index entry, where selecting
 * whole rows also reads its main row.
 *
 * The page carries its sort key as `_sort` and `_sort_id`, and `outer` orders the rows of a page
 * `s` by them: SQLite then keeps the page's order through a join instead of sorting it.
 */
function coveringSelect(
  source: PageSource,
  limit: number,
  offset: number,
): { select: Select; outer: string } {
  const { key } = source
  const keys = source.keys ?? { from: source.from, params: source.params }
  return pageByKeys(
    key,
    `SELECT ${key.id} AS _sort_id, ${key.sort} AS _sort ${keys.from} ` +
      `ORDER BY ${keyOrder(key)} LIMIT ? OFFSET ?`,
    [...keys.params, limit, offset],
  )
}

/**
 * The page whose ids and sort keys the query `k` (`_sort_id`, `_sort`, in the order of `key`)
 * selects: its main rows read by id, in that order (`coveringSelect`). With `everyKey`, a key
 * without a main row stays in the page, as a row of nulls but for its key.
 */
function pageByKeys(
  key: PageKey,
  k: string,
  params: DbValue[],
  everyKey = false,
): { select: Select; outer: string } {
  return {
    select: {
      everyKey,
      columns: 'm.*, k._sort AS _sort, k._sort_id AS _sort_id',
      from:
        `FROM (${k}) k ${everyKey ? 'LEFT' : 'CROSS'} JOIN m ON m.id = k._sort_id ` +
        `ORDER BY ${keyOrder(key, 'k._sort', 'k._sort_id')}`,
      params,
    },
    outer: keyOrder(key, 's._sort', 's._sort_id'),
  }
}

/** An SQL condition and its bound parameters. */
interface Condition {
  sql: string
  params: DbValue[]
}

/**
 * The entries after `cursor` in the order of the key of `source`, as one to three conditions,
 * each a range of that order that an index of the sort reads in order: first the entries after
 * the cursor among those whose key is NULL as the cursor's is or is not; then, when the order
 * puts the others after those, all of them: the NULL keys after a key that is not NULL (NULLs
 * last), or the keys that are not NULL after a NULL key (NULLs first, `sortOf`). The cursor's
 * key is compared with the row-value form, `(key, id) < (?, ?)` (`>` ascending), which SQLite
 * reads as a range of the index.
 *
 * A cursor without its key (`encodeCursor`) reads it from entry `id` (`PageSource.entry`), in
 * a subquery SQLite runs once (one row): the conditions then hold for either a NULL key or
 * another, and test which one it is.
 */
function afterCursor(source: PageSource, cursor: Cursor): Condition[] {
  const { key } = source
  const op = key.dir === 'DESC' ? '<' : '>'
  const nullsLast = key.nulls !== ''
  if (cursor.key === null) {
    const nulls = { sql: `${key.sort} IS NULL AND ${key.id} ${op} ?`, params: [cursor.id] }
    return nullsLast ? [nulls] : [nulls, { sql: `${key.sort} IS NOT NULL`, params: [] }]
  }
  if (cursor.key !== undefined) {
    const seek = { sql: `(${key.sort}, ${key.id}) ${op} (?, ?)`, params: [cursor.key, cursor.id] }
    return key.nullable && nullsLast ? [seek, { sql: `${key.sort} IS NULL`, params: [] }] : [seek]
  }
  const entry = source.entry(cursor.id)
  const k = { sql: `(SELECT ${entry.column} ${entry.from})`, params: entry.params }
  // Not NULL: the row-value comparison holds for no row when the key read is NULL.
  const seek = {
    sql: `(${key.sort}, ${key.id}) ${op} (${k.sql}, ?)`,
    params: [...k.params, cursor.id],
  }
  if (!key.nullable) return [seek]
  const afterId = { sql: `${key.sort} IS NULL AND ${key.id} ${op} ?`, params: [cursor.id] }
  if (nullsLast) {
    // A NULL key: the NULLs after the id. Another: every NULL, those up to the id too.
    const upTo = key.dir === 'DESC' ? '>=' : '<='
    return [
      seek,
      afterId,
      {
        sql: `${key.sort} IS NULL AND ${key.id} ${upTo} ? AND ${k.sql} IS NOT NULL`,
        params: [cursor.id, ...k.params],
      },
    ]
  }
  // NULLs first. A NULL key: the NULLs after the id, then every key that is not NULL.
  return [
    seek,
    { sql: `${afterId.sql} AND ${k.sql} IS NULL`, params: [...afterId.params, ...k.params] },
    { sql: `${key.sort} IS NOT NULL AND ${k.sql} IS NULL`, params: k.params },
  ]
}

/** How many matches of the default language a cut search looks at past the page's own. */
const SEARCH_WINDOW = 100

/** A search page in date order: the query of its ids, and the end of a search that may be cut. */
interface SearchPage {
  /** Selects `_sort_id` and `_sort` of the page's entries, in the order of the list. */
  keys: string
  params: DbValue[]
  /** Selects the key of the last match looked at, if the search stopped there (`ListQuery.search`). */
  end: Condition | null
}

/**
 * The page (`limit` entries from `offset`) of a search of live rows by `created_at`, read from the
 * search index in its own order: a rowid holds the language and the date of its row (`fts.ts`), so
 * each range of rowids gives its first matches and stops. Each range reads up to `offset + limit`
 * of them, and the merged ones are put in the order of the list. The rows that are in no order (the
 * leftovers, normally none) are all read.
 *
 * While the index holds a row of an older version, its order says nothing: every match is read and
 * sorted. Both reads are in the statement, and the first thing it does is to look for such a row
 * (`gate.old`, one lookup); a `LIMIT` of 0 ends the other read before it starts. Without localized
 * fields an entry is found by its row in any language, so a row in one that is no longer configured
 * counts as an old one: no range is read for it.
 *
 * The index may hold rows of entries that are gone (deleted with SQL, or by an older version after a
 * rollback; a reindex removes them). To leave them out here would cost another row a match, so they
 * are keys of the page like any other: `hasNext` and `next` come from the keys, not from the
 * entries found for them, or such a row would end the list before its end.
 *
 * In a language that falls back, an entry without a row in it shows through the default language's
 * matches. With `cut`, only the newest `offset + limit + SEARCH_WINDOW` of those are looked at.
 *
 * `null` when the cursor holds no date: the page is then read as any other, or refused with `cut`,
 * since that read is not bounded. No cursor a search by date gives is without one.
 */
function searchPage(
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  locales: string[],
  match: string,
  source: PageSource,
  cursor: Cursor | null,
  limit: number,
  offset: number,
  cut: boolean,
): SearchPage | null {
  const fts = col.tables.fts as string
  const main = col.tables.main
  const { dir } = source.key
  // A range after a cursor may start with one entry before it (`ftsRanges`).
  const first = offset + limit + (cursor === null ? 0 : 1)
  const looked = first + SEARCH_WINDOW
  const from = cursor === null ? undefined : { createdAt: cursor.key, id: cursor.id, dir }
  // Without localized fields every row of an entry holds the same text, whatever its language.
  const own = rangesOf(scope.everyLocale ? locales : [scope.locale], from)
  const standIns = scope.fallback === null ? [] : rangesOf([scope.fallback], from)
  if (own === null || standIns === null) {
    if (cut) throw badRequest('Malformed cursor')
    return null
  }

  const old =
    `EXISTS (SELECT 1 FROM ${fts} WHERE rowid BETWEEN 1 AND ${OLD_ROWID_MAX})` +
    (scope.everyLocale
      ? ` OR EXISTS (SELECT 1 FROM json_each(?) g WHERE EXISTS (SELECT 1 FROM ${fts} ` +
        `WHERE rowid BETWEEN ${rangeEnd('g', 0)} AND ${rangeEnd('g', 1)}))`
      : '')
  const gate = `gate(old) AS MATERIALIZED (SELECT ${old})`
  const gateParams: DbValue[] = scope.everyLocale
    ? [JSON.stringify(ftsGaps(locales).map((g) => [g.lo, g.hi]))]
    : []
  const inOrder = '(SELECT old FROM gate) = 0'
  /** The condition that the entry of these columns is past the cursor. */
  const past = (at: string, id: string): Condition =>
    cursor === null
      ? { sql: '1', params: [] }
      : {
          sql: `(${at}, ${id}) ${dir === 'DESC' ? '<' : '>'} (?, ?)`,
          params: [cursor.key as DbValue, cursor.id],
        }

  // The rows of range `r` (`rangesOf`), in its language and in date order. Their keys come from the
  // index alone: a read of each match's main row would cost another row a match.
  const time = ftsTimeSql(`${fts}.rowid`, rangeEnd('r', 3), '(r.value ->> 4)')
  const inRange =
    `SELECT ${fts}.entry_id AS id, ${time} AS ms, ${fts}.rowid AS r FROM ${fts} ` +
    `WHERE ${fts} MATCH ? AND ${fts}.rowid BETWEEN ${rangeEnd('r', 0)} AND ${rangeEnd('r', 1)} ` +
    `AND ${fts}.locale = (r.value ->> 2) ORDER BY ${fts}.rowid ${dir}`
  /** The keys of the entries the query `one` selects for each bound range: it runs once a range. */
  const eachRange = (one: string) =>
    `SELECT k.value ->> 0 AS _sort_id, ${ftsCreatedAtSql('(k.value ->> 1)')} AS _sort ` +
    `FROM json_each(?) r CROSS JOIN json_each((SELECT json_group_array(json_array(id, ms)) ` +
    `FROM (${one}))) k WHERE ${inOrder}`
  const limitOf = (n: number) => `LIMIT iif(${inOrder}, ${n}, 0)`

  // A live search row is written and deleted with the locale row it is made of, so an entry these
  // ranges find has that row: checking it again (`visible`) would cost a row a match.
  const arms: Condition[] = [
    { sql: eachRange(`${inRange} ${limitOf(first)}`), params: [JSON.stringify(own), match] },
  ]
  let end: Condition | null = null
  if (standIns.length > 0) {
    // The entries that show in the default language.
    const requested = localeRowExists(col, false, 'w.id', [scope.locale])
    arms.push({
      sql: eachRange(
        `SELECT * FROM (${inRange} ${limitOf(cut ? looked : -1)}) w ` +
          `WHERE NOT ${requested.sql} ORDER BY w.r ${dir} LIMIT ${first}`,
      ),
      params: [JSON.stringify(standIns), match, ...requested.params],
    })
    if (cut) {
      end = {
        sql:
          `WITH ${gate} ${eachRange(`${inRange} ${limitOf(1)} OFFSET ${looked - 1}`)} ` +
          `ORDER BY ${keyOrder(source.key, '_sort', '_sort_id')} LIMIT 1`,
        params: [...gateParams, JSON.stringify(standIns), match],
      }
    }
  }

  // The other matches are read with their main row.
  const row = 'SELECT h.id AS _sort_id, h.created_at AS _sort'
  const shown: Filter = { sql: [], params: [] }
  visible(shown, col, src, scope, 'h.id')
  const after = past('h.created_at', 'h.id')
  const keep = `${conditions(shown)} AND ${after.sql}`
  const any = scope.everyLocale ? { sql: '1', params: [] } : localeMatch(col, src, fts, scope)
  const rest = [match, ...any.params, ...shown.params, ...after.params]
  arms.push(
    {
      sql:
        `${row} FROM ${fts} CROSS JOIN ${main} h ON h.id = ${fts}.entry_id ` +
        `WHERE ${fts} MATCH ? AND ${fts}.rowid BETWEEN ${LEFTOVER_ROWIDS.lo} ` +
        `AND ${LEFTOVER_ROWIDS.hi} AND ${inOrder} AND ${any.sql} AND ${keep}`,
      params: rest,
    },
    {
      sql:
        `SELECT * FROM (${row} FROM ${main} h WHERE h.id IN (SELECT ${fts}.entry_id FROM ${fts} ` +
        `WHERE ${fts} MATCH ? AND ${fts}.v = 'live' AND ${any.sql}) AND ${keep} ` +
        `ORDER BY ${keyOrder(source.key, 'h.created_at', 'h.id')} LIMIT iif(${inOrder}, 0, ${first}))`,
      params: rest,
    },
  )
  const found = past('_sort', '_sort_id')
  return {
    // Without localized fields an entry is found once for each language, by the same text.
    keys:
      `WITH ${gate}, found AS (${arms.map((arm) => arm.sql).join(' UNION ALL ')}) ` +
      `SELECT ${scope.everyLocale ? 'DISTINCT ' : ''}_sort_id, _sort FROM found ` +
      `WHERE ${found.sql} ` +
      `ORDER BY ${keyOrder(source.key, '_sort', '_sort_id')} LIMIT ? OFFSET ?`,
    params: [...gateParams, ...arms.flatMap((arm) => arm.params), ...found.params, limit, offset],
    end,
  }
}

/** A range of a search page, as bound: `[lo, hi, locale, start, idBits]` (`ftsRanges`). */
type BoundRange = [lo: string, hi: string, locale: string, start: string, idBits: number]

/** The ranges of `locales`; `null` when `from` has no date. */
function rangesOf(locales: string[], from: Parameters<typeof ftsRanges>[1]): BoundRange[] | null {
  const all: BoundRange[] = []
  for (const locale of locales) {
    const ranges = ftsRanges(locale, from)
    if (ranges === null) return null
    all.push(...ranges.map((r): BoundRange => [r.lo, r.hi, locale, r.start, r.idBits]))
  }
  return all
}

/** Rowid `i` of the range that `json_each` row `alias` holds: bound as text, since JSON numbers may be cut. */
const rangeEnd = (alias: string, i: 0 | 1 | 3) => `CAST(${alias}.value ->> ${i} AS INTEGER)`

/** `conditions` as one condition, any of them. */
const anyOf = (conditions: Condition[]): Condition => ({
  sql:
    conditions.length === 1
      ? (conditions[0] as Condition).sql
      : conditions.map((c) => `(${c.sql})`).join(' OR '),
  params: conditions.flatMap((c) => c.params),
})

/**
 * The page of `source` after `cursor` (`limit` entries), selected through the covering index
 * as `coveringSelect` does, but from the cursor's entry on: the index is entered at the cursor's
 * key, so the entries before it are not read. With several ranges (`afterCursor`) and a key
 * an index reads in order, each range reads up to `limit` entries in that order, and SQLite
 * merges them and keeps the first `limit`. Without such an index, the ranges are one condition:
 * the source is read and sorted once, as for the first page.
 */
function cursorSelect(
  source: PageSource,
  cursor: Cursor,
  limit: number,
): { select: Select; outer: string } {
  const { key } = source
  const keys = source.keys ?? { from: source.from, params: source.params }
  const after = afterCursor(source, cursor)
  const ranges = key.indexed ? after : [anyOf(after)]
  const range = (r: Condition) =>
    `SELECT ${key.id} AS _sort_id, ${key.sort} AS _sort ${keys.from} AND (${r.sql})`
  // `OFFSET ?` (0) as every page statement has it, so the statement reads as a page's.
  if (ranges.length === 1) {
    const [r] = ranges as [Condition]
    return pageByKeys(key, `${range(r)} ORDER BY ${keyOrder(key)} LIMIT ? OFFSET ?`, [
      ...keys.params,
      ...r.params,
      limit,
      0,
    ])
  }
  return pageByKeys(
    key,
    `${ranges.map(range).join(' UNION ALL ')} ` +
      `ORDER BY ${keyOrder(key, '_sort', '_sort_id')} LIMIT ? OFFSET ?`,
    [...ranges.flatMap((r) => [...keys.params, ...r.params]), limit, 0],
  )
}

/**
 * The cursor of `query.after`, or `null` without one. Throws `bad_request` for a cursor with ids
 * or an offset other than 0, a malformed one (`decodeCursor`) and one of another sort than the
 * query's.
 */
function cursorOf(query: ListQuery): Cursor | null {
  if (query.after === undefined) return null
  // An offset of 0 is no offset.
  if ((query.offset !== undefined && query.offset !== 0) || query.ids !== undefined) {
    throw badRequest('after cannot be combined with offset or ids')
  }
  const cursor = decodeCursor(query.after)
  const sort = query.sort ?? DEFAULT_SORT
  if (cursor.sort !== sort) {
    throw badRequest(`This cursor belongs to sort "${cursor.sort}", not "${sort}"`)
  }
  return cursor
}

/**
 * The cursor (`sort`) of the entry `view`, from its main row among `rows`: the page's sort key
 * as the page read it (`_sort`, which the locale driver reads from the sort copy), else the
 * column `key`. `null` when the row is not there.
 */
function cursorAt(sort: string, key: string, view: EntryView, rows: Row[]): string | null {
  const row = rows.find((r) => String(r.id) === view.id)
  if (row === undefined) return null
  const value = Object.hasOwn(row, '_sort') ? row._sort : row[key]
  const k = typeof value === 'string' || typeof value === 'number' ? value : null
  return encodeCursor({ sort, key: k, id: view.id })
}

/**
 * The read of `listEntries`: one batch of the page (with `peek` or `after`, one entry more), its
 * total and the locale and relation rows of its entries (and their media with `opts.media`).
 * With `opts.summary`, the entries are summaries (`summaryRead`). A query without tokens reads
 * nothing. A page of live rows with an offset is selected through the covering index
 * (`coveringSelect`), and one after a cursor from the cursor on (`cursorSelect`).
 */
export function listRead(
  ctx: ReadContext,
  collection: string,
  query: ListQuery,
  opts: ViewReadOptions = {},
): ReadStatements<ListPage> {
  const col = ctx.collection(collection)
  const summary = opts.summary
  const names = summary === undefined ? undefined : summaryFields(col, summary)
  // A summary keeps the columns of its fields and of those the page filters and sorts on.
  const kept =
    names === undefined
      ? undefined
      : new Set([...names, ...Object.keys(query.where ?? {}), (query.sort ?? '').replace(/^-/, '')])
  const pick = query.ids === undefined ? undefined : idsPick(query.ids)
  const src = sources(col, checkVersion(query.version), kept, summary === undefined, pick)
  const scope = scopeFor(ctx, col, query.locale)
  const cursor = cursorOf(query)
  const hasFilter = Object.keys(query.where ?? {}).length > 0
  const counted = query.count !== false
  // A page after a cursor reads one entry past it for `hasNext`: the total is the whole list's.
  const peeked = cursor !== null || (!counted && query.peek === true)
  const driver = localeDriver(col, src, scope, query)
  const filter: Filter = { sql: [], params: [] }
  // The locale driver reads only the entries that have the locale.
  if (driver === null) visible(filter, col, src, scope)
  whereFilter(filter, col, query.where, query.ids !== undefined)
  const match = query.q === undefined ? null : ftsQuery(query.q)
  // A query without tokens matches nothing (it is not "no query").
  if (query.q !== undefined && match === null) {
    const empty: ListPage = {
      items: [],
      total: counted ? 0 : null,
      hasNext: counted || peeked ? false : null,
      next: null,
      ...(opts.media ? { media: { rows: [] } } : {}),
    }
    return { statements: [], decode: () => empty }
  }
  if (match !== null) searchFilter(filter, col, src, scope, match)
  const live = !src.drafted
  const sort = query.sort ?? DEFAULT_SORT
  const { key, dir, nulls, nullable } = sortOf(col, sort, live)
  const ids = query.ids === undefined ? null : uniqueIds(query.ids)
  // The draft overlay is built over the entries of `ids` alone.
  if (ids !== null && live) onlyIds(filter, ids)
  const byIds = ids === null ? null : orderOfIds(ids)
  const { limit, offset } = pageOf({
    limit: query.limit ?? (byIds !== null ? MAX_LIMIT : undefined),
    offset: query.offset,
  })
  const source: PageSource = driver ?? {
    from: `FROM m WHERE ${conditions(filter)}`,
    params: filter.params,
    // The main table indexes its dates (with the id); a search selects through its matches.
    key: {
      sort: `m.${ident(key)}`,
      id: 'm.id',
      dir,
      nulls,
      nullable,
      indexed: SORTABLE_COLUMNS.includes(key) && match === null,
    },
    entry: (id) => ({
      column: `ck.${ident(key)}`,
      from: 'FROM m ck WHERE ck.id = ?',
      params: [id],
    }),
  }
  const count = counted
    ? [
        ctx.db
          .prepare(`${src.cte} SELECT COUNT(*) AS n ${source.from}`)
          .bind(...src.params, ...source.params),
      ]
    : []
  // A cursor without its key needs its entry, whose key the page reads (`afterCursor`).
  const entry = cursor !== null && cursor.key === undefined ? source.entry(cursor.id) : null
  const found =
    entry === null
      ? []
      : [
          ctx.db
            .prepare(`${src.cte} SELECT 1 AS found ${entry.from}`)
            .bind(...src.params, ...entry.params),
        ]
  // A search by creation date reads its page in the order of the search index, and always the entry
  // past it: the total counts entries, and a page is made of keys.
  const byDate = match !== null && live && ids === null && key === 'created_at' && !hasFilter
  const pageSize = peeked || byDate ? limit + 1 : limit
  const search = !byDate
    ? null
    : searchPage(
        col,
        src,
        scope,
        ctx.locales.available,
        match,
        source,
        cursor,
        pageSize,
        offset,
        query.search !== undefined,
      )
  let select: Select
  // The page's order over a summary's rows (`summaryListStatement`).
  let outer: { sql: string; params: DbValue[] }
  if (byIds !== null) {
    select = {
      from: `${source.from} ORDER BY ${byIds.order} LIMIT ? OFFSET ?`,
      params: [...source.params, byIds.list, pageSize, offset],
    }
    outer = { sql: idsOrder('s'), params: [byIds.list] }
  } else if (search !== null) {
    const page = pageByKeys(source.key, search.keys, search.params, true)
    select = page.select
    outer = { sql: page.outer, params: [] }
  } else if (cursor !== null && live) {
    const after = cursorSelect(source, cursor, pageSize)
    select = after.select
    outer = { sql: after.outer, params: [] }
  } else if (offset > 0 && live) {
    const covering = coveringSelect(source, pageSize, offset)
    select = covering.select
    outer = { sql: covering.outer, params: [] }
  } else {
    // The draft version, after a cursor: its ranges in one condition (it has no covering skip).
    const ranges = cursor === null ? null : anyOf(afterCursor(source, cursor))
    const after =
      ranges === null
        ? { sql: '', params: [] }
        : { sql: ` AND (${ranges.sql})`, params: ranges.params }
    select = {
      from: `${source.from}${after.sql} ORDER BY ${keyOrder(source.key)} LIMIT ? OFFSET ?`,
      params: [...source.params, ...after.params, pageSize, offset],
      // The locale driver's page carries its sort key, so a join keeps its order.
      ...(driver === null
        ? {}
        : { columns: `m.*, ${driver.key.sort} AS _sort, ${driver.key.id} AS _sort_id` }),
    }
    outer = {
      sql:
        driver === null
          ? keyOrder(source.key, `s.${ident(key)}`, 's.id')
          : keyOrder(driver.key, 's._sort', 's._sort_id'),
      params: [],
    }
  }
  const end =
    search === null || search.end === null
      ? []
      : [ctx.db.prepare(search.end.sql).bind(...search.end.params)]
  const extras = [...count, ...found, ...end]
  const read =
    summary === undefined || names === undefined
      ? viewsRead(ctx, col, src, scope, select, extras, opts)
      : summaryRead(
          ctx,
          col,
          src,
          scope,
          names,
          summary,
          select,
          outer,
          extras,
          opts.media === true,
        )
  return {
    statements: read.statements,
    decode(results) {
      const { views, rows, extra, media } = read.decode(results)
      if (entry !== null && (extra[count.length]?.results.length ?? 0) === 0) {
        throw badRequest(
          'The entry this cursor points at is no longer in the list: read it again from the first page',
        )
      }
      const total = counted ? Number(extra[0]?.results[0]?.n ?? 0) : null
      const used = media === undefined ? {} : { media }
      if (search !== null) {
        const cutAt = end.length === 0 ? undefined : extra.at(-1)?.results[0]
        const page = keyedPage(query, views, rows, cutAt, limit)
        return {
          ...page,
          total,
          ...(counted || peeked ? {} : { hasNext: null, next: null }),
          ...used,
        }
      }
      const items = views.slice(0, limit)
      const hasNext = peeked
        ? views.length > limit
        : total !== null
          ? offset + items.length < total
          : null
      const last = items.at(-1)
      const next =
        hasNext === true && byIds === null && last !== undefined
          ? cursorAt(sort, key, last, rows)
          : null
      return { items, total, hasNext, next, ...used }
    },
  }
}

/**
 * The page of a search in date order, from its keys `rows` (one past the page, if there is one) and
 * the `views` found for them. Where the page goes on is a matter of the keys alone (`searchPage`).
 * With `end`, the key of the entry the search stopped looking at (`SearchPage.end`), it ends there
 * unless it is full before: see `ListQuery.search`.
 */
function keyedPage(
  query: ListQuery,
  views: EntryView[],
  rows: Row[],
  end: Row | undefined,
  limit: number,
): Pick<ListPage, 'items' | 'hasNext' | 'next'> {
  const sort = query.sort ?? DEFAULT_SORT
  const keyOf = (row: Row) => ({ key: String(row._sort), id: String(row._sort_id) })
  type Key = ReturnType<typeof keyOf>
  const itemsOf = (keys: Key[]) => {
    const ids = new Set(keys.map((k) => k.id))
    return views.filter((view) => ids.has(view.id))
  }
  const keys = rows.slice(0, limit).map(keyOf)
  const last = keys.at(-1)
  if (end === undefined) {
    const hasNext = rows.length > limit
    const next = hasNext && last !== undefined ? encodeCursor({ sort, ...last }) : null
    return { items: itemsOf(keys), hasNext, next }
  }
  const stop = keyOf(end)
  const before = (k: Key) =>
    k.key === stop.key
      ? k.id === stop.id || k.id > stop.id === sort.startsWith('-')
      : k.key > stop.key === sort.startsWith('-')
  const full = keys.length === limit && last !== undefined && before(last)
  return {
    items: itemsOf(query.search === 'page' ? keys : keys.filter(before)),
    hasNext: true,
    next: encodeCursor({ sort, ...(full ? last : stop) }),
  }
}

/**
 * A page of views. With `ids`, only those entries, in their order (up to 100 per page by
 * default); with `count: false`, `total` is `null`, and so is `hasNext` unless `peek` is set.
 */
export async function listEntries(
  ctx: ReadContext,
  collection: string,
  query: ListQuery,
  opts: ViewReadOptions = {},
): Promise<ListPage> {
  return runRead(ctx.db, listRead(ctx, collection, query, opts))
}
