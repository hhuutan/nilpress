import type { FieldError } from '../fields/types'
import { validateFields } from '../fields/validate'
import { ftsRowIds } from './fts'
import type { ResolvedCollection } from './resolve'
import { type DbValue, type EntryState, emptyState, liveOnly, pickFields, type Row } from './rows'
import { insertRowIfAbsent, replaceRelation, type SqlCondition, updateRows, upsertRow } from './sql'
import {
  type ContentEvent,
  checkExpectedUpdatedAt,
  type EntryDocument,
  RepoError,
  type WriteOptions,
} from './types'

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
  /** The FTS statements of version `v`; with `when`, they only act while it holds. */
  ftsStatements(
    col: ResolvedCollection,
    state: EntryState,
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
   * write). With `read`, a failed `staleGuard` becomes `stale_entry` with the values that won.
   */
  commit(
    col: ResolvedCollection,
    stmts: D1PreparedStatement[],
    next: EntryState,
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
const readVersion = (state: EntryState): string | null =>
  str((state.draftMain ?? state.liveMain)?.updated_at)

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
  event: ContentEvent,
): Promise<void> {
  const read = readVersion(state)
  return ctx.commit(col, [ctx.staleGuard(col, state.id, read), ...stmts], next, event, read)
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
 * Delete both FTS versions of the entry and re-index them from `next`. The draft version is only
 * rebuilt while no save has landed since `state` was read (such a save indexed its own draft),
 * so these statements go first in the batch.
 */
function ftsRebuild(
  ctx: RepoInternals,
  col: ResolvedCollection,
  state: EntryState,
  next: EntryState,
): D1PreparedStatement[] {
  // Draft rows index the draft overlay, and only while a draft exists.
  const draftView = next.draftMain !== null ? next : emptyState(next.id)
  return [
    ...ctx.ftsStatements(col, liveOnly(next), 'live'),
    ...ctx.ftsStatements(col, draftView, 'draft', draftUnchanged(col, state)),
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
  const now = ctx.now()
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
  }

  next.liveLocales = { ...state.liveLocales }
  for (const locale of toPublish) {
    const draft = state.draftLocales[locale] as Values
    const row = { ...draft, updated_at: now, published_at: now }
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

  await commitGuarded(ctx, col, state, [...ftsRebuild(ctx, col, state, next), ...writes], next, {
    type: 'entry.afterPublish',
    collection: col.name,
    id,
    locales: listed,
    actor,
  })
  return ctx.toDocument(col, next) as EntryDocument
}

/**
 * Take `locales` offline, keeping their content as drafts. A write that landed on the entry since
 * it was read fails the unpublish with `stale_entry`. Once no locale is live, the draft main row
 * keeps the first publish time.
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
  const now = ctx.now()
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
  } else if (goesOffline) {
    const publishedAt = (state.liveMain?.published_at ?? null) as DbValue
    next.draftMain = {
      ...state.draftMain,
      published_at: state.draftMain.published_at ?? publishedAt,
    }
    writes.push(
      db
        .prepare(
          `UPDATE ${draftMainTable} SET published_at = COALESCE(published_at, ?) WHERE id = ?`,
        )
        .bind(publishedAt, id),
    )
  }

  for (const locale of listed) {
    if (state.draftLocales[locale] === undefined) {
      const row = { ...omit(state.liveLocales[locale] as Row, ['published_at']), updated_at: now }
      next.draftLocales[locale] = row
      writes.push(insertRowIfAbsent(db, t.draftLocales as string, row))
    }
    writes.push(
      db.prepare(`DELETE FROM ${t.locales} WHERE entry_id = ? AND locale = ?`).bind(id, locale),
    )
  }
  next.liveLocales = without(state.liveLocales, listed)

  if (goesOffline) {
    next.liveMain = null
    next.liveRelations = {}
    writes.push(db.prepare(`DELETE FROM ${t.main} WHERE id = ?`).bind(id))
    for (const r of Object.values(t.relations)) writes.push(...replaceRelation(db, r.live, id, []))
  }

  await commitGuarded(ctx, col, state, [...ftsRebuild(ctx, col, state, next), ...writes], next, {
    type: 'entry.afterUnpublish',
    collection: col.name,
    id,
    locales: listed,
    actor,
  })
  return ctx.toDocument(col, next)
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

  await commitGuarded(ctx, col, state, [...ftsRebuild(ctx, col, state, next), ...writes], next, {
    type: 'entry.afterSave',
    collection: col.name,
    id,
    locales: discarded,
    actor,
  })
  return ctx.toDocument(col, next) as EntryDocument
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
  await ctx.commit(col, [stmt], next, {
    type: 'entry.reviewRequested',
    collection: col.name,
    id,
    locales,
    actor,
  })
  return ctx.toDocument(col, next) as EntryDocument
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
    t.fts === null
      ? []
      : [
          ctx.db
            .prepare(`DELETE FROM ${t.fts} WHERE rowid IN (SELECT value FROM json_each(?))`)
            .bind(JSON.stringify(ftsRowIds(id, ctx.locales))),
        ]
  const stmts = [
    ...byId.flatMap((table) => del(table, 'id')),
    ...byEntry.flatMap((table) => del(table, 'entry_id')),
    ...fts,
  ]
  const locales = sorted([...Object.keys(state.liveLocales), ...Object.keys(state.draftLocales)])
  // Its paths go offline in the same batch.
  const gone: EntryState = { ...emptyState(id), ...(state.paths ? { paths: state.paths } : {}) }
  await commitGuarded(ctx, col, state, stmts, gone, {
    type: 'entry.afterDelete',
    collection: col.name,
    id,
    locales,
    actor,
  })
}
