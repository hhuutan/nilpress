import type { FieldError } from '../fields/types'
import { validateFields } from '../fields/validate'
import { deleteFtsRows, ftsRowIds } from './fts'
import type { ResolvedCollection } from './resolve'
import {
  type DbValue,
  type EntryState,
  emptyState,
  LOCALE_SORT_COPY_COLUMNS,
  liveLocaleCopies,
  liveOnly,
  pickFields,
  type Row,
} from './rows'
import { insertRowIfAbsent, replaceRelation, type SqlCondition, updateRows, upsertRow } from './sql'
import {
  type ContentEvent,
  checkExpectedUpdatedAt,
  type EntryDocument,
  RepoError,
  type WriteOptions,
} from './types'

/**
 * An entry as the public sees it (`live`, from its live rows only) and as the admin does (`draft`,
 * the draft over the live version); `null` without rows for it. Without a draft they are one
 * object. Not to be changed: a write indexes them, reads the media they use and returns `draft`.
 */
export interface EntryDocuments {
  live: EntryDocument | null
  draft: EntryDocument | null
}

/** What the publication operations need from ContentRepo. Internal, not public API. */
export interface RepoInternals {
  db: D1Database
  now: () => string
  /** The configured locale codes. */
  locales: string[]
  collection(name: string): ResolvedCollection
  /**
   * With `live` (a write that changes live content), the read batch also reads the entry's path
   * index rows and the repository's `liveRead` (the cache purge state).
   */
  loadState(col: ResolvedCollection, id: string, opts?: { live?: boolean }): Promise<EntryState>
  toDocument(col: ResolvedCollection, state: EntryState): EntryDocument | null
  /** Both documents of `state` (`EntryDocuments`): a write makes those of its `next` once. */
  toDocuments(col: ResolvedCollection, state: EntryState): EntryDocuments
  /**
   * The FTS statements that turn the rows version `v` has in `prev` (as it was read) into those of
   * `next`, whose document in that version is `doc` (`null`: it has none); with `when`, they only
   * act while it holds.
   */
  ftsStatements(
    col: ResolvedCollection,
    prev: EntryState,
    next: EntryState,
    doc: EntryDocument | null,
    v: 'live' | 'draft',
    when?: SqlCondition,
  ): D1PreparedStatement[]
  /**
   * A statement that fails its batch unless the entry's main row (the draft one if present, else
   * the live one) still has the `updated_at` that was read (`null`: no row).
   */
  staleGuard(col: ResolvedCollection, id: string, read: string | null): D1PreparedStatement
  /**
   * Run one batch (plus the `extraStatements` of `event`), then emit `event`. A unique-slug
   * violation becomes `RepoError('slug_taken')` (checked against `next`, the state after the
   * write). The batch fails when the stored rows no longer count as `prev`, the state the write
   * read, and moves the collection's counters from there to `next` (a singleton has none). `docs`
   * are the documents of `next`. With `read`, that and a failed `staleGuard` become `stale_entry`
   * with the values that won.
   */
  commit(
    col: ResolvedCollection,
    stmts: D1PreparedStatement[],
    prev: EntryState,
    next: EntryState,
    docs: EntryDocuments,
    event: ContentEvent,
    read?: string | null,
  ): Promise<void>
}

type Values = Record<string, DbValue>

const LOCALE_KEY = ['entry_id', 'locale']

const sorted = (locales: Iterable<string>): string[] => [...new Set(locales)].sort()

const REVIEW_COLUMNS = ['review_requested_at', 'review_requested_by']

function omit(row: Row, keys: string[]): Values {
  return Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k))) as Values
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

const isBlank = (v: unknown): boolean => v === undefined || v === null || v === ''

function without<T>(record: Record<string, T>, keys: string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => !keys.includes(k)))
}

/**
 * Keeps the copied sort columns of the entry's live locale rows equal to its live main row after
 * a write: each live locale row of `state` that the write does not rewrite itself (`rewritten`)
 * and whose stored copies differ from that row gets them in the same batch, and so does its row
 * in `next.liveLocales`. That covers a write that changes the main row's `created_at` or
 * `published_at`, and heals a row written without its copies (by a Worker that ran before the
 * migration that added them). Nothing when every row agrees, the entry has no live main row
 * after the write, or its table has no copies.
 */
export function syncLocaleCopies(
  db: D1Database,
  col: ResolvedCollection,
  state: EntryState,
  next: EntryState,
  rewritten: string[],
): D1PreparedStatement[] {
  if (next.liveMain === null) return []
  const after = liveLocaleCopies(col, next.liveMain)
  const keys = Object.keys(after)
  if (keys.length === 0) return []
  const others = Object.entries(state.liveLocales)
    .filter(([l, row]) => !rewritten.includes(l) && keys.some((k) => (row[k] ?? null) !== after[k]))
    .map(([l]) => l)
  if (others.length === 0) return []
  for (const locale of others) {
    const row = next.liveLocales[locale]
    if (row !== undefined) next.liveLocales[locale] = { ...row, ...after }
  }
  return [
    updateRows(db, col.tables.locales, after, {
      sql: 'entry_id = ? AND locale IN (SELECT value FROM json_each(?))',
      params: [state.id, JSON.stringify(others)],
    }),
  ]
}

function badRequest(message: string): RepoError {
  return new RepoError('bad_request', message)
}

/**
 * Load an existing entry of a collection with drafts; `not_found` when it has no main row.
 * `live`: the action changes live content, so its read batch also reads the entry's paths and
 * the purge state.
 */
async function loadDraftable(
  ctx: RepoInternals,
  collection: string,
  id: string,
  op: string,
  live = false,
): Promise<{ col: ResolvedCollection; state: EntryState }> {
  const col = ctx.collection(collection)
  if (!col.drafts) throw badRequest(`"${col.name}" has no drafts; ${op} does not apply`)
  return { col, state: await loadExisting(ctx, col, id, live) }
}

/** The `updated_at` the stale guard checks: the draft main row's if present, else the live one's. */
export const readVersion = (state: EntryState): string | null =>
  str((state.draftMain ?? state.liveMain)?.updated_at)

/**
 * The `updated_at` a write gives the entry it read as `state`: `now`, or the millisecond after the
 * version it read when `now` is not later than that (two writes in one millisecond, a clock that
 * stands still or is behind). The stale guard compares versions for equality, so successive
 * writes must not come back to one. `now` when there is no version, or one that is no date.
 */
export function newVersion(now: string, state: EntryState): string {
  const read = Date.parse(readVersion(state) ?? '')
  return Number.isNaN(read) || Date.parse(now) > read ? now : new Date(read + 1).toISOString()
}

/**
 * Run the batch of an action on an entry read as `state`, failing with `stale_entry` if any
 * write landed on the entry since that read.
 */
function commitGuarded(
  ctx: RepoInternals,
  col: ResolvedCollection,
  state: EntryState,
  stmts: D1PreparedStatement[],
  next: EntryState,
  docs: EntryDocuments,
  event: ContentEvent,
): Promise<void> {
  const read = readVersion(state)
  const guarded = [ctx.staleGuard(col, state.id, read), ...stmts]
  return ctx.commit(col, guarded, state, next, docs, event, read)
}

async function loadExisting(
  ctx: RepoInternals,
  col: ResolvedCollection,
  id: string,
  live: boolean,
): Promise<EntryState> {
  if (col.singleton && id !== '_') throw new RepoError('not_found', 'Entry not found')
  const state = await ctx.loadState(col, id, { live })
  if (state.liveMain === null && state.draftMain === null) {
    throw new RepoError('not_found', 'Entry not found')
  }
  return state
}

/**
 * Holds while the draft main row is still as `state` read it. Every save rewrites that row, so
 * this is false once a save has landed since the read. Statements using it must come before the
 * batch's own changes to that row.
 */
function draftUnchanged(col: ResolvedCollection, state: EntryState): SqlCondition {
  return {
    sql: `(SELECT updated_at FROM ${col.tables.draftMain} WHERE id = ?) IS ?`,
    params: [state.id, str(state.draftMain?.updated_at)],
  }
}

/** Deletes the rows of `table` of the entry once its draft main row is gone. */
function deleteDraftRelation(col: ResolvedCollection, db: D1Database, table: string, id: string) {
  return db
    .prepare(
      `DELETE FROM ${table} WHERE entry_id = ? AND NOT EXISTS (SELECT 1 FROM ${col.tables.draftMain} WHERE id = ?)`,
    )
    .bind(id, id)
}

/**
 * Delete both FTS versions of the entry and re-index them from `next` (its documents: `docs`). The
 * draft version is only rebuilt while no save has landed since `state` was read (such a save
 * indexed its own draft), so these statements go first in the batch.
 */
function ftsRebuild(
  ctx: RepoInternals,
  col: ResolvedCollection,
  state: EntryState,
  next: EntryState,
  docs: EntryDocuments,
): D1PreparedStatement[] {
  // Draft rows index the draft overlay, and only while a draft exists.
  const draft = next.draftMain !== null ? docs.draft : null
  return [
    ...ctx.ftsStatements(col, state, next, docs.live, 'live'),
    ...ctx.ftsStatements(col, state, next, draft, 'draft', draftUnchanged(col, state)),
  ]
}

function validateForPublish(
  col: ResolvedCollection,
  doc: EntryDocument,
  locales: string[],
): FieldError[] {
  const shared = pickFields(col.fields, [...col.sharedFields, ...Object.keys(col.tables.relations)])
  const localized = pickFields(col.fields, col.localizedFields)
  const errors = validateFields(shared, doc.data, { enforceRequired: true, pathPrefix: 'data.' })
  for (const locale of locales) {
    errors.push(
      ...validateFields(localized, doc.locales[locale] ?? {}, {
        enforceRequired: true,
        pathPrefix: `locales.${locale}.`,
      }),
    )
  }
  for (const error of missingSlugs(col, doc, locales)) {
    if (!errors.some((e) => e.path === error.path)) errors.push(error)
  }
  return errors
}

/** A published entry of a collection with an item route needs its slug, or it has no URL. */
function missingSlugs(
  col: ResolvedCollection,
  doc: EntryDocument,
  locales: string[],
): FieldError[] {
  const slug = col.slugField
  if (slug === null || col.routes.item === undefined) return []
  if (!col.localizedFields.includes(slug)) {
    return isBlank(doc.data[slug]) ? [{ path: `data.${slug}`, code: 'required' }] : []
  }
  return locales
    .filter((l) => isBlank(doc.locales[l]?.[slug]))
    .map((l) => ({ path: `locales.${l}.${slug}`, code: 'required' }))
}

/**
 * Promote the drafts of `locales` (`'all'`: every locale with a row) and the shared fields. In a
 * collection without localized fields, `locales` only has to name configured locales: every
 * draft row is published. A write that landed on the entry since it was read fails the publish
 * with `stale_entry`. With nothing to publish, returns the document as is.
 */
export async function publishEntry(
  ctx: RepoInternals,
  collection: string,
  id: string,
  locales: string[] | 'all',
  actor: string | null,
  opts: WriteOptions = {},
): Promise<EntryDocument> {
  // One read batch: the entry, for the stale check, its current paths and the purge state.
  const { col, state } = await loadDraftable(ctx, collection, id, 'publish', true)
  const current = ctx.toDocument(col, state) as EntryDocument
  checkExpectedUpdatedAt(current, opts.expectedUpdatedAt)
  const present = Object.keys(current.locales)
  const listed = sorted(locales === 'all' ? present : locales)
  if (listed.length === 0) throw badRequest('No locales to publish')
  const localized = col.localizedFields.length > 0
  for (const locale of listed) {
    if (!localized && !ctx.locales.includes(locale)) throw badRequest(`Unknown locale "${locale}"`)
    if (localized && !Object.hasOwn(current.locales, locale)) {
      throw badRequest(`Locale "${locale}" has nothing to publish`)
    }
  }
  const toPublish = localized
    ? listed.filter((l) => state.draftLocales[l] !== undefined)
    : sorted(Object.keys(state.draftLocales))
  if (state.draftMain === null && toPublish.length === 0) return current
  const errors = validateForPublish(col, current, localized ? listed : present)
  if (errors.length > 0) throw new RepoError('validation_failed', 'Invalid entry', errors)

  const { db } = ctx
  const now = newVersion(ctx.now(), state)
  const t = col.tables
  const draftMainTable = t.draftMain as string
  const draftLocalesTable = t.draftLocales as string
  const remaining = Object.keys(state.draftLocales).filter((l) => !toPublish.includes(l))
  const next: EntryState = { ...state }
  const writes: D1PreparedStatement[] = []

  if (state.draftMain !== null) {
    const read = { sql: 'id = ? AND updated_at = ?', params: [id, str(state.draftMain.updated_at)] }
    const promoted: Values = {
      ...omit(state.draftMain, REVIEW_COLUMNS),
      updated_at: now,
      updated_by: actor,
      // The first publish time, kept by the draft while the entry was offline.
      published_at: (state.liveMain?.published_at ??
        state.draftMain.published_at ??
        now) as DbValue,
    }
    next.liveMain = promoted
    writes.push(upsertRow(db, t.main, ['id'], promoted))
    next.liveRelations = { ...state.draftRelations }
    for (const [field, r] of Object.entries(t.relations)) {
      writes.push(...replaceRelation(db, r.live, id, state.draftRelations[field] ?? []))
    }
    if (remaining.length > 0) {
      // Other locales are still drafts: the draft main row stays, now equal to the live one.
      next.draftMain = { ...promoted, review_requested_at: null, review_requested_by: null }
      writes.push(updateRows(db, draftMainTable, omit(next.draftMain, ['id']), read))
    } else {
      next.draftMain = null
      next.draftRelations = {}
      writes.push(
        db.prepare(`DELETE FROM ${draftMainTable} WHERE ${read.sql}`).bind(...read.params),
      )
      for (const r of Object.values(t.relations)) {
        writes.push(deleteDraftRelation(col, db, r.draft, id))
      }
    }
  } else {
    // Draft locale rows alone (left by a write race of an earlier version): the live main row
    // carries the entry's version, so it moves with them.
    const version = { updated_at: now, updated_by: actor }
    next.liveMain = { ...(state.liveMain as Row), ...version }
    writes.push(updateRows(db, t.main, version, { sql: 'id = ?', params: [id] }))
  }

  next.liveLocales = { ...state.liveLocales }
  // Every live locale row carries the live main row's sort columns.
  const copies = liveLocaleCopies(col, next.liveMain)
  for (const locale of toPublish) {
    const draft = state.draftLocales[locale] as Values
    const row = { ...draft, updated_at: now, published_at: now, ...copies }
    next.liveLocales[locale] = row
    writes.push(
      upsertRow(db, t.locales, LOCALE_KEY, row),
      db
        .prepare(
          `DELETE FROM ${draftLocalesTable} WHERE entry_id = ? AND locale = ? AND updated_at = ?`,
        )
        .bind(id, locale, draft.updated_at ?? null),
    )
  }
  next.draftLocales = without(state.draftLocales, toPublish)
  // A first publish time set now (an entry stored without one) reaches the other live rows,
  // and so do copies a row is missing.
  writes.push(...syncLocaleCopies(db, col, state, next, toPublish))

  const docs = ctx.toDocuments(col, next)
  const stmts = [...ftsRebuild(ctx, col, state, next, docs), ...writes]
  await commitGuarded(ctx, col, state, stmts, next, docs, {
    type: 'entry.afterPublish',
    collection: col.name,
    id,
    locales: listed,
    actor,
  })
  return docs.draft as EntryDocument
}

/**
 * Take `locales` offline, keeping their content as drafts. A write that landed on the entry since
 * it was read fails the unpublish with `stale_entry`. The draft main row, new or not, gets a new
 * `updated_at`: the unpublish may add draft locale rows beside it, which a write that read the
 * entry before must not miss. Once no locale is live, that row keeps the first publish time.
 */
export async function unpublishEntry(
  ctx: RepoInternals,
  collection: string,
  id: string,
  locales: string[] | 'all',
  actor: string | null,
  opts: WriteOptions = {},
): Promise<EntryDocument | null> {
  const { col, state } = await loadDraftable(ctx, collection, id, 'unpublish', true)
  checkExpectedUpdatedAt(ctx.toDocument(col, state) as EntryDocument, opts.expectedUpdatedAt)
  const listed = sorted(locales === 'all' ? Object.keys(state.liveLocales) : locales)
  if (listed.length === 0) throw badRequest('No published locales to unpublish')
  for (const locale of listed) {
    if (state.liveLocales[locale] === undefined) {
      throw badRequest(`Locale "${locale}" is not published`)
    }
  }

  const { db } = ctx
  const now = newVersion(ctx.now(), state)
  const t = col.tables
  const draftMainTable = t.draftMain as string
  const next: EntryState = { ...state, draftLocales: { ...state.draftLocales } }
  const writes: D1PreparedStatement[] = []
  const goesOffline = listed.length === Object.keys(state.liveLocales).length

  // The unpublished content moves into the draft, so a draft main row must exist.
  // An entry always has a live main row while it has live locales.
  if (state.draftMain === null) {
    next.draftMain = {
      ...(state.liveMain as Row),
      updated_at: now,
      updated_by: actor,
      review_requested_at: null,
      review_requested_by: null,
    }
    // Before the draft main row is added: copied only if no save created a draft meanwhile.
    const noDraft = {
      sql: `NOT EXISTS (SELECT 1 FROM ${draftMainTable} WHERE id = ?)`,
      params: [id],
    }
    next.draftRelations = { ...state.liveRelations }
    for (const [field, r] of Object.entries(t.relations)) {
      writes.push(...replaceRelation(db, r.draft, id, state.liveRelations[field] ?? [], noDraft))
    }
    writes.push(insertRowIfAbsent(db, draftMainTable, next.draftMain as Values))
  } else {
    const changed: Values = { updated_at: now, updated_by: actor }
    if (goesOffline) {
      changed.published_at = (state.draftMain.published_at ??
        state.liveMain?.published_at ??
        null) as DbValue
    }
    next.draftMain = { ...state.draftMain, ...changed }
    writes.push(updateRows(db, draftMainTable, changed, { sql: 'id = ?', params: [id] }))
  }

  for (const locale of listed) {
    if (state.draftLocales[locale] === undefined) {
      // The draft table has no publish time and no copied sort columns.
      const live = state.liveLocales[locale] as Row
      const row = { ...omit(live, ['published_at', ...LOCALE_SORT_COPY_COLUMNS]), updated_at: now }
      next.draftLocales[locale] = row
      writes.push(insertRowIfAbsent(db, t.draftLocales as string, row))
    }
    writes.push(
      db.prepare(`DELETE FROM ${t.locales} WHERE entry_id = ? AND locale = ?`).bind(id, locale),
    )
  }
  next.liveLocales = without(state.liveLocales, listed)
  if (!goesOffline) writes.push(...syncLocaleCopies(db, col, state, next, listed))

  if (goesOffline) {
    next.liveMain = null
    next.liveRelations = {}
    writes.push(db.prepare(`DELETE FROM ${t.main} WHERE id = ?`).bind(id))
    for (const r of Object.values(t.relations)) writes.push(...replaceRelation(db, r.live, id, []))
  }

  const docs = ctx.toDocuments(col, next)
  const stmts = [...ftsRebuild(ctx, col, state, next, docs), ...writes]
  await commitGuarded(ctx, col, state, stmts, next, docs, {
    type: 'entry.afterUnpublish',
    collection: col.name,
    id,
    locales: listed,
    actor,
  })
  return docs.draft
}

/**
 * Drop every draft row of a published entry (main, locales, relations), so it reads as its live
 * version again. Emits `entry.afterSave` with the discarded locales. A write that landed on the
 * entry since it was read fails the discard with `stale_entry`. `bad_request` with
 * `reason: 'never_published'` for an entry without a live version.
 */
export async function discardEntryDraft(
  ctx: RepoInternals,
  collection: string,
  id: string,
  actor: string | null,
  opts: WriteOptions = {},
): Promise<EntryDocument> {
  const { col, state } = await loadDraftable(ctx, collection, id, 'discard')
  const current = ctx.toDocument(col, state) as EntryDocument
  checkExpectedUpdatedAt(current, opts.expectedUpdatedAt)
  if (state.liveMain === null) {
    throw new RepoError('bad_request', 'The entry was never published; delete it instead', {
      reason: 'never_published',
    })
  }
  const discarded = sorted(Object.keys(state.draftLocales))
  if (state.draftMain === null && discarded.length === 0) return current

  const { db } = ctx
  const t = col.tables
  const next = liveOnly(state)
  const writes: D1PreparedStatement[] = []
  if (state.draftMain !== null) {
    writes.push(
      db
        .prepare(`DELETE FROM ${t.draftMain} WHERE id = ? AND updated_at = ?`)
        .bind(id, str(state.draftMain.updated_at)),
    )
  }
  for (const r of Object.values(t.relations)) writes.push(deleteDraftRelation(col, db, r.draft, id))
  for (const locale of discarded) {
    writes.push(
      db
        .prepare(
          `DELETE FROM ${t.draftLocales} WHERE entry_id = ? AND locale = ? AND updated_at = ?`,
        )
        .bind(id, locale, str(state.draftLocales[locale]?.updated_at)),
    )
  }

  const docs = ctx.toDocuments(col, next)
  const stmts = [...ftsRebuild(ctx, col, state, next, docs), ...writes]
  await commitGuarded(ctx, col, state, stmts, next, docs, {
    type: 'entry.afterSave',
    collection: col.name,
    id,
    locales: discarded,
    actor,
  })
  return docs.draft as EntryDocument
}

export async function requestEntryReview(
  ctx: RepoInternals,
  collection: string,
  id: string,
  actor: string | null,
): Promise<EntryDocument> {
  const { col, state } = await loadDraftable(ctx, collection, id, 'review')
  if (state.draftMain === null) throw badRequest('The entry has no draft to review')
  const now = ctx.now()
  const review = { review_requested_at: now, review_requested_by: actor }
  const next: EntryState = { ...state, draftMain: { ...state.draftMain, ...review } }
  const locales = sorted(Object.keys(state.draftLocales))
  const stmt = updateRows(ctx.db, col.tables.draftMain as string, review, {
    sql: 'id = ?',
    params: [id],
  })
  const event: ContentEvent = {
    type: 'entry.reviewRequested',
    collection: col.name,
    id,
    locales,
    actor,
  }
  // No stale guard: a save that landed since the read is reviewed too, unless it changed what
  // the entry counts as (the counters move from the state read here).
  const docs = ctx.toDocuments(col, next)
  await ctx.commit(col, [stmt], state, next, docs, event, readVersion(state))
  return docs.draft as EntryDocument
}

/** Delete every row of the entry; a write that landed since it was read fails with `stale_entry`. */
export async function deleteEntry(
  ctx: RepoInternals,
  collection: string,
  id: string,
  actor: string | null,
  opts: WriteOptions = {},
): Promise<void> {
  const col = ctx.collection(collection)
  if (col.singleton) throw badRequest(`"${col.name}" is a singleton and cannot be deleted`)
  const state = await loadExisting(ctx, col, id, true)
  checkExpectedUpdatedAt(ctx.toDocument(col, state) as EntryDocument, opts.expectedUpdatedAt)

  const t = col.tables
  const byId = [t.main, t.draftMain]
  const byEntry = [t.locales, t.draftLocales]
  for (const r of Object.values(t.relations)) byEntry.push(r.live, col.drafts ? r.draft : null)
  const del = (table: string | null, key: string) =>
    table === null ? [] : [ctx.db.prepare(`DELETE FROM ${table} WHERE ${key} = ?`).bind(id)]
  const fts =
    t.fts === null ? [] : [deleteFtsRows(ctx.db, t.fts, id, ftsRowIds(state, ctx.locales))]
  const stmts = [
    ...byId.flatMap((table) => del(table, 'id')),
    ...byEntry.flatMap((table) => del(table, 'entry_id')),
    ...fts,
  ]
  const locales = sorted([...Object.keys(state.liveLocales), ...Object.keys(state.draftLocales)])
  // Its paths go offline in the same batch.
  const gone: EntryState = { ...emptyState(id), ...(state.paths ? { paths: state.paths } : {}) }
  const docs: EntryDocuments = { live: null, draft: null }
  await commitGuarded(ctx, col, state, stmts, gone, docs, {
    type: 'entry.afterDelete',
    collection: col.name,
    id,
    locales,
    actor,
  })
}
