import {
  entryViewRead,
  type LiveLocaleRow,
  listRead,
  liveLocaleRowsRead,
  MAX_VIEW_IDS,
  type ReadContext,
  type ReadStatements,
  relatedViewsRead,
  relationTargetsRead,
  type Summary,
  type ViewRef,
} from '../content/repo-read'
import type { ResolvedConfig } from '../content/resolve'
import type { Row } from '../content/rows'
import { type EntryView, type ListQuery, RepoError } from '../content/types'
import type { RelationField } from '../fields/types'
import { MediaResolver } from '../media/resolver'
import { collectMediaIds } from '../media/usage'
import type { DataLoader, LoaderListQuery } from './loader'
import type { Precomputed } from './precompute'
import { type RedirectLookup, redirectLookupStatement, redirectOf } from './redirects'
import { MIN_QUERY_LENGTH } from './render'
import type { RouteMatch } from './router'
import { SITE_SINGLETON } from './settings'
import { listPageQuery, maxPageIn, pastMaxPage, type RenderContext, type ThemeRoute } from './theme'
import { THEME_SINGLETON_NAME } from './theme-options'

type Version = 'live' | 'draft'

/**
 * A read a page makes through its `DataLoader`, named by the loader call that makes it: a
 * `list` with `summary` is a `summaries` call.
 */
export type ReadSpec =
  | { kind: 'get'; collection: string; ref: ViewRef; locale?: string }
  | { kind: 'getMany'; collection: string; ids: string[]; locale?: string }
  | { kind: 'list'; collection: string; query: LoaderListQuery; summary?: Summary }
  | { kind: 'singleton'; name: string; locale?: string }

/** A read of round 1, with its locale and version settled. */
type PlannedRead =
  | { kind: 'view'; collection: string; ref: ViewRef; locale: string; version: Version }
  /** The related views of entries (`getMany`). */
  | { kind: 'related'; collection: string; ids: string[]; locale: string; version: Version }
  /** A page of whole views, or of summaries with `summary`. */
  | { kind: 'list'; collection: string; query: ListQuery; summary?: Summary }
  /**
   * The entry of an item route, its live slug and `seo.noindex` in every locale (hreflang), then
   * its relation targets.
   */
  | { kind: 'item'; collection: string; ref: ViewRef; locale: string; version: Version }

/**
 * The D1 reads of one page, decided before any of them runs: every planned entry, list and
 * singleton (and the redirect row of a status page), the related views of the relation targets
 * of an item route's entry, and the media all of them use. `runPagePlan` runs it:
 * - in one batch (`rounds: 1`), a published page: each read brings the media its entries use
 *   (`np_media_usage`), and the item's relation targets are read with a subquery of its
 *   relation rows (`relationTargetsRead`);
 * - in two (`rounds: 2`), a preview or a page that reads a draft: round 1 reads the planned
 *   reads, round 2 the item's relation targets (by the ids its entry holds, with their media)
 *   and the media of every view of round 1.
 */
export interface PagePlan {
  config: ResolvedConfig
  /** The render locale: the related views of relation targets are read in it. */
  locale: string
  /** Whether a collection is read as draft. */
  draftFor: (collection: string) => boolean
  reads: PlannedRead[]
  /** The request path whose redirect row is read (status pages); `null` for none. */
  redirect: string | null
  /** The D1 batches the plan runs in (see above). */
  rounds: 1 | 2
  /** The most relation targets of an item route's entry read, in field order (the limit). */
  relationLimit: number
  /**
   * The item route's relation targets its theme's `load` reads (`discoverTargets`): each target
   * collection's targets are cut at its own limit, 0 for none. `null`: every target collection
   * is cut at `relationLimit`.
   */
  targetLimits: TargetLimits | null
}

/**
 * By target collection, how many of an item's relation targets a page reads, counted as
 * `relationLimit` is: in field order over every relation field (see `relationTargets`).
 */
export type TargetLimits = ReadonlyMap<string, number>

/** What a plan read, as `DataLoader.seed` takes it. */
export interface PageReads {
  /** By `viewKey`; `null` for an entry that was read and not found. */
  views: Map<string, EntryView | null>
  /** Related views (`relatedViewsRead`) by `viewKey` of their id; `null` for one not found. */
  related: Map<string, EntryView | null>
  /** By `listKey` (with the summary of a summary list). */
  lists: Map<string, LoadedList>
  /**
   * By `liveKey`: an entry's live slug and `seo.noindex` in each locale it is published in
   * itself (`liveLocaleRowsRead`), for hreflang.
   */
  liveLocaleRows: Map<string, Map<string, LiveLocaleRow>>
  /** Media rows for `MediaResolver.seed`. */
  media: Row[]
  /** The redirect row of the plan's request path, or `null` (none, or not read). */
  redirect: RedirectLookup | null
}

/**
 * A page of a loader's list: `total` is `null` with `count: false`, and `hasNext` tells whether
 * entries follow the page (from the total, or from the entry read past the page).
 */
export interface LoadedList {
  items: EntryView[]
  total: number | null
  hasNext: boolean
}

/**
 * The repository query of a loader's list `query`, in `locale` unless it names another one. A
 * list without its total (`count: false`) reads one entry past the page for `hasNext`. A search
 * keeps every match it finds where it is cut (`ListQuery.search`): a page has no cursor.
 */
export function loaderListQuery(
  query: LoaderListQuery,
  locale: string,
  version: Version,
): ListQuery {
  return {
    ...query,
    locale: query.locale ?? locale,
    version,
    peek: query.count === false,
    ...(query.q === undefined ? {} : { search: 'page' as const }),
  }
}

/** The key of a view read: collection, version, locale and the id or slug. */
export function viewKey(collection: string, version: Version, locale: string, ref: ViewRef) {
  const by = 'id' in ref ? `id:${ref.id}` : `slug:${ref.slug}`
  return `${collection}\n${version}\n${locale}\n${by}`
}

/**
 * The key of a list read: equal for queries that read the same page, as whole views or as the
 * same `summary`.
 */
export function listKey(collection: string, q: ListQuery, summary?: Summary): string {
  return JSON.stringify([
    collection,
    summary ?? null,
    q.version,
    q.locale,
    q.where ?? null,
    q.sort ?? null,
    q.limit ?? null,
    q.offset ?? 0,
    q.q ?? null,
    q.ids ?? null,
    q.count !== false,
    q.count === false && q.peek === true,
  ])
}

/** The key of the live locale rows of entry `id`. */
export const liveKey = (collection: string, id: string) => `${collection}\n${id}`

const versionOf = (draftFor: (collection: string) => boolean, collection: string): Version =>
  draftFor(collection) ? 'draft' : 'live'

/** `spec` with its locale and version settled; `null` for a `singleton` of a non-singleton. */
function settle(
  config: ResolvedConfig,
  locale: string,
  draftFor: (collection: string) => boolean,
  spec: ReadSpec,
): PlannedRead | null {
  switch (spec.kind) {
    case 'get':
      return {
        kind: 'view',
        collection: spec.collection,
        ref: spec.ref,
        locale: spec.locale ?? locale,
        version: versionOf(draftFor, spec.collection),
      }
    case 'getMany':
      return {
        kind: 'related',
        collection: spec.collection,
        ids: spec.ids,
        locale: spec.locale ?? locale,
        version: versionOf(draftFor, spec.collection),
      }
    case 'list':
      return {
        kind: 'list',
        collection: spec.collection,
        query: loaderListQuery(spec.query, locale, versionOf(draftFor, spec.collection)),
        ...(spec.summary === undefined ? {} : { summary: spec.summary }),
      }
    case 'singleton':
      if (config.collections.get(spec.name)?.singleton !== true) return null
      return {
        kind: 'view',
        collection: spec.name,
        ref: { id: '_' },
        locale: spec.locale ?? locale,
        version: versionOf(draftFor, spec.name),
      }
  }
}

/** A key that is equal for two reads that read the same thing. */
function readKey(read: PlannedRead): string {
  switch (read.kind) {
    case 'view':
    case 'item':
      // The item read comes first, so a `get` of the same entry is not read again.
      return `view\n${viewKey(read.collection, read.version, read.locale, read.ref)}`
    case 'related':
      return `related\n${read.collection}\n${read.version}\n${read.locale}\n${read.ids.join(',')}`
    case 'list':
      return `list\n${listKey(read.collection, read.query, read.summary)}`
  }
}

/** The relation fields of `collection`, in field order. */
function relationFields(config: ResolvedConfig, collection: string): [string, RelationField][] {
  const out: [string, RelationField][] = []
  for (const [name, def] of Object.entries(config.collections.get(collection)?.fields ?? {})) {
    if (def.kind === 'relation') out.push([name, def])
  }
  return out
}

/** The collections the relation fields of `collection` point to, in field order. */
function targetCollections(config: ResolvedConfig, collection: string): string[] {
  return [...new Set(relationFields(config, collection).map(([, def]) => def.to))]
}

/** Whether `read` reads the live version. */
const isLive = (read: PlannedRead) =>
  (read.kind === 'list' ? read.query.version : read.version) === 'live'

/**
 * A plan of `specs`, read in `locale` unless they name another one; repeats are read once. It
 * runs in one batch unless it is a `preview` or reads a draft (relation targets included).
 */
export function planReads(input: {
  config: ResolvedConfig
  locale: string
  draftFor: (collection: string) => boolean
  specs: ReadSpec[]
  /** The item route read (`kind: 'item'`) of the page, if any. */
  item?: { collection: string; ref: ViewRef }
  redirect?: string
  /** A signed-in preview (`?preview=1`): read in two rounds. */
  preview?: boolean
  /** The item's relation targets its theme reads (`discoverTargets`); none: `relationLimit`. */
  targetLimits?: TargetLimits | null
}): PagePlan {
  const { config, locale, draftFor } = input
  const reads: PlannedRead[] = []
  const seen = new Set<string>()
  const add = (read: PlannedRead | null) => {
    if (read === null) return
    const key = readKey(read)
    if (seen.has(key)) return
    seen.add(key)
    reads.push(read)
  }
  if (input.item !== undefined) {
    const { collection, ref } = input.item
    add({ kind: 'item', collection, ref, locale, version: versionOf(draftFor, collection) })
  }
  for (const spec of input.specs) add(settle(config, locale, draftFor, spec))
  const targets = input.item === undefined ? [] : targetCollections(config, input.item.collection)
  const published =
    input.preview !== true && reads.every(isLive) && !targets.some((to) => draftFor(to))
  return {
    config,
    locale,
    draftFor,
    reads,
    redirect: input.redirect ?? null,
    rounds: published ? 1 : 2,
    relationLimit: config.limits.relationsPerPage,
    targetLimits: input.targetLimits ?? null,
  }
}

/**
 * The reads of a page, planned before rendering:
 * - the `site` settings and the theme options, in the render locale and the default locale
 *   (which a page falls back to);
 * - the route's own read: the entry of an item route (with its live slug and `seo.noindex` in
 *   every locale, for hreflang), the page of a list route (with its total when the route sets
 *   `count`), or the first results of each searched collection, those two as related views
 *   (`summary: 'related'`);
 * - `extra`: the reads the route's `load` makes up front (`discoverReads`);
 * - `targetLimits`: of an item's relation targets, those its `load` reads (`discoverTargets`);
 * - with `redirectPath` (status pages), the redirect row of that path.
 * They match the reads `renderRoute` and `renderStatusPage` make, so a loader seeded with
 * `runPagePlan`'s result serves them without D1. A `preview` reads in two rounds.
 */
export function planPageReads(input: {
  config: ResolvedConfig
  precomputed: Readonly<Precomputed>
  match: RouteMatch
  locale: string
  draftFor: (collection: string) => boolean
  /** The kept query params: `page` (list routes) and `q` (search). */
  query: Record<string, string>
  extra?: ReadSpec[]
  redirectPath?: string
  /** A signed-in preview (`?preview=1`): read in two rounds. */
  preview?: boolean
  targetLimits?: TargetLimits | null
}): PagePlan {
  const { config, precomputed, match, locale, query } = input
  const specs: ReadSpec[] = []
  for (const name of [SITE_SINGLETON.name, THEME_SINGLETON_NAME]) {
    specs.push({ kind: 'singleton', name, locale })
    if (locale !== config.locales.default) {
      specs.push({ kind: 'singleton', name, locale: config.locales.default })
    }
  }
  const { route } = match
  let item: { collection: string; ref: ViewRef } | undefined
  if (route.kind === 'item' && route.collection !== null) {
    item = { collection: route.collection, ref: { slug: match.params.slug ?? '' } }
  } else if (route.kind === 'list' && route.collection !== null) {
    const list = precomputed.lists[route.key]
    const page = Number(query.page ?? 1)
    // A page past the highest numbered page of the list in this locale is a 404: nothing of
    // the list to read.
    const maxPage = list === undefined ? null : maxPageIn(list, locale, config.locales.default)
    if (list !== undefined && !pastMaxPage(maxPage, page)) {
      specs.push({
        kind: 'list',
        collection: route.collection,
        query: listPageQuery(list, locale, page),
        summary: 'related',
      })
    }
  } else if (route.kind === 'search') {
    const q = query.q ?? ''
    if (q.length >= MIN_QUERY_LENGTH) {
      for (const { collection } of precomputed.searched) {
        specs.push({
          kind: 'list',
          collection,
          query: { q, limit: config.limits.searchResults, count: false },
          summary: 'related',
        })
      }
    }
  }
  specs.push(...(input.extra ?? []))
  return planReads({
    config,
    locale,
    draftFor: input.draftFor,
    specs,
    ...(item === undefined ? {} : { item }),
    ...(input.redirectPath === undefined ? {} : { redirect: input.redirectPath }),
    ...(input.preview === undefined ? {} : { preview: input.preview }),
    ...(input.targetLimits == null ? {} : { targetLimits: input.targetLimits }),
  })
}

/** A read context over `db` for the collections of `config`. */
function readContext(db: D1Database, config: ResolvedConfig): ReadContext {
  return {
    db,
    locales: config.locales,
    collection(name) {
      const col = config.collections.get(name)
      if (col === undefined) throw new RepoError('not_found', `Unknown collection "${name}"`)
      return col
    },
  }
}

/**
 * `build()`, or `null` when it throws: the page's own call then reads through the repository
 * and meets the same error where the render meets it.
 */
function tryBuild<T>(build: () => ReadStatements<T>): ReadStatements<T> | null {
  try {
    return build()
  } catch {
    return null
  }
}

/** `groups` of statements in one batch (no call when all are empty): the results per group. */
async function batchGroups(
  db: D1Database,
  groups: D1PreparedStatement[][],
): Promise<D1Result<Row>[][]> {
  const all = groups.flat()
  return split(all.length === 0 ? [] : await db.batch<Row>(all), groups)
}

/** A planned read: its statements, and what their results put into `PageReads`. */
interface RoundRead {
  collection: string
  statements: D1PreparedStatement[]
  /**
   * Put the results into `reads` (with the media they read, in one batch); returns the views
   * found, whose media round 2 reads (two rounds).
   */
  take(results: D1Result<Row>[], reads: PageReads): EntryView[]
  /** An item route's read: round 2 reads the relation targets of the entry it found. */
  item: boolean
}

/** `media` rows into `reads`, when a read brought them. */
function takeMedia(reads: PageReads, media: { rows: Row[] } | undefined): void {
  if (media !== undefined) reads.media.push(...media.rows)
}

/**
 * The read of `read`; `null` when its statements cannot be built (see `tryBuild`). In one
 * batch (`plan.rounds` 1) it reads the media its entries use, and an item read the related
 * views of its entry's relation targets.
 */
function roundRead(ctx: ReadContext, plan: PagePlan, read: PlannedRead): RoundRead | null {
  const { collection } = read
  const opts = { media: plan.rounds === 1 }
  switch (read.kind) {
    case 'view': {
      const built = tryBuild(() =>
        entryViewRead(ctx, collection, read.ref, read.locale, read.version, opts),
      )
      if (built === null) return null
      return {
        collection,
        statements: built.statements,
        take(results, reads) {
          const { view, media } = built.decode(results)
          reads.views.set(viewKey(collection, read.version, read.locale, read.ref), view)
          takeMedia(reads, media)
          return view === null ? [] : [view]
        },
        item: false,
      }
    }
    case 'related': {
      const built = tryBuild(() =>
        relatedViewsRead(ctx, collection, read.ids, read.locale, read.version, opts),
      )
      if (built === null) return null
      return {
        collection,
        statements: built.statements,
        take(results, reads) {
          const { views, media } = built.decode(results)
          takeMedia(reads, media)
          return seedRelated(reads, read, views)
        },
        item: false,
      }
    }
    case 'list': {
      const { summary } = read
      const built = tryBuild(() =>
        listRead(ctx, collection, read.query, summary === undefined ? opts : { ...opts, summary }),
      )
      if (built === null) return null
      return {
        collection,
        statements: built.statements,
        take(results, reads) {
          const { items, total, hasNext, media } = built.decode(results)
          // A loader's list always counts or peeks, so `hasNext` is known.
          reads.lists.set(listKey(collection, read.query, summary), {
            items,
            total,
            hasNext: hasNext ?? false,
          })
          takeMedia(reads, media)
          return items
        },
        item: false,
      }
    }
    case 'item': {
      const args = [ctx, collection, read.ref, read.locale, read.version] as const
      const entry = tryBuild(() => entryViewRead(...args, opts))
      const live = tryBuild(() =>
        liveLocaleRowsRead(ctx, collection, {
          ref: read.ref,
          locale: read.locale,
          version: read.version,
        }),
      )
      if (entry === null || live === null) return null
      const targets = plan.rounds === 1 ? itemTargetReads(ctx, plan, collection, read.ref) : []
      const groups = [entry.statements, live.statements, ...targets.map((t) => t.statements)]
      return {
        collection,
        statements: groups.flat(),
        take(results, reads) {
          const [entryResults = [], liveResults = [], ...targetResults] = split(results, groups)
          const { view, media } = entry.decode(entryResults)
          reads.views.set(viewKey(collection, read.version, read.locale, read.ref), view)
          if (view === null) return []
          takeMedia(reads, media)
          // The live read picks the entry as this read does: no id when it has no live row.
          const locales = live.decode(liveResults)
          if (locales.id === null || locales.id === view.id) {
            reads.liveLocaleRows.set(liveKey(collection, view.id), locales.rows)
          }
          // The targets the statements read are the ones `plannedTargets` gives the entry.
          const ids = plannedTargets(plan, collection, view)
          targets.forEach((t, i) => {
            const { views, media } = t.decode(targetResults[i] ?? [])
            takeMedia(reads, media)
            const target = { collection: t.to, ids: ids.get(t.to) ?? [], locale: plan.locale }
            seedRelated(reads, { ...target, version: 'live' }, views)
          })
          return [view]
        },
        item: true,
      }
    }
  }
}

/** `results` cut into the results of each group of statements. */
function split<T>(results: T[], groups: unknown[][]): T[][] {
  let at = 0
  return groups.map((group) => {
    const slice = results.slice(at, at + group.length)
    at += group.length
    return slice
  })
}

/**
 * The reads, in the item read's batch, of the related views of the relation targets of the
 * live entry `ref` of `collection` in each collection they point to (`relationTargetsRead`).
 */
function itemTargetReads(
  ctx: ReadContext,
  plan: PagePlan,
  collection: string,
  ref: ViewRef,
): (ReadStatements<{ views: EntryView[]; media: { rows: Row[] } }> & { to: string })[] {
  return targetCollections(plan.config, collection).flatMap((to) => {
    const limit = targetLimit(plan, to)
    if (limit === 0) return []
    const built = tryBuild(() => relationTargetsRead(ctx, collection, ref, plan.locale, to, limit))
    return built === null ? [] : [{ ...built, to }]
  })
}

/** The cut of the relation targets of an item in collection `to` (see `PagePlan`). */
function targetLimit(plan: PagePlan, to: string): number {
  return plan.targetLimits === null ? plan.relationLimit : (plan.targetLimits.get(to) ?? 0)
}

/**
 * The relation targets of `view` (an entry of `collection`) a plan reads: those of
 * `relationTargets`, each target collection cut at its own limit (`targetLimit`).
 */
function plannedTargets(
  plan: PagePlan,
  collection: string,
  view: EntryView,
): Map<string, string[]> {
  if (plan.targetLimits === null) {
    return relationTargets(plan.config, collection, view, plan.relationLimit)
  }
  const out = new Map<string, string[]>()
  for (const to of targetCollections(plan.config, collection)) {
    const limit = targetLimit(plan, to)
    const ids = limit === 0 ? undefined : relationTargets(plan.config, collection, view, limit)
    const cut = ids?.get(to)
    if (cut !== undefined) out.set(to, cut)
  }
  return out
}

/** Seed the related views of a read of `ids` by id, each id found or not; returns those found. */
function seedRelated(
  reads: PageReads,
  read: { collection: string; ids: string[]; locale: string; version: Version },
  views: EntryView[],
): EntryView[] {
  const byId = new Map(views.map((view) => [view.id, view]))
  for (const id of new Set(read.ids)) {
    reads.related.set(
      viewKey(read.collection, read.version, read.locale, { id }),
      byId.get(id) ?? null,
    )
  }
  return views
}

/**
 * The relation targets of `view` (an entry of `collection`), by target collection: the ids
 * of every relation field in the view's locale, at most 100 per target collection and `limit`
 * in all. `relationTargetsRead` cuts them alike in SQL.
 */
function relationTargets(
  config: ResolvedConfig,
  collection: string,
  view: EntryView,
  limit: number,
): Map<string, string[]> {
  const col = config.collections.get(collection)
  const out = new Map<string, Set<string>>()
  // At most `limit` ids in all, in field order: the loader cuts the views the same way.
  let left = limit
  for (const [name, def] of Object.entries(col?.fields ?? {})) {
    if (def.kind !== 'relation') continue
    // A `many` relation holds ids, a single one an id or null.
    const value = view.fields[name]
    const ids = Array.isArray(value) ? value : [value]
    const set = out.get(def.to) ?? new Set<string>()
    for (const id of ids) {
      if (typeof id !== 'string') continue
      if (left <= 0) break
      left--
      if (set.size < MAX_VIEW_IDS) set.add(id)
    }
    out.set(def.to, set)
  }
  return new Map([...out].filter(([, ids]) => ids.size > 0).map(([to, ids]) => [to, [...ids]]))
}

/**
 * The round 2 reads of the related views of the relation targets of `entry` (an entry of
 * `collection`), in the render locale, with the media they use.
 */
function targetReads(
  ctx: ReadContext,
  plan: PagePlan,
  collection: string,
  entry: EntryView,
): RoundRead[] {
  const { locale } = plan
  const targets = plannedTargets(plan, collection, entry)
  return [...targets].flatMap(([to, ids]) => {
    const version = versionOf(plan.draftFor, to)
    const built = tryBuild(() => relatedViewsRead(ctx, to, ids, locale, version, { media: true }))
    if (built === null) return []
    const read = { collection: to, ids, locale, version }
    return [
      {
        collection: to,
        statements: built.statements,
        take(results, reads) {
          const { views, media } = built.decode(results)
          reads.media.push(...(media?.rows ?? []))
          return seedRelated(reads, read, views)
        },
        item: false,
      } satisfies RoundRead,
    ]
  })
}

/**
 * Run `plan` in its D1 batches (fewer when a round has nothing to read):
 * - one batch (`rounds: 1`): every planned read with the media it uses, the item route's
 *   relation targets with theirs, and the redirect row;
 * - two (`rounds: 2`): round 1, every planned read and the redirect row; round 2, the related
 *   views of the relation targets of the item route's entry (with the media they use) and the
 *   media of every view of round 1.
 * A status page whose path redirects is answered without decoding the rest (or round 2).
 */
export async function runPagePlan(db: D1Database, plan: PagePlan): Promise<PageReads> {
  const { config } = plan
  const ctx = readContext(db, config)
  const reads: PageReads = {
    views: new Map(),
    related: new Map(),
    lists: new Map(),
    liveLocaleRows: new Map(),
    media: [],
    redirect: null,
  }

  // Round 1 (or the one batch).
  const round1 = plan.reads.flatMap((read) => roundRead(ctx, plan, read) ?? [])
  const redirect = plan.redirect === null ? [] : [redirectLookupStatement(db, plan.redirect)]
  const [redirectResults = [], ...results] = await batchGroups(db, [
    redirect,
    ...round1.map((r) => r.statements),
  ])
  if (plan.redirect !== null) {
    reads.redirect = redirectOf(redirectResults[0]?.results ?? [])
    if (reads.redirect !== null && reads.redirect.code !== 410 && reads.redirect.to !== null) {
      return reads
    }
  }

  if (plan.rounds === 1) {
    round1.forEach((r, i) => {
      r.take(results[i] ?? [], reads)
    })
    return reads
  }

  // Round 2: the media of every view found, and the relation targets of the item's entry.
  const mediaIds = new Set<string>()
  const targets: RoundRead[] = []
  round1.forEach((r, i) => {
    const views = r.take(results[i] ?? [], reads)
    const fields = config.collections.get(r.collection)?.fields ?? {}
    for (const view of views) collectMediaIds(fields, view.fields, mediaIds)
    const [entry] = views
    if (r.item && entry !== undefined) targets.push(...targetReads(ctx, plan, r.collection, entry))
  })
  const media = MediaResolver.statements(db, mediaIds)
  const [mediaResults = [], ...targetResults] = await batchGroups(db, [
    media,
    ...targets.map((t) => t.statements),
  ])
  for (const r of mediaResults) reads.media.push(...r.results)
  targets.forEach((t, i) => {
    t.take(targetResults[i] ?? [], reads)
  })
  return reads
}

/** A theme route's `load`. */
type Load = NonNullable<ThemeRoute['load']>

/** A call of `load` to a recording loader: a read, or the live locales of an entry. */
type RecordedCall = ReadSpec | { kind: 'liveLocales'; collection: string; id: string }

/**
 * A loader for discovery runs of `load`: it hands each call to `record` and answers it with
 * nothing (no entry, empty lists).
 */
function recordingLoader(ctx: RenderContext, record: (call: RecordedCall) => void): DataLoader {
  const loader = {
    locale: ctx.locale,
    config: ctx.config,
    media: new Map(),
    tags: () => [],
    async list(collection: string, query: LoaderListQuery = {}) {
      record({ kind: 'list', collection, query })
      return { items: [], total: query.count === false ? null : 0 }
    },
    async summaries(collection: string, query: LoaderListQuery = {}, summary: Summary = 'related') {
      record({ kind: 'list', collection, query, summary })
      return { items: [], total: query.count === false ? null : 0 }
    },
    async get(collection: string, ref: ViewRef, locale?: string) {
      record({ kind: 'get', collection, ref, ...(locale === undefined ? {} : { locale }) })
      return null
    },
    async getMany(collection: string, ids: string[], locale?: string) {
      record({ kind: 'getMany', collection, ids, ...(locale === undefined ? {} : { locale }) })
      return []
    },
    async singleton(name: string, locale?: string) {
      record({ kind: 'singleton', name, ...(locale === undefined ? {} : { locale }) })
      return null
    },
    async liveLocales(collection: string, id: string) {
      record({ kind: 'liveLocales', collection, id })
      return new Map()
    },
    async liveLocaleRows(collection: string, id: string) {
      record({ kind: 'liveLocales', collection, id })
      return new Map()
    },
  }
  return loader as unknown as DataLoader
}

/**
 * The reads `load` makes before it needs any data: it runs once against a loader that records
 * each call and answers it with nothing (no entry, empty lists), with `ctx` as it is before
 * any read (no entry, settings or options). Reads that depend on data (the item's related
 * entries, say) are not found; the plan's relation targets (`discoverTargets`) or the render
 * read them. An error ends discovery with what was recorded. Give it a render context of its
 * own: `load` may set SEO values or add head elements on it.
 */
export async function discoverReads(load: Load, ctx: RenderContext): Promise<ReadSpec[]> {
  const specs: ReadSpec[] = []
  const loader = recordingLoader(ctx, (call) => {
    if (call.kind !== 'liveLocales') specs.push(call)
  })
  try {
    await load(loader, ctx)
  } catch {
    // The real run meets the same error, and reports it.
  }
  return specs
}

/** What a placeholder id of `discoverTargets` stands for: place `p` of relation field `f`. */
interface Placeholder {
  to: string
  f: number
  p: number
}

/** Every placeholder id starts with it (no entry id has a `~`). */
const PLACEHOLDER = '~target~'

/** The entry properties `load` may read without its reads depending on the entry's data. */
const ENTRY_KEYS = new Set<string | symbol>(['fields', 'id'])

/** The render context's data that `renderRoute` sets before `load` runs (none in discovery). */
const CONTEXT_DATA = ['site', 'options', 'alternates'] as const

/** The placeholders of the relation fields of a collection (`discoverTargets`). */
interface Probe {
  /** The relation fields, in field order. */
  fields: [string, RelationField][]
  names: Set<string | symbol>
  /** Each field's placeholder ids: `relationsPerPage` for a many-relation, else one. */
  ids: string[][]
  byId: Map<string, Placeholder>
  /** The places of the fields before each one, at most: where its own begin in the cut. */
  before: number[]
  /** The collections the fields point to. */
  targets: Set<string>
}

/** The probes of each config, by collection (`null`: no relation fields), made once. */
const probes = new WeakMap<ResolvedConfig, Map<string, Probe | null>>()

function probeOf(config: ResolvedConfig, collection: string): Probe | null {
  let byCollection = probes.get(config)
  if (byCollection === undefined) {
    byCollection = new Map()
    probes.set(config, byCollection)
  }
  const known = byCollection.get(collection)
  if (known !== undefined) return known
  const fields = relationFields(config, collection)
  const max = config.limits.relationsPerPage
  const byId = new Map<string, Placeholder>()
  const ids: string[][] = []
  const before: number[] = []
  let places = 0
  fields.forEach(([, def], f) => {
    before.push(places)
    const field = Array.from({ length: def.many === true ? max : 1 }, (_, p) => {
      // Sorted, they come in the reverse order: a sort reads other places than the first.
      const id = `${PLACEHOLDER}${f}~${2e9 - p}`
      byId.set(id, { to: def.to, f, p })
      return id
    })
    ids.push(field)
    places += field.length
  })
  const probe =
    fields.length === 0
      ? null
      : {
          fields,
          names: new Set<string | symbol>(fields.map(([name]) => name)),
          ids,
          byId,
          before,
          targets: new Set(fields.map(([, def]) => def.to)),
        }
  byCollection.set(collection, probe)
  return probe
}

/**
 * The relation targets of an item route's entry that its `load` reads (`TargetLimits`), or
 * `null` when they cannot be told: the plan then reads `limits.relationsPerPage` of them.
 *
 * `load` runs once more, before the page's batch, against a recording loader (as in
 * `discoverReads`) with `ctx.entry` an entry of `collection` whose relation fields hold
 * placeholder ids: `limits.relationsPerPage` in each many-relation, one in each single one.
 * Each `q.get` by id and `q.getMany` of placeholders tells which places of which field `load`
 * reads. A field read at its first `n` places needs, in the plan's cut, the places of every
 * relation field before it (at most `relationsPerPage` each) and those `n`; a target collection
 * needs what its most demanding field needs, at most `relationsPerPage`, and 0 when none of its
 * fields is read.
 *
 * `null` (read them all) when `load`:
 * - throws, or reads no placeholder;
 * - reads a field at places that are not its first `n` (a sort, a shuffle, the last ones);
 * - reads an entry by an id that is not a placeholder in a collection the entry relates to, a
 *   placeholder in a collection its field does not point to, or a placeholder any other way
 *   (a list's `ids`, say);
 * - reads the entry's data (a field other than a relation field, or anything but its `id` and
 *   `fields`), or `ctx.site`, `ctx.options` or `ctx.alternates`: what it reads could depend on
 *   them, and they are not known before the batch.
 * A real run that reads a target outside the plan anyway (it depends on what another read
 * returned, say) reads it with a query of its own: the page is the same, at one more call.
 * Give it a render context of its own: it sets `ctx.entry` and watches the data above.
 */
export async function discoverTargets(
  load: Load,
  ctx: RenderContext,
  config: ResolvedConfig,
  collection: string,
): Promise<TargetLimits | null> {
  const probe = probeOf(config, collection)
  if (probe === null) return null
  const { fields, names, byId, before, targets } = probe
  const max = config.limits.relationsPerPage
  // A copy of each field's ids: `load` may sort or change them.
  const values: Record<string, unknown> = {}
  fields.forEach(([name, def], f) => {
    const ids = probe.ids[f] ?? []
    values[name] = def.many === true ? [...ids] : ids[0]
  })

  let unsure = false
  /** A proxy of `target` that marks the run unsure when a key outside `allowed` is read. */
  const watched = <T extends object>(target: T, allowed: Set<string | symbol>): T =>
    new Proxy(target, {
      get(t, key) {
        if (typeof key === 'string' && !allowed.has(key)) unsure = true
        return Reflect.get(t, key)
      },
      has(t, key) {
        if (typeof key === 'string' && !allowed.has(key)) unsure = true
        return Reflect.has(t, key)
      },
      getOwnPropertyDescriptor(t, key) {
        if (typeof key === 'string' && !allowed.has(key)) unsure = true
        return Reflect.getOwnPropertyDescriptor(t, key)
      },
      ownKeys(t) {
        unsure = true
        return Reflect.ownKeys(t)
      },
    })
  const entry: EntryView = {
    id: `${PLACEHOLDER}entry`,
    locale: ctx.locale,
    updatedAt: '',
    publishedAt: null,
    fields: watched(values, names),
  }
  for (const key of CONTEXT_DATA) {
    const value = ctx[key]
    Object.defineProperty(ctx, key, {
      get() {
        unsure = true
        return value
      },
      configurable: true,
      enumerable: true,
    })
  }
  ctx.entry = watched(entry, ENTRY_KEYS)

  const read = new Map<number, Set<number>>()
  const target = (to: string, id: unknown) => {
    const at = typeof id === 'string' ? byId.get(id) : undefined
    if (at === undefined) {
      if (targets.has(to)) unsure = true
    } else if (at.to !== to) {
      unsure = true
    } else {
      const seen = read.get(at.f) ?? new Set<number>()
      seen.add(at.p)
      read.set(at.f, seen)
    }
  }
  const mentions = (call: RecordedCall) => {
    try {
      return JSON.stringify(call).includes(PLACEHOLDER)
    } catch {
      return true
    }
  }
  const loader = recordingLoader(ctx, (call) => {
    if (call.kind === 'getMany' && Array.isArray(call.ids)) {
      for (const id of call.ids) target(call.collection, id)
    } else if (call.kind === 'get' && 'id' in call.ref) {
      target(call.collection, call.ref.id)
    } else if (mentions(call)) {
      unsure = true
    }
  })
  try {
    await load(loader, ctx)
  } catch {
    return null
  }
  if (unsure || read.size === 0) return null

  const limits = new Map<string, number>()
  for (const to of targets) limits.set(to, 0)
  for (const [f, seen] of read) {
    // Its first `n` places, no other.
    if (Math.max(...seen) !== seen.size - 1) return null
    const [, def] = fields[f] as [string, RelationField]
    const need = Math.min(max, (before[f] ?? 0) + seen.size)
    limits.set(def.to, Math.max(limits.get(def.to) ?? 0, need))
  }
  return limits
}
