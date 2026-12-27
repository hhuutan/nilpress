import type { FieldDef } from '../fields/types'
import { ident } from '../util/ident'
import { ftsQuery } from './fts'
import {
  conditions,
  type Filter,
  idsFilter,
  localeRowExists,
  MAX_LIMIT,
  orderBy,
  pageOf,
  type ReadContext,
  scalarField,
  uniqueIds,
  whereFilter,
} from './repo-read'
import type { ResolvedCollection } from './resolve'
import { type DbValue, decodeField, type Row, sharedFieldOrder } from './rows'
import { MAX_COMPOUND_TERMS } from './sql'
import {
  type CollectionCounts,
  type EntrySummary,
  type LocaleStatus,
  RepoError,
  type SummaryQuery,
} from './types'

/**
 * One part of a summary statement: the entries matching `where`, in `order`, at most `limit`.
 * `tag` names the part in a compound statement (the `_block` column).
 */
export interface SummaryPart {
  tag?: string
  where: Filter
  order: string
  orderParams?: DbValue[]
  limit: number
  offset?: number
}

const DEFAULT_SORT = '-updated_at'

const badRequest = (message: string) => new RepoError('bad_request', message)

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** The shared fields an `EntrySummary` carries: those stored as plain scalar columns. */
function summaryFields(col: ResolvedCollection): string[] {
  return col.sharedFields.filter((name) => scalarField(col, name) !== null)
}

/** The locales in the order a summary takes its title from: the default first. */
function titleOrder(ctx: ReadContext): string[] {
  const { default: def, available } = ctx.locales
  return [def, ...available.filter((l) => l !== def)]
}

/** Whether summaries of `col` overlay draft rows on live ones. */
const draftedOf = (col: ResolvedCollection) =>
  col.tables.draftMain !== null && col.tables.draftLocales !== null

/**
 * The CTE `m` over every entry of `col`, draft overlaid on live: the main rows, with the
 * columns a summary needs, `_draft` (a draft main row), `_live` (a live main row) and
 * `_shared_changed`.
 */
function overlay(col: ResolvedCollection): string {
  const t = col.tables
  const shared = summaryFields(col)
  const cols = (names: string[], alias: string) =>
    names.map((c) => `, ${alias}.${ident(c)} AS ${ident(c)}`).join('')
  const base = (alias: string) =>
    `${alias}.id AS id, ${alias}.created_at AS created_at, ${alias}.updated_at AS updated_at, ` +
    `${alias}.updated_by AS updated_by`

  if (t.draftMain === null || t.draftLocales === null) {
    return (
      `WITH m AS (SELECT ${base('l')}, NULL AS review_requested_at, ` +
      `NULL AS review_requested_by, l.published_at AS published_at${cols(shared, 'l')}, ` +
      `0 AS _draft, 1 AS _live, 0 AS _shared_changed FROM ${t.main} l)`
    )
  }
  const dm = t.draftMain
  // The SQL twin of `changedSharedFields` (rows.ts): draft and live columns differ, or a
  // relation's (target, position) pairs do (positions are 0..n-1, so pairs give the order).
  const changes = sharedFieldOrder(col).map((name) => {
    const r = col.tables.relations[name]
    if (r === undefined) return `d.${ident(name)} IS NOT l.${ident(name)}`
    const missing = (a: string, b: string) =>
      `EXISTS (SELECT 1 FROM ${a} x WHERE x.entry_id = d.id AND NOT EXISTS (SELECT 1 FROM ${b} y ` +
      'WHERE y.entry_id = d.id AND y.target_id = x.target_id AND y.position IS x.position))'
    return `${missing(r.draft, r.live)} OR ${missing(r.live, r.draft)}`
  })
  const changed = changes.length === 0 ? '0' : `(${changes.join(' OR ')})`
  // Each column has the same affinity in both terms: the live term's review columns are typed
  // NULLs, as the draft term's are TEXT columns. SQLite flattens a compound `m` only then, and a
  // page of it then reads each term through its sort index instead of sorting every entry.
  return (
    `WITH m AS (SELECT ${base('d')}, d.review_requested_at AS review_requested_at, ` +
    `d.review_requested_by AS review_requested_by, l.published_at AS published_at` +
    `${cols(shared, 'd')}, 1 AS _draft, l.id IS NOT NULL AS _live, ` +
    `CASE WHEN l.id IS NULL THEN 0 WHEN ${changed} THEN 1 ELSE 0 END AS _shared_changed ` +
    `FROM ${dm} d LEFT JOIN ${t.main} l ON l.id = d.id ` +
    `UNION ALL SELECT ${base('l')}, CAST(NULL AS TEXT), CAST(NULL AS TEXT), l.published_at${cols(shared, 'l')}, 0, 1, 0 ` +
    `FROM ${t.main} l WHERE NOT EXISTS (SELECT 1 FROM ${dm} d WHERE d.id = l.id))`
  )
}

/**
 * The locale rows of the one entry whose id is the SQL expression `entry`, draft over live, as
 * a compound SELECT of `locale`, `_draft` (a draft row), `_live` (a live row exists) and the
 * localized fields `fields`. Each of its terms reads the entry's rows by primary key.
 */
function entryLocaleRows(col: ResolvedCollection, entry: string, fields: string[]): string {
  const t = col.tables
  const cols = (alias: string) =>
    fields.map((f) => `, ${alias}.${ident(f)} AS ${ident(f)}`).join('')
  const live = (draft: string | null) =>
    `SELECT l.locale AS locale, 0 AS _draft, 1 AS _live${cols('l')} FROM ${t.locales} l ` +
    `WHERE l.entry_id = ${entry}` +
    (draft === null
      ? ''
      : ` AND NOT EXISTS (SELECT 1 FROM ${draft} d WHERE d.entry_id = l.entry_id AND d.locale = l.locale)`)
  const dl = t.draftLocales
  if (!draftedOf(col) || dl === null) return live(null)
  return (
    `SELECT d.locale AS locale, 1 AS _draft, EXISTS (SELECT 1 FROM ${t.locales} l ` +
    `WHERE l.entry_id = d.entry_id AND l.locale = d.locale) AS _live${cols('d')} FROM ${dl} d ` +
    `WHERE d.entry_id = ${entry} UNION ALL ${live(dl)}`
  )
}

/**
 * The columns a summary adds to the main row of the entry whose id is the SQL expression
 * `entry`: `_status` (JSON, locale → status) and, for a localized title or slug field, `_title`
 * and `_slug` from the first locale row in `titleOrder`. Each is a subquery over the entry's own
 * locale rows: evaluate them only for the rows a statement returns.
 */
function summaryColumns(
  ctx: ReadContext,
  col: ResolvedCollection,
  entry: string,
): { sql: string; params: DbValue[] } {
  const status =
    "(SELECT json_group_object(x.locale, CASE WHEN x._draft = 0 THEN 'published' " +
    `WHEN x._live = 0 THEN 'draft' ELSE 'changed' END) FROM (${entryLocaleRows(col, entry, [])}) x) ` +
    'AS _status'
  const parts = [status]
  const params: DbValue[] = []
  const order = titleOrder(ctx)
  const rank = `CASE x.locale ${order.map((_, i) => `WHEN ? THEN ${i}`).join(' ')} ELSE ${order.length} END`
  for (const [field, alias] of [
    [col.titleField, '_title'],
    [col.slugField, '_slug'],
  ] as const) {
    if (field === null || !col.localizedFields.includes(field)) continue
    parts.push(
      `(SELECT x.${ident(field)} FROM (${entryLocaleRows(col, entry, [field])}) x ` +
        `ORDER BY ${rank}, x.locale LIMIT 1) AS ${alias}`,
    )
    params.push(...order)
  }
  return { sql: parts.join(', '), params }
}

/**
 * One statement reading the summary rows of every part, in part order: the rows of a tagged
 * part carry `_block`. At most `MAX_COMPOUND_TERMS` parts (D1's compound limit). Each part
 * picks its page of main rows first (`q`, whose select list stays cheap) and only then adds the
 * summary columns, for the page's rows alone.
 */
export function summaryStatement(
  ctx: ReadContext,
  col: ResolvedCollection,
  parts: SummaryPart[],
): D1PreparedStatement {
  if (parts.length > MAX_COMPOUND_TERMS) {
    throw new Error(`A summary statement takes at most ${MAX_COMPOUND_TERMS} parts`)
  }
  const extra = summaryColumns(ctx, col, 'q.id')
  const selects: string[] = []
  const params: DbValue[] = []
  for (const part of parts) {
    const tagged = part.tag !== undefined
    const head = tagged ? '? AS _block, ' : ''
    // The page has an OFFSET, so SQLite never flattens it into the outer query: the summary
    // columns are computed for its rows only.
    selects.push(
      `SELECT q.*, ${extra.sql} FROM (SELECT ${head}m.* FROM m WHERE ${conditions(part.where)} ` +
        `ORDER BY ${part.order} LIMIT ? OFFSET ?) q`,
    )
    params.push(...extra.params)
    if (tagged) params.push(part.tag as string)
    params.push(...part.where.params, ...(part.orderParams ?? []), part.limit, part.offset ?? 0)
  }
  return ctx.db.prepare(`${overlay(col)} ${selects.join(' UNION ALL ')}`).bind(...params)
}

/** The summary of a row read by `summaryStatement`. */
export function toSummary(ctx: ReadContext, col: ResolvedCollection, row: Row): EntrySummary {
  const raw = JSON.parse(str(row._status) ?? '{}') as Record<string, LocaleStatus>
  const available = ctx.locales.available
  const status: Record<string, LocaleStatus> = {}
  for (const locale of [
    ...available.filter((l) => Object.hasOwn(raw, l)),
    ...Object.keys(raw)
      .filter((l) => !available.includes(l))
      .sort(),
  ]) {
    status[locale] = raw[locale] as LocaleStatus
  }
  const shared: Record<string, unknown> = {}
  for (const name of summaryFields(col)) {
    shared[name] = decodeField(name, col.fields[name] as FieldDef, row)
  }
  const pick = (field: string | null, alias: string): string | null => {
    if (field === null) return null
    return str(col.localizedFields.includes(field) ? row[alias] : row[field])
  }
  return {
    id: String(row.id),
    collection: col.name,
    title: pick(col.titleField, '_title'),
    slug: pick(col.slugField, '_slug'),
    shared,
    status,
    sharedChanged: Number(row._shared_changed) === 1,
    updatedAt: str(row.updated_at) ?? '',
    updatedBy: str(row.updated_by),
    reviewRequestedAt: str(row.review_requested_at),
    reviewRequestedBy: str(row.review_requested_by),
  }
}

/**
 * Keep the entries with a draft (in `locale` when given: a draft row in it). Without a locale,
 * the draft main row says it all: a draft locale row never outlives it. Every write that keeps a
 * draft locale row keeps the draft main row, and every write that adds one also gives the draft
 * main row a new `updated_at`, so a racing write that would delete that row without having read
 * the added one fails as stale.
 */
function unpublishedFilter(filter: Filter, col: ResolvedCollection, locale: string | undefined) {
  const dl = col.tables.draftLocales
  if (locale === undefined) {
    filter.sql.push('m._draft = 1')
  } else if (dl === null) {
    filter.sql.push('0')
  } else {
    filter.sql.push(`EXISTS (SELECT 1 FROM ${dl} x WHERE x.entry_id = m.id AND x.locale = ?)`)
    filter.params.push(locale)
  }
}

/** Keep the live entries without a draft row (in `locale` when given: live there, no draft). */
function publishedFilter(filter: Filter, col: ResolvedCollection, locale: string | undefined) {
  const dl = col.tables.draftLocales
  if (locale !== undefined) {
    filter.sql.push(
      `EXISTS (SELECT 1 FROM ${col.tables.locales} x WHERE x.entry_id = m.id AND x.locale = ?)`,
    )
    filter.params.push(locale)
    if (dl !== null) {
      filter.sql.push(`NOT EXISTS (SELECT 1 FROM ${dl} x WHERE x.entry_id = m.id AND x.locale = ?)`)
      filter.params.push(locale)
    }
  } else if (dl !== null) {
    filter.sql.push(`m._draft = 0 AND NOT EXISTS (SELECT 1 FROM ${dl} x WHERE x.entry_id = m.id)`)
  }
}

/** Keep the entries whose FTS rows (draft over live, any locale) match `match`. */
function overlaySearch(filter: Filter, col: ResolvedCollection, match: string): void {
  const fts = col.tables.fts as string
  const v =
    col.tables.draftMain === null
      ? `${fts}.v = 'live'`
      : `(${fts}.v = 'draft' OR (${fts}.v = 'live' AND NOT EXISTS ` +
        `(SELECT 1 FROM ${col.tables.draftMain} d WHERE d.id = ${fts}.entry_id)))`
  filter.sql.push(`m.id IN (SELECT ${fts}.entry_id FROM ${fts} WHERE ${fts} MATCH ? AND ${v})`)
  filter.params.push(match)
}

/**
 * The counter (`np_counters`) that holds the number of matches of an admin list, or `null` when
 * only counting the matches gives it: a search, `ids`, a `where` or two filters together. With
 * `fromTotal`, the matches are `total` less the counter. The locale counters are kept for
 * collections with localized fields only, and a singleton has no counters at all.
 */
export function counterTotal(query: SummaryQuery): { key: string; fromTotal?: boolean } | null {
  const { q, ids, where, status, review, hasLocale, missingLocale } = query
  if (q !== undefined || ids !== undefined) return null
  if (where !== undefined && Object.keys(where).length > 0) return null
  const filters: { key: string; fromTotal?: boolean }[] = []
  if (status !== undefined) {
    filters.push({ key: status === 'unpublished' ? 'notLive' : 'published' })
  }
  if (review !== undefined) filters.push({ key: 'inReview' })
  if (hasLocale !== undefined) filters.push({ key: `locale:${hasLocale}` })
  if (missingLocale !== undefined) {
    filters.push({ key: `locale:${missingLocale}`, fromTotal: true })
  }
  if (filters.length > 1) return null
  return filters[0] ?? { key: 'total' }
}

/** Reads every counter row of a collection, for `counterValues`. */
function countersStatement(ctx: ReadContext, col: ResolvedCollection): D1PreparedStatement {
  return ctx.db.prepare('SELECT key, n FROM np_counters WHERE collection = ?').bind(col.name)
}

/**
 * The counters in the rows of `countersStatement` by key; a missing one is 0. The `~<key>` rows
 * of a recount in progress are keys of their own, which no caller asks for.
 */
function counterValues(rows: Row[]): (key: string) => number {
  const byKey = new Map(rows.map((row) => [String(row.key), Number(row.n)]))
  return (key) => byKey.get(key) ?? 0
}

/**
 * The admin list of a collection (`locale=*`): a page of summaries of every entry, draft
 * overlaid on live, with the total number of matches (`null` with `count: false`). The total of
 * the whole list or of a single filter comes from the counters, any other counts the matches.
 */
export async function listSummaries(
  ctx: ReadContext,
  collection: string,
  query: SummaryQuery,
): Promise<{ items: EntrySummary[]; total: number | null }> {
  const col = ctx.collection(collection)
  const counted = query.count !== false
  const filter: Filter = { sql: [], params: [] }
  const locale = query.hasLocale
  if (locale !== undefined) {
    if (!ctx.locales.available.includes(locale)) throw badRequest(`Unknown locale "${locale}"`)
    const has = localeRowExists(col, draftedOf(col), 'm.id', [locale])
    filter.sql.push(has.sql)
    filter.params.push(...has.params)
  }
  const missing = query.missingLocale
  if (missing !== undefined) {
    if (!ctx.locales.available.includes(missing)) throw badRequest(`Unknown locale "${missing}"`)
    const has = localeRowExists(col, draftedOf(col), 'm.id', [missing])
    filter.sql.push(`NOT ${has.sql}`)
    filter.params.push(...has.params)
  }
  if (query.review === 'requested') filter.sql.push('m.review_requested_at IS NOT NULL')
  else if (query.review !== undefined) throw badRequest(`Unknown review filter "${query.review}"`)
  if (query.status === 'unpublished') unpublishedFilter(filter, col, locale)
  else if (query.status === 'published') publishedFilter(filter, col, locale)
  else if (query.status !== undefined) throw badRequest(`Unknown status "${query.status}"`)
  whereFilter(filter, col, query.where, query.ids !== undefined)
  if (query.q !== undefined) {
    if (col.tables.fts === null) throw badRequest(`"${col.name}" has no searchable fields`)
    const match = ftsQuery(query.q)
    // A query without tokens matches nothing (it is not "no query").
    if (match === null) return { items: [], total: counted ? 0 : null }
    overlaySearch(filter, col, match)
  }
  let order = orderBy(col, query.sort ?? DEFAULT_SORT)
  const orderParams: DbValue[] = []
  if (query.ids !== undefined) {
    const byIds = idsFilter(filter, uniqueIds(query.ids))
    order = byIds.order
    orderParams.push(byIds.list)
  }
  const { limit, offset } = pageOf({
    limit: query.limit ?? (query.ids !== undefined ? MAX_LIMIT : undefined),
    offset: query.offset,
  })

  const part = { where: filter, order, orderParams, limit, offset }
  const stmts = [summaryStatement(ctx, col, [part])]
  let counter = counted && !col.singleton ? counterTotal(query) : null
  // Without localized fields there are no locale counters, though entries have locale rows.
  if (counter?.key.startsWith('locale:') && col.localizedFields.length === 0) counter = null
  if (counter !== null) {
    stmts.push(countersStatement(ctx, col))
  } else if (counted) {
    stmts.push(
      ctx.db
        .prepare(`${overlay(col)} SELECT COUNT(*) AS n FROM m WHERE ${conditions(filter)}`)
        .bind(...filter.params),
    )
  }
  const [page, count] = await ctx.db.batch<Row>(stmts)
  let total: number | null = null
  if (counter !== null) {
    const n = counterValues(count?.results ?? [])
    total = counter.fromTotal === true ? n('total') - n(counter.key) : n(counter.key)
  } else if (counted) {
    total = Number(count?.results[0]?.n ?? 0)
  }
  return { items: (page?.results ?? []).map((row) => toSummary(ctx, col, row)), total }
}

/**
 * The numbers of `countEntries`, read from the collection's counters in one statement. A
 * singleton has no counters: its entry is counted.
 */
export async function readCounts(ctx: ReadContext, collection: string): Promise<CollectionCounts> {
  const col = ctx.collection(collection)
  if (col.singleton) return countEntries(ctx, collection)
  const { results } = await countersStatement(ctx, col).all<Row>()
  const n = counterValues(results)
  const locales = col.localizedFields.length === 0 ? [] : ctx.locales.available
  return {
    total: n('total'),
    notLive: n('notLive'),
    inReview: n('inReview'),
    published: n('published'),
    missing: Object.fromEntries(locales.map((l) => [l, n('total') - n(`locale:${l}`)])),
  }
}

/**
 * The numbers behind the admin quick view, counted from the entries in one statement over the
 * draft overlay (it reads every entry; `readCounts` reads the counters): the
 * entries, those not live (a draft main row, as `status=unpublished`), in review, published
 * (as `status=published`) and, per locale, those with no row in it (localized collections).
 */
export async function countEntries(
  ctx: ReadContext,
  collection: string,
): Promise<CollectionCounts> {
  const col = ctx.collection(collection)
  const dl = col.tables.draftLocales
  const unpublished =
    dl === null ? '0' : `(m._draft = 1 OR EXISTS (SELECT 1 FROM ${dl} x WHERE x.entry_id = m.id))`
  const published =
    dl === null
      ? '1'
      : `(m._draft = 0 AND NOT EXISTS (SELECT 1 FROM ${dl} x WHERE x.entry_id = m.id))`
  const locales = col.localizedFields.length === 0 ? [] : ctx.locales.available
  const has = locales.map((locale) => localeRowExists(col, draftedOf(col), 'm.id', [locale]))
  const missing = has.map((exists, i) => `, COALESCE(SUM(NOT ${exists.sql}), 0) AS missing_${i}`)
  const sql =
    `${overlay(col)} SELECT COUNT(*) AS total, COALESCE(SUM(${unpublished}), 0) AS not_live, ` +
    `COALESCE(SUM(m.review_requested_at IS NOT NULL), 0) AS in_review, ` +
    `COALESCE(SUM(${published}), 0) AS published${missing.join('')} FROM m`
  const row = await ctx.db
    .prepare(sql)
    .bind(...has.flatMap((exists) => exists.params))
    .first<Row>()
  const counts: CollectionCounts = {
    total: Number(row?.total ?? 0),
    notLive: Number(row?.not_live ?? 0),
    inReview: Number(row?.in_review ?? 0),
    published: Number(row?.published ?? 0),
    missing: {},
  }
  locales.forEach((locale, i) => {
    counts.missing[locale] = Number(row?.[`missing_${i}`] ?? 0)
  })
  return counts
}
