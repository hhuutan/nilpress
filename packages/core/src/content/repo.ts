import type { BeforeSaveEvent } from '../events/types'
import type { FieldDef, FieldError, SlugField } from '../fields/types'
import { validateFields } from '../fields/validate'
import { HookRejection } from '../plugins/define'
import type { PathChanges, PathIndex, PathRow } from '../site/paths'
import { newId } from '../util/id'
import { ident } from '../util/ident'
import { slugify } from '../util/text'
import { ftsRowId, ftsRowIds, ftsRowsFor } from './fts'
import {
  deleteEntry,
  discardEntryDraft,
  publishEntry,
  type RepoInternals,
  requestEntryReview,
  unpublishEntry,
} from './repo-publish'
import {
  getEntryView,
  getEntryViews,
  getLiveLocaleRows,
  getRelatedViews,
  type LiveLocaleRows,
  listEntries,
  type MediaUsage,
  type ReadContext,
  type Summary,
  type ViewRef,
} from './repo-read'
import type { ResolvedCollection, ResolvedConfig } from './resolve'
import {
  type DbValue,
  documentFromState,
  type EntryState,
  emptyState,
  encodeFields,
  liveOnly,
  pickFields,
  type Row,
} from './rows'
import { insertRow, replaceRelation, type SqlCondition, upsertRow } from './sql'
import { countEntries, listSummaries } from './summaries'
import {
  type CollectionCounts,
  type ContentEvent,
  checkExpectedUpdatedAt,
  type EntryDocument,
  type EntryInput,
  type EntrySummary,
  type EntryView,
  type ListQuery,
  RepoError,
  type SummaryQuery,
  staleEntry,
  type WriteOptions,
} from './types'

type Scope = Record<string, unknown>

const NON_ASCII = /[\u0080-\uffff]/

/** The UTF-8 size of `value` as JSON; text that is all ASCII is not encoded to count it. */
function jsonBytes(value: unknown): number {
  const json = JSON.stringify(value)
  return NON_ASCII.test(json) ? new TextEncoder().encode(json).length : json.length
}

/** One content write as `extraStatements` sees it, before its batch runs. */
export interface ContentWrite {
  event: ContentEvent
  /** The live entry after the write; `null` when it has no live version (or was deleted). */
  live: EntryDocument | null
  /** The entry after the write, draft over live; `null` after a delete. */
  draft: EntryDocument | null
}

export interface ContentRepoOptions {
  now?: () => string
  /** Called with each write's event after its batch has committed. */
  emit?: (e: ContentEvent) => void
  /**
   * Called by `create` and `update` with the request's input, before validation; returns the
   * input to save (its `expectedUpdatedAt` is ignored). A `HookRejection` becomes a
   * `validation_failed` error.
   */
  beforeSave?: (e: BeforeSaveEvent) => Promise<EntryInput>
  /** Statements appended to the batch of every write, so they commit or fail with it. */
  extraStatements?: (w: ContentWrite) => D1PreparedStatement[]
  /**
   * The site's path index. A write that changes live content in a collection it indexes reads
   * the entry's index rows with the entry and brings them (and their redirects) in line in its
   * own write batch.
   */
  paths?: Pick<PathIndex, 'indexes' | 'readStatement' | 'entryPaths' | 'syncStatements'>
  /** Called after such a write has committed, when it changed any site path. */
  pathsChanged?: (collection: string, id: string, changes: PathChanges) => void
  /**
   * A statement read in the read batch of every write that changes live content, and the
   * callback given its rows: the cache purge state, so the purge after the response needs no
   * read of its own.
   */
  liveRead?: { statement: () => D1PreparedStatement; rows: (rows: Row[]) => void }
}

/** Validated input merged into the current document, ready to be written. */
interface Prepared {
  data: Scope
  locales: Record<string, Scope>
  touched: string[]
}

const isObject = (v: unknown): v is Scope =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isBlank = (v: unknown): boolean => v === undefined || v === null || v === ''

/** Not JSON: `json()` raises on it, which fails (and rolls back) the batch of a stale save. */
const STALE_GUARD = 'stale-entry-guard'

/**
 * The select list of a reindex read: the `keys` columns, then the columns of the searchable
 * `fields`. A rich text field's `__html` column reads as `''` (or `NULL`), not as its HTML:
 * the field is decoded as from the full row (whether the HTML is there decides how), and its
 * index text comes from its document only.
 */
function ftsSourceColumns(col: ResolvedCollection, keys: string[], fields: string[]): string {
  const columns = [...keys]
  for (const name of fields) {
    columns.push(ident(name))
    if (col.fields[name]?.kind === 'richText') {
      const html = ident(`${name}__html`)
      columns.push(`CASE WHEN ${html} IS NULL THEN NULL ELSE '' END AS ${html}`)
    }
  }
  return columns.join(', ')
}

/** The columns named by a SQLite unique-constraint error (`table.column`), if it is one. */
function uniqueColumns(e: unknown): string[] {
  if (!(e instanceof Error)) return []
  const m = /UNIQUE constraint failed: ([\w.]+(?:, [\w.]+)*)/.exec(e.message)
  return m === null ? [] : (m[1] as string).split(', ')
}

export class ContentRepo {
  /** The database the repository reads and writes (also read by the media resolver). */
  readonly db: D1Database
  private readonly config: ResolvedConfig
  private readonly now: () => string
  private readonly emit: (e: ContentEvent) => void
  private readonly beforeSaveHook: ContentRepoOptions['beforeSave']
  private readonly extraStatements: ContentRepoOptions['extraStatements']
  private readonly paths: ContentRepoOptions['paths']
  private readonly pathsChanged: ContentRepoOptions['pathsChanged']
  private readonly liveRead: ContentRepoOptions['liveRead']
  private readonly internals: RepoInternals
  private readonly reader: ReadContext

  constructor(db: D1Database, config: ResolvedConfig, opts: ContentRepoOptions = {}) {
    this.db = db
    this.config = config
    this.now = opts.now ?? (() => new Date().toISOString())
    this.emit = opts.emit ?? (() => {})
    this.beforeSaveHook = opts.beforeSave
    this.extraStatements = opts.extraStatements
    this.paths = opts.paths
    this.pathsChanged = opts.pathsChanged
    this.liveRead = opts.liveRead
    this.internals = {
      db,
      now: this.now,
      locales: config.locales.available,
      collection: (name) => this.collection(name),
      loadState: (col, id, opts) => this.loadState(col, id, opts),
      toDocument: (col, state) => this.toDocument(col, state),
      ftsStatements: (col, state, v, when) => this.ftsStatements(col, state, v, when),
      staleGuard: (col, id, read) => this.staleGuard(col, id, read),
      commit: (col, stmts, next, event, read) => this.commit(col, stmts, next, event, read),
    }
    this.reader = { db, locales: config.locales, collection: (name) => this.collection(name) }
  }

  async getDocument(collection: string, id: string): Promise<EntryDocument | null> {
    const col = this.collection(collection)
    return this.toDocument(col, await this.loadState(col, id))
  }

  /** One locale of an entry by id or by slug; `null` when missing or hidden in that locale. */
  getView(
    collection: string,
    ref: ViewRef,
    locale: string,
    version: 'live' | 'draft',
  ): Promise<EntryView | null> {
    return getEntryView(this.reader, collection, ref, locale, version).then((r) => r.view)
  }

  /** `getView`, with the media the entry uses read in the same batch (`MediaUsage`). */
  getViewWithMedia(
    collection: string,
    ref: ViewRef,
    locale: string,
    version: 'live' | 'draft',
  ): Promise<{ view: EntryView | null; media: MediaUsage }> {
    return getEntryView(this.reader, collection, ref, locale, version, { media: true }).then(
      (r) => ({ view: r.view, media: r.media ?? { rows: [] } }),
    )
  }

  /**
   * The live slug and `seo.noindex` of entry `id` in each locale it is published in itself (no
   * fallback): what hreflang alternates need (`liveLocaleRowsRead`).
   */
  getLiveLocaleRows(collection: string, id: string): Promise<LiveLocaleRows> {
    return getLiveLocaleRows(this.reader, collection, { id })
  }

  /**
   * The views of the entries `ids` in one locale, in input order; missing or hidden entries
   * (and repeated ids after the first) are left out. At most 100 ids.
   */
  getViews(
    collection: string,
    ids: string[],
    locale: string,
    version: 'live' | 'draft',
  ): Promise<EntryView[]> {
    return getEntryViews(this.reader, collection, ids, locale, version)
  }

  /**
   * The related views of the entries `ids` in one locale, in input order: their fields without
   * rich text and relations (`relatedViewsRead`). Missing or hidden entries (and repeated ids
   * after the first) are left out. At most 100 ids.
   */
  getRelatedViews(
    collection: string,
    ids: string[],
    locale: string,
    version: 'live' | 'draft',
  ): Promise<EntryView[]> {
    return getRelatedViews(this.reader, collection, ids, locale, version)
  }

  /**
   * A page of entry views in one locale, with the total number of matches (`null` with
   * `count: false`) and whether entries follow the page (`null` with `count: false` and
   * without `peek`). With `summary`, the entries are summaries (`summaryFields`).
   */
  list(
    collection: string,
    query: ListQuery,
    summary?: Summary,
  ): Promise<{ items: EntryView[]; total: number | null; hasNext: boolean | null }> {
    const opts = summary === undefined ? {} : { summary }
    return listEntries(this.reader, collection, query, opts).then(({ items, total, hasNext }) => ({
      items,
      total,
      hasNext,
    }))
  }

  /** `list`, with the media its entries use read in the same batch (`MediaUsage`). */
  listWithMedia(
    collection: string,
    query: ListQuery,
  ): Promise<{ items: EntryView[]; total: number | null; media: MediaUsage }> {
    return listEntries(this.reader, collection, query, { media: true }).then((r) => ({
      items: r.items,
      total: r.total,
      media: r.media ?? { rows: [] },
    }))
  }

  /** The counts behind the admin quick view of a collection. */
  counts(collection: string): Promise<CollectionCounts> {
    return countEntries(this.reader, collection)
  }

  /** A page of the admin list (`locale=*`): summaries, draft overlaid on live, any locale. */
  listSummaries(
    collection: string,
    query: SummaryQuery,
  ): Promise<{ items: EntrySummary[]; total: number | null }> {
    return listSummaries(this.reader, collection, query)
  }

  async create(
    collection: string,
    input: EntryInput,
    actor: string | null,
  ): Promise<EntryDocument> {
    const col = this.collection(collection)
    if (col.singleton) {
      throw new RepoError('bad_request', `"${col.name}" is a singleton; update it with id "_"`)
    }
    const saved = await this.beforeSave(col, null, input, actor)
    return this.write(col, emptyState(newId()), saved, actor, true)
  }

  async update(
    collection: string,
    id: string,
    input: EntryInput,
    actor: string | null,
  ): Promise<EntryDocument> {
    const col = this.collection(collection)
    if (col.singleton && id !== '_') throw new RepoError('not_found', 'Entry not found')
    // A save goes live at once in a collection without drafts.
    const state = await this.loadState(col, id, { live: !col.drafts })
    const current = this.toDocument(col, state)
    if (current === null && !col.singleton) throw new RepoError('not_found', 'Entry not found')
    // A singleton's first save has nothing to compare with: it may omit expectedUpdatedAt.
    if (current !== null) checkExpectedUpdatedAt(current, input.expectedUpdatedAt)
    const saved = await this.beforeSave(col, id, input, actor)
    return this.write(col, state, saved, actor, current === null)
  }

  /**
   * Promote the drafts of `locales` (`'all'`: every locale with a row) and the shared fields to
   * live. Returns the document unchanged, without a write or an event, when there is nothing to
   * publish.
   */
  publish(
    collection: string,
    id: string,
    locales: string[] | 'all',
    actor: string | null,
    opts: WriteOptions = {},
  ): Promise<EntryDocument> {
    return publishEntry(this.internals, collection, id, locales, actor, opts)
  }

  /** Take `locales` offline, keeping their content as drafts. */
  unpublish(
    collection: string,
    id: string,
    locales: string[] | 'all',
    actor: string | null,
    opts: WriteOptions = {},
  ): Promise<EntryDocument | null> {
    return unpublishEntry(this.internals, collection, id, locales, actor, opts)
  }

  /** Drop the draft of a published entry, back to its live version. */
  discardDraft(
    collection: string,
    id: string,
    actor: string | null,
    opts: WriteOptions = {},
  ): Promise<EntryDocument> {
    return discardEntryDraft(this.internals, collection, id, actor, opts)
  }

  requestReview(collection: string, id: string, actor: string | null): Promise<EntryDocument> {
    return requestEntryReview(this.internals, collection, id, actor)
  }

  delete(
    collection: string,
    id: string,
    actor: string | null,
    opts: WriteOptions = {},
  ): Promise<void> {
    return deleteEntry(this.internals, collection, id, actor, opts)
  }

  /**
   * Rebuild the FTS rows (live and draft) of the next entries after `cursor` (by id), exactly
   * as saves write them: at most `limit` entries (default `limits.maintenanceBatch`), stopping after the entry whose
   * text takes the batch past `maxBytes` (default `limits.maintenanceBytes`; always at least one entry). Three
   * D1 calls: the page of ids, the rows of those entries, one write batch. An entry saved
   * meanwhile keeps the rows its save wrote. Returns the last id processed as `cursor`, `null`
   * once the collection is done. A collection without searchable fields → `bad_request`.
   */
  async reindexBatch(
    collection: string,
    cursor: string | null,
    opts: { limit?: number; maxBytes?: number } = {},
  ): Promise<{ processed: number; cursor: string | null }> {
    const col = this.collection(collection)
    const fts = col.tables.fts
    if (fts === null) throw new RepoError('bad_request', `"${col.name}" has no searchable fields`)
    const limit = opts.limit ?? this.config.limits.maintenanceBatch
    const maxBytes = opts.maxBytes ?? this.config.limits.maintenanceBytes
    const t = col.tables
    const source =
      t.draftMain === null
        ? t.main
        : `(SELECT id FROM ${t.main} UNION SELECT id FROM ${t.draftMain})`
    const { results: page } = await this.db
      .prepare(`SELECT id FROM ${source} WHERE id > ? ORDER BY id LIMIT ?`)
      .bind(cursor ?? '', limit)
      .all<{ id: string }>()
    const ids = page.map((r) => String(r.id))
    if (ids.length === 0) return { processed: 0, cursor: null }

    const json = JSON.stringify(ids)
    // Only the columns the index rows are made of: a rich text field's HTML, often as long as
    // its document, is never indexed.
    const searchable = (names: string[]) => names.filter((f) => col.searchableFields.includes(f))
    const mainColumns = ftsSourceColumns(col, ['id', 'updated_at'], searchable(col.sharedFields))
    const localeColumns = ftsSourceColumns(
      col,
      ['entry_id', 'locale'],
      searchable(col.localizedFields),
    )
    const read = (table: string, columns: string, key: string) =>
      this.db
        .prepare(`SELECT ${columns} FROM ${table} WHERE ${key} IN (SELECT value FROM json_each(?))`)
        .bind(json)
    const reads = [read(t.main, mainColumns, 'id'), read(t.locales, localeColumns, 'entry_id')]
    if (t.draftMain !== null && t.draftLocales !== null) {
      reads.push(
        read(t.draftMain, mainColumns, 'id'),
        read(t.draftLocales, localeColumns, 'entry_id'),
      )
    }
    const [liveMain, liveLocales, draftMain, draftLocales] = await this.db.batch<Row>(reads)
    const states = new Map(ids.map((id) => [id, emptyState(id)]))
    const stateOf = (id: unknown) => states.get(String(id)) as EntryState
    for (const r of liveMain?.results ?? []) stateOf(r.id).liveMain = r
    for (const r of draftMain?.results ?? []) stateOf(r.id).draftMain = r
    for (const r of liveLocales?.results ?? []) {
      stateOf(r.entry_id).liveLocales[String(r.locale)] = r
    }
    for (const r of draftLocales?.results ?? []) {
      stateOf(r.entry_id).draftLocales[String(r.locale)] = r
    }

    // Each entry is rewritten only while its main rows are as read here: a save since then
    // wrote its own rows. The arguments are SQL expressions for the entry id and the live and
    // draft `updated_at` that were read.
    const guard = (id: string, liveAt: string, draftAt: string) =>
      `(SELECT updated_at FROM ${t.main} WHERE id = ${id}) IS ${liveAt}` +
      (t.draftMain === null
        ? ''
        : ` AND (SELECT updated_at FROM ${t.draftMain} WHERE id = ${id}) IS ${draftAt}`)
    const inserts: D1PreparedStatement[] = []
    const done: (DbValue | number[])[][] = []
    let bytes = 0
    for (const id of ids) {
      const state = stateOf(id)
      const liveAt = (state.liveMain?.updated_at ?? null) as DbValue
      const draftAt = (state.draftMain?.updated_at ?? null) as DbValue
      done.push([id, liveAt, draftAt, ftsRowIds(id, this.config.locales.available)])
      const when: SqlCondition = {
        sql: guard('?', '?', '?'),
        params: t.draftMain === null ? [id, liveAt] : [id, liveAt, id, draftAt],
      }
      for (const row of this.ftsRows(col, state)) {
        inserts.push(this.ftsInsert(fts, id, row.locale, row.values, when))
        for (const [key, value] of Object.entries(row.values)) {
          if (key !== 'v') bytes += utf8Length(value)
        }
      }
      if (bytes > maxBytes) break
    }
    const g = (i: number) => `(g.value ->> '$[${i}]')`
    await this.db.batch([
      this.db
        .prepare(
          `DELETE FROM ${fts} WHERE rowid IN (SELECT r.value FROM json_each(?) g, ` +
            `json_each(g.value, '$[3]') r WHERE ${guard(g(0), g(1), g(2))})`,
        )
        .bind(JSON.stringify(done)),
      ...inserts,
    ])
    const processed = done.length
    const finished = processed === ids.length && ids.length < limit
    return { processed, cursor: finished ? null : (ids[processed - 1] as string) }
  }

  /** The input the `beforeSave` option returns, without `expectedUpdatedAt`. */
  private async beforeSave(
    col: ResolvedCollection,
    id: string | null,
    input: EntryInput,
    actor: string | null,
  ): Promise<EntryInput> {
    if (this.beforeSaveHook === undefined) return input
    let out: EntryInput
    try {
      out = await this.beforeSaveHook({ collection: col.name, id, input, actor })
    } catch (e) {
      if (!(e instanceof HookRejection)) throw e
      const details = e.details ?? [{ path: '', code: 'rejected', message: e.message }]
      throw new RepoError('validation_failed', e.message, details)
    }
    const { expectedUpdatedAt: _ignored, ...rest } = out
    return rest
  }

  private collection(name: string): ResolvedCollection {
    const col = this.config.collections.get(name)
    if (!col) throw new RepoError('not_found', `Unknown collection "${name}"`)
    return col
  }

  private toDocument(col: ResolvedCollection, state: EntryState): EntryDocument | null {
    return documentFromState(col, state, this.config.locales.available)
  }

  /**
   * Every row of an entry, in one batch. With `live` (a write that changes live content), the
   * batch also reads the entry's path index rows, when the collection has indexed paths, and
   * the `liveRead` statement.
   */
  private async loadState(
    col: ResolvedCollection,
    id: string,
    opts: { live?: boolean } = {},
  ): Promise<EntryState> {
    const t = col.tables
    const q = (sql: string) => this.db.prepare(sql).bind(id)
    const index = opts.live === true && this.paths?.indexes(col.name) ? this.paths : undefined
    const liveRead = opts.live === true ? this.liveRead : undefined
    const stmts = [
      q(`SELECT * FROM ${t.main} WHERE id = ?`),
      q(`SELECT * FROM ${t.locales} WHERE entry_id = ?`),
    ]
    if (t.draftMain !== null && t.draftLocales !== null) {
      stmts.push(q(`SELECT * FROM ${t.draftMain} WHERE id = ?`))
      stmts.push(q(`SELECT * FROM ${t.draftLocales} WHERE entry_id = ?`))
    }
    const relations = Object.entries(t.relations)
    for (const [, r] of relations) {
      const tables = t.draftMain !== null ? [r.live, r.draft] : [r.live]
      for (const table of tables) {
        stmts.push(q(`SELECT target_id FROM ${table} WHERE entry_id = ? ORDER BY position`))
      }
    }

    if (index !== undefined) stmts.push(index.readStatement(col.name, id))
    if (liveRead !== undefined) stmts.push(liveRead.statement())

    const results = await this.db.batch<Row>(stmts)
    let i = 0
    const next = (): Row[] => results[i++]?.results ?? []
    const byLocale = (rows: Row[]) => Object.fromEntries(rows.map((r) => [String(r.locale), r]))
    const state = emptyState(id)
    state.liveMain = next()[0] ?? null
    state.liveLocales = byLocale(next())
    if (t.draftMain !== null) {
      state.draftMain = next()[0] ?? null
      state.draftLocales = byLocale(next())
    }
    for (const [field] of relations) {
      state.liveRelations[field] = next().map((r) => String(r.target_id))
      if (t.draftMain !== null) state.draftRelations[field] = next().map((r) => String(r.target_id))
    }
    if (index !== undefined) state.paths = next() as unknown as PathRow[]
    if (liveRead !== undefined) liveRead.rows(next())
    return state
  }

  /** Canonical forms of the input values (colours lower-cased), applied before validation. */
  private normalizeFields(col: ResolvedCollection, input: EntryInput): EntryInput {
    const out = { ...input }
    if (isObject(input.data)) out.data = normalizeValues(col.fields, input.data)
    if (isObject(input.locales)) {
      out.locales = Object.fromEntries(
        Object.entries(input.locales).map(([locale, scope]) => [
          locale,
          isObject(scope) ? normalizeValues(col.fields, scope) : scope,
        ]),
      )
    }
    return out
  }

  /** Check the input, merge it into the current document and fill empty slugs. */
  private prepare(
    col: ResolvedCollection,
    state: EntryState,
    rawInput: EntryInput,
    isCreate: boolean,
  ): Prepared {
    const input = this.normalizeFields(col, rawInput)
    const errors: FieldError[] = []
    const inputData: unknown = input.data ?? {}
    const inputLocales: unknown = input.locales ?? {}
    if (!isObject(inputData)) errors.push({ path: 'data', code: 'type' })
    if (!isObject(inputLocales)) errors.push({ path: 'locales', code: 'type' })
    else {
      for (const [locale, scope] of Object.entries(inputLocales)) {
        if (!this.config.locales.available.includes(locale)) {
          errors.push({ path: `locales.${locale}`, code: 'unknown_locale' })
        } else if (!isObject(scope)) {
          errors.push({ path: `locales.${locale}`, code: 'type' })
        }
      }
    }
    if (errors.length > 0 || !isObject(inputData) || !isObject(inputLocales)) {
      throw new RepoError('validation_failed', 'Invalid input', errors)
    }

    const touched = Object.keys(inputLocales).sort()
    if (isCreate && touched.length === 0) touched.push(this.config.locales.default)

    const current = this.toDocument(col, state)
    const slug = col.slugField
    const blankSlug = (scope: Scope): Scope =>
      slug !== null && scope[slug] === '' ? { ...scope, [slug]: null } : scope
    const slugLocalized = slug !== null && col.localizedFields.includes(slug)

    // Drafts: type-check the input only. Live writes: the merged values must be complete.
    const live = !col.drafts
    const dataInput = blankSlug(inputData)
    const data = { ...(current?.data ?? {}), ...dataInput }
    const dataFilled = slug && !slugLocalized ? this.fillSlug(col, data) : {}
    errors.push(
      ...validateFields(
        pickFields(col.fields, [...col.sharedFields, ...Object.keys(col.tables.relations)]),
        live ? data : { ...dataInput, ...dataFilled },
        { enforceRequired: live, pathPrefix: 'data.' },
      ),
    )

    errors.push(...this.richTextErrors(col, dataInput, 'data.'))

    const locales: Record<string, Scope> = {}
    for (const locale of touched) {
      const scopeInput = blankSlug((inputLocales[locale] as Scope | undefined) ?? {})
      const merged = { ...(current?.locales[locale] ?? {}), ...scopeInput }
      const filled = slugLocalized ? this.fillSlug(col, merged) : {}
      errors.push(
        ...validateFields(
          pickFields(col.fields, col.localizedFields),
          live ? merged : { ...scopeInput, ...filled },
          {
            enforceRequired: live,
            pathPrefix: `locales.${locale}.`,
          },
        ),
      )
      errors.push(...this.richTextErrors(col, scopeInput, `locales.${locale}.`))
      locales[locale] = merged
    }

    if (errors.length > 0) throw new RepoError('validation_failed', 'Invalid input', errors)
    return { data, locales, touched }
  }

  /**
   * `too_large` for each rich text value `scope` sets whose JSON passes `limits.richTextBytes`.
   * Only what the request sets is checked, so a longer text stored before (on the paid plan)
   * does not block an edit of another field.
   */
  private richTextErrors(col: ResolvedCollection, scope: Scope, prefix: string): FieldError[] {
    const errors: FieldError[] = []
    const max = this.config.limits.richTextBytes
    for (const [name, value] of Object.entries(scope)) {
      if (value === null || value === undefined || col.fields[name]?.kind !== 'richText') continue
      // A value that is not a plain object is `type`: validateFields reports it.
      if (typeof value !== 'object') continue
      if (jsonBytes(value) > max) errors.push({ path: prefix + name, code: 'too_large' })
    }
    return errors
  }

  /** Fill an empty slug in `scope` from its `from` field in the same scope; returns what was set. */
  private fillSlug(col: ResolvedCollection, scope: Scope): Scope {
    const slug = col.slugField
    if (slug === null || !isBlank(scope[slug])) return {}
    const from = (col.fields[slug] as SlugField).from
    if (from === undefined) return {}
    if (col.localizedFields.includes(from) !== col.localizedFields.includes(slug)) return {}
    const source = scope[from]
    if (typeof source !== 'string') return {}
    const value = slugify(source)
    if (value === '') return {}
    scope[slug] = value
    return { [slug]: value }
  }

  private async write(
    col: ResolvedCollection,
    state: EntryState,
    input: EntryInput,
    actor: string | null,
    isCreate: boolean,
  ): Promise<EntryDocument> {
    const { data, locales, touched } = this.prepare(col, state, input, isCreate)
    const id = state.id
    const now = this.now()
    const draft = col.drafts
    const t = col.tables
    const next: EntryState = {
      ...state,
      liveLocales: { ...state.liveLocales },
      draftLocales: { ...state.draftLocales },
      liveRelations: { ...state.liveRelations },
      draftRelations: { ...state.draftRelations },
    }
    const stmts: D1PreparedStatement[] = []

    const base = draft ? (state.draftMain ?? state.liveMain) : state.liveMain
    const mainRow: Record<string, DbValue> = {
      id,
      created_at: base ? (base.created_at as DbValue) : now,
      updated_at: now,
      created_by: base ? (base.created_by as DbValue) : actor,
      updated_by: actor,
      ...(draft
        ? {
            published_at: (state.draftMain?.published_at ??
              state.liveMain?.published_at ??
              null) as DbValue,
            review_requested_at: (state.draftMain?.review_requested_at ?? null) as DbValue,
            review_requested_by: (state.draftMain?.review_requested_by ?? null) as DbValue,
          }
        : { published_at: (state.liveMain?.published_at ?? now) as DbValue }),
      ...encodeFields(col, col.sharedFields, data),
    }
    // First: fails the batch if another save landed since `state` was read. A new collection
    // entry has a fresh id, which the plain INSERT below protects.
    const guarded = !isCreate || col.singleton
    const read = ((state.draftMain ?? state.liveMain)?.updated_at ?? null) as string | null
    if (guarded) stmts.push(this.staleGuard(col, id, read))
    const mainTable = draft ? (t.draftMain as string) : t.main
    // A new entry uses a plain INSERT so an id collision fails instead of overwriting.
    stmts.push(
      isCreate
        ? insertRow(this.db, mainTable, mainRow)
        : upsertRow(this.db, mainTable, ['id'], mainRow),
    )
    if (draft) next.draftMain = mainRow
    else next.liveMain = mainRow

    for (const locale of touched) {
      const row: Record<string, DbValue> = {
        entry_id: id,
        locale,
        updated_at: now,
        ...(draft
          ? {}
          : { published_at: (state.liveLocales[locale]?.published_at ?? now) as DbValue }),
        ...encodeFields(col, col.localizedFields, locales[locale] as Scope),
      }
      const table = draft ? (t.draftLocales as string) : t.locales
      stmts.push(upsertRow(this.db, table, ['entry_id', 'locale'], row))
      if (draft) next.draftLocales[locale] = row
      else next.liveLocales[locale] = row
    }

    for (const [field, r] of Object.entries(t.relations)) {
      const table = draft ? r.draft : r.live
      const value = data[field]
      const ids = [...new Set(Array.isArray(value) ? (value as string[]) : [])]
      stmts.push(...replaceRelation(this.db, table, id, ids))
      if (draft) next.draftRelations[field] = ids
      else next.liveRelations[field] = ids
    }

    stmts.push(...this.ftsStatements(col, draft ? next : liveOnly(next), draft ? 'draft' : 'live'))

    const fields = new Set(Object.keys(input.data ?? {}))
    for (const scope of Object.values(input.locales ?? {})) {
      for (const field of Object.keys(scope)) fields.add(field)
    }
    await this.commit(
      col,
      stmts,
      next,
      {
        type: 'entry.afterSave',
        collection: col.name,
        id,
        locales: touched,
        actor,
        fields: [...fields].sort(),
      },
      guarded ? read : undefined,
    )
    return this.toDocument(col, next) as EntryDocument
  }

  /**
   * A statement that raises, failing its batch, unless the entry's main row (the draft one if
   * present, else the live one) still has the `updated_at` that was read (`null`: no row).
   */
  private staleGuard(
    col: ResolvedCollection,
    id: string,
    read: string | null,
  ): D1PreparedStatement {
    const t = col.tables
    const live = `(SELECT updated_at FROM ${t.main} WHERE id = ?1)`
    const current =
      t.draftMain === null
        ? live
        : `COALESCE((SELECT updated_at FROM ${t.draftMain} WHERE id = ?1), ${live})`
    return this.db
      .prepare(`SELECT CASE WHEN ${current} IS ?2 THEN 0 ELSE json('${STALE_GUARD}') END`)
      .bind(id, read)
  }

  /**
   * Run one write batch, with the `extraStatements` of its event appended, then emit the
   * event. A unique-slug violation becomes `slug_taken`. With `read` (the `updated_at` a
   * guarded write read), a failed stale guard, or a first singleton insert that lost a race,
   * becomes `stale_entry` with the values that won (an empty `updatedAt` if the entry is gone).
   */
  private async commit(
    col: ResolvedCollection,
    stmts: D1PreparedStatement[],
    next: EntryState,
    event: ContentEvent,
    read?: string | null,
  ): Promise<void> {
    const extra =
      this.extraStatements?.({
        event,
        live: this.toDocument(col, liveOnly(next)),
        draft: this.toDocument(col, next),
      }) ?? []
    const paths = this.pathStatements(col, next, event)
    try {
      await this.db.batch([...stmts, ...extra, ...(paths?.statements ?? [])])
    } catch (e) {
      if (this.isSlugClash(col, e)) {
        throw new RepoError('slug_taken', 'Slug is already in use', await this.slugOwner(col, next))
      }
      if (read !== undefined && this.isLostRace(col, e)) {
        const current = this.toDocument(col, await this.loadState(col, next.id))
        // Deleted meanwhile: also stale, with no version left to name.
        if (current === null) throw staleEntry({ updatedAt: '', updatedBy: null })
        if (current.updatedAt !== (read ?? '')) throw staleEntry(current)
      }
      throw e
    }
    this.safeEmit(event)
    const changes = paths?.changes
    if (
      changes !== undefined &&
      changes.added.length + changes.updated.length + changes.removed.length > 0
    ) {
      try {
        this.pathsChanged?.(col.name, next.id, changes)
      } catch (e) {
        console.error(`Path change listener failed for ${col.name}/${next.id}`, e)
      }
    }
  }

  /**
   * The path index statements of a write that changes live content (a save without drafts, a
   * publish, an unpublish, a delete), from the index rows read with the entry (`next.paths`) to
   * its live rows after the write; null for any other write or without a path index.
   */
  private pathStatements(
    col: ResolvedCollection,
    next: EntryState,
    event: ContentEvent,
  ): { statements: D1PreparedStatement[]; changes: PathChanges } | null {
    const paths = this.paths
    if (paths === undefined || !paths.indexes(col.name)) return null
    const live =
      event.type === 'entry.afterSave' ? !col.drafts : event.type !== 'entry.reviewRequested'
    if (!live) return null
    const after = paths.entryPaths(col.name, next.liveMain, next.liveLocales)
    return paths.syncStatements(col.name, next.id, next.paths ?? [], after)
  }

  /** The stale guard's error, or a primary-key clash on a singleton's main row. */
  private isLostRace(col: ResolvedCollection, e: unknown): boolean {
    if (e instanceof Error && e.message.includes('malformed JSON')) return true
    const t = col.tables
    return (
      col.singleton &&
      uniqueColumns(e).some((c) => c === `${t.main}.id` || c === `${t.draftMain}.id`)
    )
  }

  /**
   * Delete and re-insert the FTS rows of version `v` from the given state. With `when`, each
   * statement only acts while the condition holds.
   */
  private ftsStatements(
    col: ResolvedCollection,
    state: EntryState,
    v: 'live' | 'draft',
    when?: SqlCondition,
  ): D1PreparedStatement[] {
    const table = col.tables.fts
    if (table === null) return []
    const cond = when === undefined ? '' : ` AND (${when.sql})`
    const params = when?.params ?? []
    const stmts = [
      this.db
        .prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?))${cond}`)
        .bind(JSON.stringify(ftsRowIds(state.id, this.config.locales.available, [v])), ...params),
    ]
    const doc = this.toDocument(col, state)
    if (doc === null) return stmts
    for (const { locale, values } of ftsRowsFor(col, doc, v, Object.keys(doc.locales))) {
      stmts.push(this.ftsInsert(table, state.id, locale, values, when))
    }
    return stmts
  }

  /**
   * Every FTS row an entry has after its saves: the live version's (from its live rows only)
   * while it has one, and the draft version's (draft over live) while it has a draft.
   */
  private ftsRows(
    col: ResolvedCollection,
    state: EntryState,
  ): { locale: string; values: Record<string, string> }[] {
    const rows: { locale: string; values: Record<string, string> }[] = []
    const live = this.toDocument(col, liveOnly(state))
    if (live !== null) rows.push(...ftsRowsFor(col, live, 'live', Object.keys(live.locales)))
    const draft = state.draftMain === null ? null : this.toDocument(col, state)
    if (draft !== null) rows.push(...ftsRowsFor(col, draft, 'draft', Object.keys(draft.locales)))
    return rows
  }

  /** One FTS row; with `when`, inserted only while the condition holds. */
  private ftsInsert(
    table: string,
    id: string,
    locale: string,
    values: Record<string, string>,
    when?: SqlCondition,
  ): D1PreparedStatement {
    const cols = ['rowid', 'entry_id', 'locale', ...Object.keys(values)]
    const marks = cols.map(() => '?').join(', ')
    const source = when === undefined ? `VALUES (${marks})` : `SELECT ${marks} WHERE ${when.sql}`
    const v = values.v === 'draft' ? 'draft' : 'live'
    return this.db
      .prepare(
        `INSERT OR REPLACE INTO ${table} (${cols.map((c) => (c === 'rowid' ? c : ident(c))).join(', ')}) ${source}`,
      )
      .bind(ftsRowId(id, locale, v), id, locale, ...Object.values(values), ...(when?.params ?? []))
  }

  /** The write is committed; a failing listener must not turn it into an error. */
  private safeEmit(event: ContentEvent): void {
    try {
      this.emit(event)
    } catch (e) {
      console.error(`Content event listener failed for ${event.type}`, e)
    }
  }

  private isSlugClash(col: ResolvedCollection, e: unknown): boolean {
    const slug = col.slugField
    return slug !== null && uniqueColumns(e).some((c) => c.endsWith(`.${slug}`))
  }

  /**
   * After a unique-index failure, the other entry holding the slug: `locale` is the live
   * locale of the clash, or `null` for a shared slug.
   */
  private async slugOwner(
    col: ResolvedCollection,
    state: EntryState,
  ): Promise<{ locale: string | null; entryId: string } | undefined> {
    const slug = col.slugField
    if (slug === null) return undefined
    if (!col.localizedFields.includes(slug)) {
      const value = state.liveMain?.[slug]
      if (value === null || value === undefined) return undefined
      const other = await this.db
        .prepare(`SELECT id FROM ${col.tables.main} WHERE ${ident(slug)} = ? AND id != ?`)
        .bind(value as DbValue, state.id)
        .first<{ id: string }>()
      return other === null ? undefined : { locale: null, entryId: other.id }
    }
    for (const [locale, row] of Object.entries(state.liveLocales)) {
      if (row[slug] === null || row[slug] === undefined) continue
      const other = await this.db
        .prepare(
          `SELECT l.entry_id FROM ${col.tables.locales} l ` +
            `WHERE l.locale = ? AND l.${ident(slug)} = ? AND l.entry_id != ?`,
        )
        .bind(locale, row[slug] as DbValue, state.id)
        .first<{ entry_id: string }>()
      if (other !== null) return { locale, entryId: other.entry_id }
    }
    return undefined
  }
}

const utf8 = new TextEncoder()
const utf8Length = (s: string) => utf8.encode(s).length

/** `values` with each value in the canonical form of its field (colours lower-cased). */
function normalizeValues(
  fields: Record<string, FieldDef>,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    const def = Object.hasOwn(fields, key) ? fields[key] : undefined
    if (def?.kind === 'color' && typeof value === 'string') out[key] = value.toLowerCase()
    else if (def?.kind === 'group' && isObject(value)) out[key] = normalizeValues(def.fields, value)
    else out[key] = value
  }
  return out
}
