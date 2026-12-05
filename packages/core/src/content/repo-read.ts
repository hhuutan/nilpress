import type { FieldDef } from '../fields/types'
import { MEDIA_RECORD_COLUMNS } from '../media/store'
import { ident } from '../util/ident'
import { ftsQuery } from './fts'
import type { ResolvedCollection } from './resolve'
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
const DEFAULT_SORT = '-created_at'
const SORTABLE_COLUMNS = ['created_at', 'updated_at', 'published_at']
/** Shared field kinds stored as plain scalar columns: usable in `where` and `sort`. */
const SCALAR_KINDS = new Set([
  'text',
  'number',
  'boolean',
  'select',
  'slug',
  'date',
  'datetime',
  'relation',
])

/**
 * The rows one version shows, as two CTEs: `m` (main rows, with the live `published_at` and a
 * `_draft` flag) and `lc` (locale rows). The draft version overlays draft rows on live rows.
 */
interface Sources {
  cte: string
  drafted: boolean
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

/**
 * The CTEs of `version`, with the columns of every field, or only of the fields `kept` names
 * (and the columns every row has); without `html`, a rich-text field's document only.
 */
function sources(
  col: ResolvedCollection,
  version: Version,
  kept?: ReadonlySet<string>,
  html = true,
): Sources {
  const t = col.tables
  const pick = (names: string[]) => (kept === undefined ? names : names.filter((n) => kept.has(n)))
  const main = ['id', 'created_at', 'updated_at', 'created_by', 'updated_by']
  main.push(...columnsOf(col, pick(col.sharedFields), html))
  const loc = [
    'entry_id',
    'locale',
    'updated_at',
    ...columnsOf(col, pick(col.localizedFields), html),
  ]
  const cols = (names: string[], alias: string) =>
    names.map((c) => `${alias}.${ident(c)}`).join(', ')

  if (version === 'live' || t.draftMain === null || t.draftLocales === null) {
    return {
      drafted: false,
      cte:
        `WITH m AS (SELECT ${cols(main, 'l')}, l.published_at, 0 AS _draft FROM ${t.main} l), ` +
        `lc AS (SELECT ${cols(loc, 'l')}, 0 AS _draft FROM ${t.locales} l)`,
    }
  }
  const dm = t.draftMain
  const dl = t.draftLocales
  return {
    drafted: true,
    cte:
      `WITH m AS (SELECT ${cols(main, 'd')}, l.published_at, 1 AS _draft FROM ${dm} d ` +
      `LEFT JOIN ${t.main} l ON l.id = d.id ` +
      `UNION ALL SELECT ${cols(main, 'l')}, l.published_at, 0 FROM ${t.main} l ` +
      `WHERE NOT EXISTS (SELECT 1 FROM ${dm} d WHERE d.id = l.id)), ` +
      `lc AS (SELECT ${cols(loc, 'd')}, 1 AS _draft FROM ${dl} d ` +
      `UNION ALL SELECT ${cols(loc, 'l')}, 0 FROM ${t.locales} l WHERE NOT EXISTS ` +
      `(SELECT 1 FROM ${dl} d WHERE d.entry_id = l.entry_id AND d.locale = l.locale))`,
  }
}

function checkVersion(version: unknown): Version {
  if (version !== 'live' && version !== 'draft') throw badRequest(`Unknown version "${version}"`)
  return version
}

function scopeFor(ctx: ReadContext, col: ResolvedCollection, locale: string): Scope {
  if (!ctx.locales.available.includes(locale)) throw badRequest(`Unknown locale "${locale}"`)
  const def = ctx.locales.default
  const everyLocale = col.localizedFields.length === 0
  const fallback = col.fallback === 'default' && locale !== def && !everyLocale ? def : null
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

/** The entry has a row in a locale the view may come from (applied before pagination). */
function visible(filter: Filter, col: ResolvedCollection, src: Sources, scope: Scope): void {
  if (scope.everyLocale) return
  const locales = scope.fallback === null ? [scope.locale] : [scope.locale, scope.fallback]
  const exists = localeRowExists(col, src.drafted, 'm.id', locales)
  filter.sql.push(exists.sql)
  filter.params.push(...exists.params)
}

/**
 * The row of `alias` (with `entry_id` and `locale` columns) is the one the view uses: the
 * requested locale, or the fallback locale for an entry without the requested one.
 */
function localeMatch(
  col: ResolvedCollection,
  src: Sources,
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

export function whereFilter(
  filter: Filter,
  col: ResolvedCollection,
  where: ListQuery['where'],
): void {
  for (const [name, value] of Object.entries(where ?? {})) {
    if (scalarField(col, name) === null) throw badRequest(`Cannot filter on "${name}"`)
    if (value === null) {
      filter.sql.push(`m.${ident(name)} IS NULL`)
    } else if (typeof value === 'boolean') {
      filter.sql.push(`m.${ident(name)} = ?`)
      filter.params.push(value ? 1 : 0)
    } else if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) {
      filter.sql.push(`m.${ident(name)} = ?`)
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

/** The ORDER BY of `sort` over the rows of `alias` (`m` by default). */
export function orderBy(col: ResolvedCollection, sort: string = DEFAULT_SORT, alias = 'm'): string {
  const desc = sort.startsWith('-')
  const key = desc ? sort.slice(1) : sort
  if (!SORTABLE_COLUMNS.includes(key) && scalarField(col, key) === null) {
    throw badRequest(`Cannot sort by "${sort}"`)
  }
  const dir = desc ? 'DESC' : 'ASC'
  return `${alias}.${ident(key)} ${dir} NULLS LAST, ${alias}.id ${dir}`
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
        .bind(...page.params, ...locales),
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
        .bind(...page.params, ...fields.slice(i, i + MAX_COMPOUND_TERMS)),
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
  select: { from: string; params: DbValue[] },
  extra: D1PreparedStatement[] = [],
  opts: ViewReadOptions = {},
): ReadStatements<{ views: EntryView[]; extra: D1Result<Row>[]; media?: MediaUsage }> {
  const page = { sql: `SELECT * ${select.from}`, params: select.params }
  const media = opts.media === true
  const main = media
    ? ctx.db
        .prepare(`${src.cte} SELECT s.*, ${usageColumn('s.id')} FROM (${page.sql}) s`)
        .bind(col.name, ...page.params)
    : ctx.db.prepare(`${src.cte} ${page.sql}`).bind(...page.params)
  return {
    statements: [main, ...extra, ...hydrateStatements(ctx, col, src, scope, page)],
    decode(results) {
      const [mains, ...rest] = results
      const extraResults = rest.splice(0, extra.length)
      const rows = mains?.results ?? []
      return {
        views: toViews(col, scope, rows, hydrationOf(scope, rest)),
        extra: extraResults,
        ...(media ? { media: { rows: usageRows(rows) } } : {}),
      }
    },
  }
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
  const slug = col.slugField
  if (slug === null) throw badRequest(`"${col.name}" has no slug field`)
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

/** The main-row query of the entry `ref` names, as `getEntryView` picks it. */
function entrySelect(
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  ref: ViewRef,
): { from: string; params: DbValue[] } {
  const filter: Filter = { sql: [], params: [] }
  visible(filter, col, src, scope)
  refFilter(col, src, scope, ref, filter)
  return {
    from: `FROM m WHERE ${conditions(filter)} ORDER BY m._draft DESC, m.id LIMIT 1`,
    params: filter.params,
  }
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
  const src = sources(col, checkVersion(version))
  const scope = scopeFor(ctx, col, locale)
  const read = viewsRead(ctx, col, src, scope, entrySelect(col, src, scope, ref), [], opts)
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
    const src = sources(col, checkVersion(entry.version), kept)
    const scope = scopeFor(ctx, col, entry.locale)
    const select = entrySelect(col, src, scope, entry.ref)
    head = `${src.cte}, p AS (SELECT * ${select.from}) `
    params = select.params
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
 * bound to `json`.
 */
export function idsFilter(filter: Filter, ids: string[]): { order: string; json: string } {
  const json = JSON.stringify(ids)
  filter.sql.push('m.id IN (SELECT value FROM json_each(?))')
  filter.params.push(json)
  return { order: idsOrder('m'), json }
}

/** The ORDER BY that lists the rows of `alias` in the order of the ids bound as JSON. */
const idsOrder = (alias: string) => `(SELECT j.key FROM json_each(?) j WHERE j.value = ${alias}.id)`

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
  const src = sources(col, checkVersion(version))
  const scope = scopeFor(ctx, col, locale)
  const unique = uniqueIds(ids)
  if (unique.length === 0) {
    return {
      statements: [],
      decode: () => ({ views: [], ...(opts.media ? { media: { rows: [] } } : {}) }),
    }
  }
  const filter: Filter = { sql: [], params: [] }
  visible(filter, col, src, scope)
  idsFilter(filter, unique)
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
 * the page filters and sorts on).
 */
function summaryListStatement(
  ctx: ReadContext,
  col: ResolvedCollection,
  src: Sources,
  scope: Scope,
  names: string[],
  summary: Summary,
  page: { sql: string; params: DbValue[] },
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
        .bind(...usageParams, ...page.params, ...order.params)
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
  page: { sql: string; params: DbValue[] },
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
        `FROM (${page.sql}) s CROSS JOIN lc ON lc.entry_id = s.id AND ${match.sql} ` +
        `ORDER BY ${order.sql}`,
    )
    .bind(...usage.params, ...page.params, ...match.params, ...order.params)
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
      .bind(...ids.withParams, ...usageParams, ...ids.fromParams)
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
    .bind(...ids.withParams, ...usageParams, ...ids.fromParams, ...match.params)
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
 * `hasNext` tells whether entries follow the page: from the total, or with `peek` from the
 * entry read past the page (`null` with neither).
 */
export interface ListPage {
  items: EntryView[]
  total: number | null
  hasNext: boolean | null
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
  select: { from: string; params: DbValue[] },
  order: { sql: string; params: DbValue[] },
  extra: D1PreparedStatement[],
  media: boolean,
): ReadStatements<{ views: EntryView[]; extra: D1Result<Row>[]; media?: MediaUsage }> {
  const page = { sql: `SELECT * ${select.from}`, params: select.params }
  const main = summaryListStatement(ctx, col, src, scope, names, summary, page, order, media)
  return {
    statements: [main.statement, ...extra],
    decode(results) {
      const [mains, ...extraResults] = results
      const rows = mains?.results ?? []
      const locales = scope.everyLocale ? [] : rows
      return {
        views: toViews(col, scope, rows, { locales, relations: [] }, names),
        extra: extraResults,
        ...(media ? { media: { rows: usageRows(rows, main.mediaColumns) } } : {}),
      }
    },
  }
}

/**
 * The read of `listEntries`: one batch of the page (with `peek`, one entry more), its total
 * and the locale and relation rows of its entries (and their media with `opts.media`). With
 * `opts.summary`, the entries are summaries (`summaryRead`). A query without tokens reads
 * nothing.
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
  const src = sources(col, checkVersion(query.version), kept, summary === undefined)
  const scope = scopeFor(ctx, col, query.locale)
  const counted = query.count !== false
  const peeked = !counted && query.peek === true
  const filter: Filter = { sql: [], params: [] }
  visible(filter, col, src, scope)
  whereFilter(filter, col, query.where)
  const match = query.q === undefined ? null : ftsQuery(query.q)
  // A query without tokens matches nothing (it is not "no query").
  if (query.q !== undefined && match === null) {
    const empty: ListPage = {
      items: [],
      total: counted ? 0 : null,
      hasNext: counted || peeked ? false : null,
      ...(opts.media ? { media: { rows: [] } } : {}),
    }
    return { statements: [], decode: () => empty }
  }
  if (match !== null) searchFilter(filter, col, src, scope, match)
  let order = orderBy(col, query.sort)
  // The page's order over a summary's rows (`summaryListStatement`).
  let outer = { sql: orderBy(col, query.sort, 's'), params: [] as DbValue[] }
  const orderParams: DbValue[] = []
  if (query.ids !== undefined) {
    const byIds = idsFilter(filter, uniqueIds(query.ids))
    order = byIds.order
    orderParams.push(byIds.json)
    outer = { sql: idsOrder('s'), params: [byIds.json] }
  }
  const { limit, offset } = pageOf({
    limit: query.limit ?? (query.ids !== undefined ? MAX_LIMIT : undefined),
    offset: query.offset,
  })

  const where = conditions(filter)
  const count = counted
    ? [
        ctx.db
          .prepare(`${src.cte} SELECT COUNT(*) AS n FROM m WHERE ${where}`)
          .bind(...filter.params),
      ]
    : []
  const select = {
    from: `FROM m WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
    params: [...filter.params, ...orderParams, peeked ? limit + 1 : limit, offset],
  }
  const read =
    summary === undefined || names === undefined
      ? viewsRead(ctx, col, src, scope, select, count, opts)
      : summaryRead(ctx, col, src, scope, names, summary, select, outer, count, opts.media === true)
  return {
    statements: read.statements,
    decode(results) {
      const { views, extra, media } = read.decode(results)
      const items = views.slice(0, limit)
      const total = counted ? Number(extra[0]?.results[0]?.n ?? 0) : null
      const hasNext =
        total !== null ? offset + items.length < total : peeked ? views.length > limit : null
      return { items, total, hasNext, ...(media === undefined ? {} : { media }) }
    },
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
