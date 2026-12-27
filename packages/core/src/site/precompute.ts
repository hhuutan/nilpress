import { adminHeaders } from '../admin/shell'
import { fallsBackToDefault } from '../content/repo-read'
import type { ResolvedConfig } from '../content/resolve'
import { OFF_SITE_ROBOTS } from './crawl'
import type { RouteDef } from './router'
import { urlFor } from './router'
import { type ListRoute, listRouteOf, type Theme } from './theme'

/** A route the search page reads: an item route of a collection with searchable fields. */
export interface SearchedRoute {
  routeKey: string
  collection: string
  slugField: string
}

/** A static or list route of the pages sitemap, with its path in each locale it has one in. */
export interface SitemapRoute {
  key: string
  /** locale → path (page 1). */
  paths: Record<string, string>
}

/** What the config, the routes and the theme give once, for every request to read. */
export interface Precomputed {
  searched: SearchedRoute[]
  sitemapRoutes: SitemapRoute[]
  /** How each list route the theme renders reads its pages, by route key. */
  lists: Readonly<Record<string, ListRoute>>
  /** The headers of every admin URL. */
  adminHeaders: Readonly<Record<string, string>>
  /** The `robots.txt` bodies: for the site host when indexable, and for everything else. */
  robots: { indexable: string; closed: string }
  /** One formatter per available locale (`dateStyle: 'medium'`, UTC). */
  dateFormats: Map<string, Intl.DateTimeFormat>
}

/** The item routes the search page reads, in route table order. */
export function searchedRoutes(config: ResolvedConfig, routes: RouteDef[]): SearchedRoute[] {
  return routes.flatMap((route) => {
    const col =
      route.kind === 'item' && route.collection !== null
        ? config.collections.get(route.collection)
        : undefined
    return col !== undefined && col.searchableFields.length > 0 && col.slugField !== null
      ? [{ routeKey: route.key, collection: col.name, slugField: col.slugField }]
      : []
  })
}

/**
 * Builds the tables once, at app creation (module scope of the generated entry). No I/O, no
 * randomness and no clock: the Workers runtime refuses them at global scope. `theme` is the
 * theme the routes come from (its list routes' page sizes and counts).
 */
export function precompute(
  config: ResolvedConfig,
  routes: RouteDef[],
  theme?: Theme,
): Readonly<Precomputed> {
  const sitemapRoutes = routes
    .filter((r) => (r.kind === 'static' || r.kind === 'list') && r.sitemap !== false)
    .map((r) => ({
      key: r.key,
      paths: Object.fromEntries(
        Object.keys(r.paths).map((locale) => [locale, urlFor(routes, config, r.key, locale)]),
      ),
    }))
  const lists: Record<string, ListRoute> = {}
  for (const route of routes) {
    const def = theme?.routes[route.key]
    if (route.kind === 'list' && def !== undefined) {
      const col = route.collection === null ? undefined : config.collections.get(route.collection)
      const fallback = col !== undefined && fallsBackToDefault(col)
      lists[route.key] = Object.freeze(
        listRouteOf(def, config.limits.listPageSize, config.platform, fallback),
      )
    }
  }
  const dateFormats = new Map<string, Intl.DateTimeFormat>()
  for (const locale of config.locales.available) {
    dateFormats.set(
      locale,
      new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }),
    )
  }
  return Object.freeze({
    searched: searchedRoutes(config, routes),
    sitemapRoutes,
    lists: Object.freeze(lists),
    adminHeaders: Object.freeze(adminHeaders(config)),
    robots: {
      indexable: `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${config.site.origin}/sitemap.xml`,
      closed: OFF_SITE_ROBOTS,
    },
    dateFormats,
  })
}
