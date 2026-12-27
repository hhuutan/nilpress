import { type ScanReason, scanReasons } from '../content/indexed'
import type { ContentRepo } from '../content/repo'
import {
  type LiveLocaleRow,
  MAX_VIEW_IDS,
  relatedViewIsWhole,
  type Summary,
  type ViewRef,
} from '../content/repo-read'
import type { ResolvedCollection, ResolvedConfig } from '../content/resolve'
import type { EntryView, ListQuery } from '../content/types'
import { MediaResolver, resolveViewMedia } from '../media/resolver'
import {
  type LoadedList,
  listKey,
  liveKey,
  loaderListQuery,
  type PageReads,
  viewKey,
} from './read-plan'
import type { MediaRef } from './theme'

let warnedRelations = false

/** Whether `warnRelationsCut` has logged in this isolate. */
export const relationsCutWarned = (): boolean => warnedRelations

/**
 * Makes `warnRelationsCut` log again on its next cut. For the startup warm-up, whose made-up
 * pages must not use up the isolate's one warning.
 */
export function forgetRelationsCutWarning(): void {
  warnedRelations = false
}

/** Logs once per isolate: a page had more related entries than `limits.relationsPerPage`. */
function warnRelationsCut(limit: number): void {
  if (warnedRelations) return
  warnedRelations = true
  console.warn(
    `Nilpress: a page has more than ${limit} related entries; the rest are not rendered (limits.relationsPerPage)`,
  )
}

/** The collections and reasons `warnThemeScan` has logged in this isolate. */
const warnedScans = new Set<string>()

function scanText(reason: ScanReason): string {
  switch (reason.kind) {
    case 'filter':
      return `filters on "${reason.field}", which is not filterable`
    case 'sort':
      return `sorts by "${reason.sort}", which has no index`
    case 'combination':
      return 'combines filters, or a filter with a sort other than -created_at'
    case 'count':
      return 'counts every entry (count: true)'
    case 'search':
      return `combines a search (q) with ${reason.with === 'filter' ? 'a filter' : reason.with === 'ids' ? 'ids' : 'a sort other than created_at'}`
    case 'offset':
      return `skips more than ${reason.max} entries (offset)`
  }
}

/** Logs once per collection and reasons per isolate: a theme read may scan its collection. */
function warnThemeScan(collection: string, reasons: ScanReason[]): void {
  const why = reasons.map(scanText).join('; ')
  const key = `${collection}\n${why}`
  if (warnedScans.has(key)) return
  warnedScans.add(key)
  console.warn(
    `Nilpress (dev): a theme read of "${collection}" ${why}: its cost grows with the collection (see docs/themes.md#what-a-read-costs)`,
  )
}

/**
 * Cuts the relations of `views` to `limit` per entry, in field order (the fields of the
 * collection as declared, each in its own order): a `many` relation keeps its first ids, a
 * single one past the limit becomes `null`. A single relation counts one, as in the page's
 * planned reads (`relationTargets`), so the page never renders a target it did not read. The
 * stored content is untouched: it only renders in full on the paid plan.
 */
function capRelations(col: ResolvedCollection, views: EntryView[], limit: number): EntryView[] {
  const names = Object.entries(col.fields)
    .filter(([, def]) => def.kind === 'relation')
    .map(([name]) => name)
  if (names.length === 0) return views
  let cut = false
  const out = views.map((view) => {
    let left = limit
    let fields: Record<string, unknown> | undefined
    for (const name of names) {
      const value = view.fields[name]
      if (Array.isArray(value)) {
        if (value.length > left) {
          fields ??= { ...view.fields }
          fields[name] = value.slice(0, left)
          cut = true
        }
        left -= Math.min(value.length, left)
      } else if (typeof value === 'string') {
        if (left === 0) {
          fields ??= { ...view.fields }
          fields[name] = null
          cut = true
        } else left--
      }
    }
    return fields === undefined ? view : { ...view, fields }
  })
  if (cut) warnRelationsCut(limit)
  return out
}

/**
 * A list query of a loader: the version is the loader's, the locale defaults to its own. A list
 * without its total reads one entry past the page, so it always knows `hasNext`. A theme pages
 * by number (`offset`), not by cursor (`after`, an API parameter).
 */
export type LoaderListQuery = Omit<
  ListQuery,
  'locale' | 'version' | 'peek' | 'after' | 'search'
> & {
  locale?: string
}

/**
 * Reads content for one render, and records a cache tag for everything it reads:
 * `c:<collection>` for lists (and for entries that were not found, so a later publish reaches
 * the page), `e:<collection>:<id>` for entries, `s:<name>` for singletons. A collection (or
 * singleton) is read in its draft version when `draftFor` returns true for it, live otherwise.
 *
 * Views come with their media resolved: `image` fields hold a `MediaRef` (or `null`), `images`
 * a `MediaRef[]`, `file` a `MediaFile` (or `null`), at any group depth; the images of rich-text
 * fields are resolved into `media`, which `ctx.richText` expands them from. Pages carry no
 * per-media tags: a media change purges the pages of the entries that use it.
 *
 * `getMany` gives related views: the fields of an entry but its rich text and relations. `get`,
 * `list` and `singleton` give whole views. `summaries`, the lists a page shows on its own (a
 * list route's items, search results, the feed), gives summaries (`summaryFields`).
 *
 * A loader seeded with a page's planned reads (`seed`) answers the calls those reads match
 * without D1, and records the same tags.
 *
 * With `dev` (development mode), a `list` or `summaries` call that may read rows in proportion
 * to the size of its collection (`scanReasons`) is warned about; it is never refused.
 */
export class DataLoader {
  /** The locale reads use when none is given: the render locale. */
  readonly locale: string
  private readonly repo: ContentRepo
  readonly config: ResolvedConfig
  private readonly draftFor: (collection: string) => boolean
  private readonly host: string
  private readonly dev: boolean
  private readonly recorded = new Set<string>()
  private readonly resolver: MediaResolver
  private readonly views = new Map<string, EntryView | null>()
  private readonly related = new Map<string, EntryView | null>()
  private readonly lists = new Map<string, LoadedList>()
  private readonly live = new Map<string, Map<string, LiveLocaleRow>>()

  constructor(
    repo: ContentRepo,
    config: ResolvedConfig,
    draftFor: (collection: string) => boolean,
    host: string,
    locale: string = config.locales.default,
    options: { dev?: boolean | undefined } = {},
  ) {
    this.repo = repo
    this.config = config
    this.draftFor = draftFor
    this.host = host
    this.dev = options.dev === true
    this.locale = locale
    this.resolver = new MediaResolver(repo.db, config, locale)
  }

  /**
   * Serve `reads` (what `runPagePlan` read) to the calls they match: `get`, `getMany`,
   * `singleton`, `list`, `summaries` and `liveLocaleRows` with the same collection, arguments,
   * locale and version answer from them without D1. Their media are looked up already.
   */
  seed(reads: PageReads): void {
    for (const [key, view] of reads.views) this.views.set(key, view)
    for (const [key, view] of reads.related) this.related.set(key, view)
    for (const [key, page] of reads.lists) this.lists.set(key, page)
    for (const [key, rows] of reads.liveLocaleRows) this.live.set(key, rows)
    this.resolver.seed(reads.media)
  }

  /** Every image resolved so far (fields and rich text), by media id. */
  get media(): ReadonlyMap<string, MediaRef> {
    return this.resolver.refs
  }

  /**
   * A page of views, and whether entries follow it (`hasNext`). With `count: false` the total
   * is not counted and is `null`: one entry past the page is read instead.
   */
  list(
    collection: string,
    query: LoaderListQuery & { count: false },
  ): Promise<{ items: EntryView[]; total: null; hasNext: boolean }>
  list(
    collection: string,
    query?: LoaderListQuery & { count?: true },
  ): Promise<{ items: EntryView[]; total: number; hasNext: boolean }>
  list(collection: string, query?: LoaderListQuery): Promise<LoadedList>
  async list(collection: string, query: LoaderListQuery = {}): Promise<LoadedList> {
    this.record(`c:${collection}`)
    const full = loaderListQuery(query, this.locale, this.versionOf(collection))
    this.checkScan(collection, full)
    const page =
      this.lists.get(listKey(collection, full)) ?? (await this.readList(collection, full))
    return { ...page, items: await this.resolved(collection, page.items) }
  }

  /**
   * `list`, with the entries as summaries (`summaryFields`): related views (no rich text, no
   * relations), and with `described` the documents of their rich-text fields too, for a
   * description. What a page shows of the entries it lists on its own: a list route's items,
   * search results and the feed. Records `c:<collection>`, as `list` does.
   */
  async summaries(
    collection: string,
    query: LoaderListQuery = {},
    summary: Summary = 'related',
  ): Promise<LoadedList> {
    this.record(`c:${collection}`)
    const full = loaderListQuery(query, this.locale, this.versionOf(collection))
    this.checkScan(collection, full)
    const page =
      this.lists.get(listKey(collection, full, summary)) ??
      (await this.readList(collection, full, summary))
    return { ...page, items: await this.resolved(collection, page.items) }
  }

  /** In development, warns about a list that may scan its collection. */
  private checkScan(collection: string, query: ListQuery): void {
    if (!this.dev) return
    const col = this.config.collections.get(collection)
    if (col === undefined) return
    const reasons = scanReasons(col, query)
    if (reasons.length > 0) warnThemeScan(collection, reasons)
  }

  /** A list page read through the repository; the loader's queries always count or peek. */
  private async readList(
    collection: string,
    query: ListQuery,
    summary?: Summary,
  ): Promise<LoadedList> {
    const page = await this.repo.list(collection, query, summary)
    return { items: page.items, total: page.total, hasNext: page.hasNext ?? false }
  }

  async get(collection: string, ref: ViewRef, locale?: string): Promise<EntryView | null> {
    const view = await this.view(collection, ref, locale ?? this.locale)
    this.record(view === null ? `c:${collection}` : `e:${collection}:${view.id}`)
    return view === null ? null : ((await this.resolved(collection, [view]))[0] ?? null)
  }

  /**
   * The related views of the entries `ids` (at most 100), in input order; missing ones are left
   * out. A related view has every field of the entry but its rich text and its relations
   * (`relatedViewsRead`): what a list of related entries shows. `get` reads a whole entry.
   * Records each found entry's tag, and the collection tag when any id was not found.
   */
  async getMany(collection: string, ids: string[], locale?: string): Promise<EntryView[]> {
    const l = locale ?? this.locale
    const version = this.versionOf(collection)
    const keys = [...new Set(ids)].map((id) => viewKey(collection, version, l, { id }))
    const seeded = keys.length <= MAX_VIEW_IDS && keys.every((key) => this.related.has(key))
    const views = seeded
      ? keys.flatMap((key) => this.related.get(key) ?? [])
      : await this.repo.getRelatedViews(collection, ids, l, version)
    const found = new Set(views.map((v) => v.id))
    for (const id of found) this.record(`e:${collection}:${id}`)
    if (ids.some((id) => !found.has(id))) this.record(`c:${collection}`)
    return this.resolved(collection, views)
  }

  /**
   * The live views of entry `id` in each locale published in that locale itself (no fallback),
   * even when the collection is read as draft. Records the entry tag only, since publishing or
   * unpublishing any locale of the entry purges it. Their media are not resolved (fields hold
   * media ids). Reads every locale's whole view, one read per locale: hreflang links read only
   * what they need (`liveLocaleRows`).
   */
  async liveLocales(collection: string, id: string): Promise<Map<string, EntryView>> {
    this.record(`e:${collection}:${id}`)
    const locales = this.config.locales.available
    const views = await Promise.all(
      locales.map((l) => this.repo.getView(collection, { id }, l, 'live')),
    )
    const out = new Map<string, EntryView>()
    locales.forEach((locale, i) => {
      const view = views[i]
      if (view != null && view.locale === locale) out.set(locale, view)
    })
    return out
  }

  /**
   * The live slug and `seo.noindex` of entry `id` in each locale it is published in itself (no
   * fallback), even when the collection is read as draft: what `renderRoute` builds hreflang
   * alternates from. The page plan reads them for the item route's entry in its batch; any
   * other entry costs one read. Records the entry tag only, as `liveLocales` does.
   */
  async liveLocaleRows(collection: string, id: string): Promise<Map<string, LiveLocaleRow>> {
    this.record(`e:${collection}:${id}`)
    const seeded = this.live.get(liveKey(collection, id))
    if (seeded !== undefined) return new Map(seeded)
    return (await this.repo.getLiveLocaleRows(collection, id)).rows
  }

  async singleton(name: string, locale?: string): Promise<EntryView | null> {
    if (this.config.collections.get(name)?.singleton !== true) {
      throw new Error(`"${name}" is not a singleton`)
    }
    this.record(`s:${name}`)
    const view = await this.view(name, { id: '_' }, locale ?? this.locale)
    return view === null ? null : ((await this.resolved(name, [view]))[0] ?? null)
  }

  /** Every tag recorded so far, prefixed with the host, in the order first recorded. */
  tags(): string[] {
    return [...this.recorded].map((tag) => `${this.host}:${tag}`)
  }

  /**
   * The view `ref` names in `locale`, seeded or read: a seeded related view stands for it when
   * it holds every field of the collection (no rich text, no relations).
   */
  private async view(collection: string, ref: ViewRef, locale: string): Promise<EntryView | null> {
    const version = this.versionOf(collection)
    const key = viewKey(collection, version, locale, ref)
    if (this.views.has(key)) return this.views.get(key) ?? null
    const col = this.config.collections.get(collection)
    if (this.related.has(key) && col !== undefined && relatedViewIsWhole(col)) {
      return this.related.get(key) ?? null
    }
    return this.repo.getView(collection, ref, locale, version)
  }

  /** The views with their media resolved (one lookup for all of them). */
  private resolved(collection: string, views: EntryView[]): Promise<EntryView[]> {
    const col = this.config.collections.get(collection)
    if (col === undefined || views.length === 0) return Promise.resolve(views)
    return resolveViewMedia(col, views, this.resolver, 'keep').then((resolved) =>
      capRelations(col, resolved, this.config.limits.relationsPerPage),
    )
  }

  private versionOf(collection: string): 'live' | 'draft' {
    return this.draftFor(collection) ? 'draft' : 'live'
  }

  private record(tag: string): void {
    this.recorded.add(tag)
  }
}
