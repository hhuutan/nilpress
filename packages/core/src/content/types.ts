export type EntryInput = {
  data?: Record<string, unknown>
  locales?: Record<string, Record<string, unknown>>
  expectedUpdatedAt?: string
}

export type LocaleStatus = 'draft' | 'published' | 'changed'

/**
 * An entry as stored: draft overlaid on live. richText values are `{ doc, html }`;
 * many-relations are `string[]` ordered by position.
 */
export type EntryDocument = {
  id: string
  collection: string
  createdAt: string
  updatedAt: string
  createdBy: string | null
  updatedBy: string | null
  publishedAt: string | null
  data: Record<string, unknown>
  locales: Record<string, Record<string, unknown>>
  status: Record<string, LocaleStatus>
  /**
   * The shared fields (many-relations included) whose draft value differs from the live one,
   * in field order; empty when the entry was never published or has no draft.
   */
  sharedChangedFields: string[]
  /** `sharedChangedFields` is not empty. */
  sharedChanged: boolean
  /** Per locale with a row: when it was last published and when its draft was last saved. */
  localeDates: Record<string, LocaleDates>
  /** The live version's last write (its publish, in a collection with drafts); `null` if none. */
  lastPublish: { at: string; by: string | null } | null
  reviewRequestedAt: string | null
  reviewRequestedBy: string | null
}

export type LocaleDates = { publishedAt: string | null; draftUpdatedAt: string | null }

/** One entry in an admin list: draft overlaid on live, as the list and dashboard show it. */
export type EntrySummary = {
  id: string
  collection: string
  /** From the default locale, else the first configured locale with a row. */
  title: string | null
  slug: string | null
  /** The shared scalar fields (text, number, boolean, select, slug, date, datetime, relation). */
  shared: Record<string, unknown>
  /** The locales with a row; a locale left out is empty. */
  status: Record<string, LocaleStatus>
  sharedChanged: boolean
  updatedAt: string
  updatedBy: string | null
  reviewRequestedAt: string | null
  reviewRequestedBy: string | null
}

/** A new submission as the dashboard lists it. */
export type DashboardSubmission = {
  id: string
  createdAt: string
  /** The first two text or select values (the phone field aside), joined by " · ". */
  preview: string
  phone: string | null
  attachments: number
}

/**
 * What needs the signed-in user today (`GET /api/v1/admin/dashboard`). A block is `null` when
 * the caller lacks its permission.
 */
export type AdminDashboard = {
  /** The forms the caller can read: the newest 5 submissions in the initial status. */
  submissions:
    | { form: string; initialStatus: string; total: number; items: DashboardSubmission[] }[]
    | null
  /** Review requests in the collections the caller can publish (the newest 5). */
  reviews: { total: number; items: EntrySummary[] } | null
  /** The caller's own review requests, where they cannot publish. */
  sentForReview: { items: EntrySummary[] } | null
  /**
   * Entries with a draft, in the collections the caller can update; only their own edits where
   * they cannot publish.
   */
  notLive: { items: EntrySummary[] } | null
  /** The newest 8 edits in the collections the caller can update or publish. */
  recent: { items: EntrySummary[] } | null
  /** Some collections were left out to stay within the query budget. */
  truncated: boolean
}

/** One locale of an entry as a reader sees it: shared and localized fields merged. */
export type EntryView = {
  id: string
  /** The locale the localized fields come from (the default locale after a fallback). */
  locale: string
  updatedAt: string
  /** When the entry was first published; `null` if it never was. */
  publishedAt: string | null
  fields: Record<string, unknown>
}

export type ListQuery = {
  locale: string
  version: 'live' | 'draft'
  where?: Record<string, string | number | boolean | null>
  sort?: string
  limit?: number
  offset?: number
  q?: string
  /** Only these entries (at most 100), in this order; unknown ids are left out. */
  ids?: string[]
  /** `false` skips counting: the total is then `null`. */
  count?: boolean
  /**
   * With `count: false`: read one entry past the page, so that `hasNext` tells whether a next
   * page exists without counting every match.
   */
  peek?: boolean
  /**
   * A cursor (`ListPage.next` of a page of the same query): the entries after the cursor's in
   * the query's sort. The page is read from the cursor on (through the index of the sort, where
   * it has one), where an offset reads every entry it skips. Not with `ids` or an `offset` other
   * than 0, and only with the sort it was made in. A cursor without its key (too long with it)
   * needs its entry still in the list.
   */
  after?: string
  /**
   * How a search (`q`) may be cut in a language that falls back to the default one, so that what
   * it reads is bounded: it looks at the newest matches of the default language only (as many as
   * the page needs and 100 more), since most of them may be of entries that have the requested one.
   * - `cursor`: the page then ends where it stopped looking, perhaps with fewer entries than
   *   `limit` or none, with `hasNext` true and `next` to go on from there: following `next` finds
   *   every match, in order.
   * - `page`: the page keeps every match it found, and `hasNext` is true. It may have gaps: an entry
   *   of the requested language can be older than a match of the default one that was not looked at.
   * Unset, a search is never cut. No other search is, whatever this says.
   */
  search?: 'cursor' | 'page'
}

/** The numbers behind the admin quick view of a collection (draft overlaid on live). */
export type CollectionCounts = {
  /** Entries. */
  total: number
  /** Entries with a draft main row (the admin list's `status=unpublished`). */
  notLive: number
  /** Entries with a review request. */
  inReview: number
  /** Live entries without a draft (the admin list's `status=published`). */
  published: number
  /** Per configured locale, entries with no row in it (localized collections; else `{}`). */
  missing: Record<string, number>
}

/** An admin list (`locale=*`): every entry, draft overlaid on live, in any locale. */
export type SummaryQuery = {
  /** Only entries with a row in this locale. */
  hasLocale?: string
  /**
   * `unpublished`: a draft row exists (in `hasLocale` when given); `published`: live, without
   * a draft (in `hasLocale` when given).
   */
  status?: 'unpublished' | 'published'
  /** `requested`: only entries waiting for review. */
  review?: 'requested'
  /** Only entries with no row in this locale. */
  missingLocale?: string
  q?: string
  ids?: string[]
  where?: Record<string, string | number | boolean | null>
  sort?: string
  limit?: number
  offset?: number
  count?: boolean
}

interface ContentEventBase {
  collection: string
  id: string
  locales: string[]
  actor: string | null
}

/** What a content write emits after its batch has committed. */
export type ContentEvent =
  | (ContentEventBase & {
      type: 'entry.afterSave'
      /** The field names the save was given (data and every locale, after `beforeSave`), sorted. */
      fields?: string[]
    })
  | (ContentEventBase & { type: 'entry.reviewRequested' })
  | (ContentEventBase & { type: 'entry.afterPublish' })
  | (ContentEventBase & { type: 'entry.afterUnpublish' })
  | (ContentEventBase & { type: 'entry.afterDelete' })

/** Options of the writes that act on an entry as the caller last read it. */
export type WriteOptions = {
  /** The `updatedAt` the caller read; another value now fails with `stale_entry`. */
  expectedUpdatedAt?: string
}

export type RepoErrorCode =
  | 'not_found'
  | 'validation_failed'
  | 'conflict'
  | 'slug_taken'
  | 'bad_request'

export class RepoError extends Error {
  readonly code: RepoErrorCode
  readonly details?: unknown
  constructor(code: RepoErrorCode, message: string, details?: unknown) {
    super(message)
    this.name = 'RepoError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/** `conflict` with `reason: 'stale_entry'`: the entry changed since the caller read it. */
export function staleEntry(current: { updatedAt: string; updatedBy: string | null }): RepoError {
  return new RepoError('conflict', 'The entry was modified by someone else', {
    reason: 'stale_entry',
    updatedAt: current.updatedAt,
    updatedBy: current.updatedBy,
  })
}

/** Throws `stale_entry` when `expected` is given and is not the entry's `updatedAt`. */
export function checkExpectedUpdatedAt(current: EntryDocument, expected: string | undefined): void {
  if (expected !== undefined && expected !== current.updatedAt) throw staleEntry(current)
}
