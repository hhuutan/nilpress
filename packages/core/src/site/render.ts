import { raw } from 'hono/html'
import { jsx } from 'hono/jsx'
import { fallsBackToDefault } from '../content/repo-read'
import type { ResolvedConfig } from '../content/resolve'
import type { EntryView } from '../content/types'
import type { DataLoader } from './loader'
import { type SearchedRoute, searchedRoutes } from './precompute'
import { localeOfPath, type RouteDef, type RouteMatch } from './router'
import { SITE_SINGLETON, settingsView } from './settings'
import {
  listPageQuery,
  listRouteOf,
  maxPageIn,
  pastMaxPage,
  type RenderContext,
  type Theme,
  type ThemeData,
  type ThemeRoute,
} from './theme'
import { loadThemeOptions } from './theme-options'

export interface RenderResult {
  status: 200 | 404
  html: string
  tags: string[]
}

export interface RenderInput {
  theme: Theme
  match: RouteMatch
  loader: DataLoader
  ctx: RenderContext
  /** The search page's routes, from `Precomputed`; worked out per call when absent. */
  searched?: readonly SearchedRoute[]
}

async function toHtml(node: { toString(): string | Promise<string> }): Promise<string> {
  return String(await node.toString())
}

/**
 * Render `view`, then the layout around its HTML. The view renders first so that what it adds
 * to `ctx.head` (preloads, SEO values) is there when the layout renders `<head>`.
 */
async function renderPage<S extends 200 | 404 | 410>(
  theme: Theme,
  loader: DataLoader,
  ctx: RenderContext,
  view: (props: never) => unknown,
  props: object,
  status: S,
): Promise<{ status: S; html: string; tags: string[] }> {
  ctx.status = status
  const body = await toHtml(jsx(view, props))
  const page = await toHtml(jsx(theme.layout, { ctx }, raw(body)))
  return { status, html: `<!doctype html>${page}`, tags: loader.tags() }
}

/** Shorter folded queries read nothing. */
export const MIN_QUERY_LENGTH = 2

/** A search result: the entry, its collection and the URL of its page in the render locale. */
export type SearchResult = EntryView & { url: string; collection: string }

/**
 * The search page's data: `q` (the normalized query, `''` when empty) and `results`, the first
 * `limits.searchResults` matching entries of every collection that has searchable fields and an
 * item route, in collection order (up to that many from each), as related views. `more` tells
 * that there are, or may be, matches the page does not show. A query under 2 characters reads
 * nothing.
 */
async function searchData(
  loader: DataLoader,
  ctx: RenderContext,
  searched: readonly SearchedRoute[],
): Promise<ThemeData> {
  const q = ctx.query.q ?? ''
  if (q.length < MIN_QUERY_LENGTH) return { q, results: [], more: false }
  const lists = await Promise.all(
    searched.map(({ collection }) =>
      loader.summaries(collection, { q, limit: loader.config.limits.searchResults, count: false }),
    ),
  )
  const results: SearchResult[] = []
  searched.forEach(({ routeKey, collection, slugField }, i) => {
    for (const view of lists[i]?.items ?? []) {
      const slug = view.fields[slugField]
      if (typeof slug !== 'string' || slug === '') continue
      results.push({ ...view, url: ctx.url(routeKey, { slug }), collection })
    }
  })
  const max = loader.config.limits.searchResults
  const more = results.length > max || lists.some((list) => list.hasNext)
  return { q, results: results.slice(0, max), more }
}

/** The data a collection route starts with, or `null` when the page does not exist. */
async function collectionData(
  def: ThemeRoute,
  match: RouteMatch,
  loader: DataLoader,
  ctx: RenderContext,
  searched: readonly SearchedRoute[],
): Promise<ThemeData | null> {
  const { kind, collection } = match.route
  if (kind === 'search') return searchData(loader, ctx, searched)
  if (collection === null) return {}
  if (kind === 'item') {
    const entry = await loader.get(collection, { slug: match.params.slug ?? '' }, ctx.locale)
    ctx.entry = entry
    return entry === null ? null : { entry }
  }
  const { config } = loader
  const col = config.collections.get(collection)
  const fallback = col !== undefined && fallsBackToDefault(col)
  const list = listRouteOf(def, config.limits.listPageSize, config.platform, fallback)
  const maxPage = maxPageIn(list, ctx.locale, config.locales.default)
  // Past the highest numbered page of the list in this locale: a 404, without reading it.
  if (pastMaxPage(maxPage, ctx.page)) return null
  const { items, total, hasNext } = await loader.summaries(
    collection,
    listPageQuery(list, ctx.locale, ctx.page),
  )
  // Past the last page; page 1 of an empty list still renders.
  if (ctx.page > 1 && items.length === 0) return null
  const counted = total === null ? null : Math.max(1, Math.ceil(total / list.perPage))
  // The highest numbered page has no next one, and pagination stops there.
  const last = maxPage !== null && ctx.page === maxPage
  const pageCount = counted === null || maxPage === null ? counted : Math.min(counted, maxPage)
  return { items, page: ctx.page, hasNext: last ? false : hasNext, total, pageCount }
}

/**
 * locale → path of the page in each locale it exists in: every locale with a path for static,
 * list and search routes; for item routes, each locale the entry is published in itself
 * (live, also in previews) and that is indexable (live `seo.noindex` not set), at that
 * locale's slug. Sitemaps list alternates by the same rule.
 */
async function alternates(
  match: RouteMatch,
  loader: DataLoader,
  ctx: RenderContext,
): Promise<Record<string, string>> {
  const { route } = match
  const out: Record<string, string> = {}
  if (route.kind !== 'item') {
    for (const locale of Object.keys(route.paths)) out[locale] = ctx.url(route.key, {}, locale)
    return out
  }
  const collection =
    route.collection === null ? undefined : ctx.config.collections.get(route.collection)
  const slugField = collection?.slugField
  if (collection === undefined || slugField == null || ctx.entry === null) return out
  for (const [locale, row] of await loader.liveLocaleRows(collection.name, ctx.entry.id)) {
    if (row.noindex) continue
    const { slug } = row
    if (typeof slug === 'string' && slug !== '') out[locale] = ctx.url(route.key, { slug }, locale)
  }
  return out
}

/**
 * Render a matched route: load the `site` settings, then the entry (item routes), the page of
 * entries (list routes) or the search results, then the route's own `load`, then the view
 * inside the layout. Item routes get `data.entry`; list routes get `data.items` (related
 * views), `page` and `hasNext`, with `total` and `pageCount` (`null` unless the route sets
 * `count: true`); search routes get `data.q`, `data.results` (`SearchResult[]`, related views)
 * and `data.more`. On Workers Free a list stops at its highest numbered page (`maxPageIn`:
 * `FREE_LIST_MAX_PAGE`, or `FREE_FALLBACK_LIST_MAX_PAGE` in a locale that falls back to the
 * default one): that page has no next one and `pageCount` goes no higher. A missing entry, a
 * list page past the last one (no entries on a page after the first) or past that cap renders
 * `notFound` with status 404.
 */
export async function renderRoute(input: RenderInput): Promise<RenderResult> {
  const { theme, match, loader, ctx } = input
  const searched = input.searched ?? searchedRoutes(ctx.config, [...ctx.routes])
  ctx.site = await settingsView(loader, SITE_SINGLETON.name, ctx.locale)
  ctx.options = await loadThemeOptions(loader, theme.options, ctx.locale)
  const def = theme.routes[match.route.key]
  const data = def === undefined ? null : await collectionData(def, match, loader, ctx, searched)
  if (def === undefined || data === null) {
    return renderPage(theme, loader, ctx, theme.notFound, { ctx }, 404)
  }
  ctx.alternates = await alternates(match, loader, ctx)
  if (def.load !== undefined) Object.assign(data, await def.load(loader, ctx))
  return renderPage(theme, loader, ctx, def.view, { ctx, data }, 200)
}

/**
 * The route of a status page rendered for a path no route matches: no key, no collection and
 * no paths. Themes see it as `ctx.route`.
 */
export const STATUS_ROUTE: RouteDef = Object.freeze({
  key: '',
  kind: 'static',
  collection: null,
  paths: Object.freeze({}),
}) as RouteDef

/**
 * A match for a path no route matches: `STATUS_ROUTE` in the locale of the path's leading
 * `/<locale>` segment when that is a non-default available locale, else the default locale.
 */
export function statusMatch(config: ResolvedConfig, pathname: string): RouteMatch {
  return { route: STATUS_ROUTE, locale: localeOfPath(config, pathname), params: {} }
}

/**
 * Render `notFound` (404) or `gone` (410) for a path outside any route match, with the
 * `site` settings loaded as on every page.
 */
export async function renderStatusPage(input: {
  theme: Theme
  loader: DataLoader
  ctx: RenderContext
  status: 404 | 410
}): Promise<{ status: 404 | 410; html: string; tags: string[] }> {
  const { theme, loader, ctx, status } = input
  ctx.site = await settingsView(loader, SITE_SINGLETON.name, ctx.locale)
  ctx.options = await loadThemeOptions(loader, theme.options, ctx.locale)
  const view = status === 410 ? theme.gone : theme.notFound
  return renderPage(theme, loader, ctx, view, { ctx }, status)
}
