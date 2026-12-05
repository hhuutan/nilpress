import type { ContentRepo } from '../content/repo'
import type { ResolvedConfig } from '../content/resolve'
import { buildFeed, feedReads, feedSettings } from './feed'
import { DataLoader } from './loader'
import { PathIndex } from './paths'
import type { Precomputed } from './precompute'
import { planReads, runPagePlan } from './read-plan'
import type { RouteDef } from './router'
import {
  collectionSitemap,
  itemCollections,
  pagesSitemap,
  parseCollectionSitemap,
  sitemapIndex,
} from './sitemap'
import type { Theme } from './theme'

export const TEXT = 'text/plain; charset=utf-8'
const XML = 'application/xml; charset=utf-8'
const ATOM = 'application/atom+xml; charset=utf-8'

/** `robots.txt` on any host other than the site host, and on a site that is not indexable. */
export const OFF_SITE_ROBOTS = 'User-agent: *\nDisallow: /'

/** A robots.txt, sitemap or feed, as the edge cache stores it. */
export interface CrawlDocument {
  body: string
  contentType: string
  /** Cache tags, host-prefixed as `DataLoader.tags()` gives them. */
  tags: string[]
}

/** What building a crawl document needs per request. */
export interface CrawlDeps {
  db: D1Database
  repo: ContentRepo
  /** The hostname of `site.url`, which cache tags start with. */
  host: string
}

/** Builds a crawl document, or gives `null` when it does not exist (a 404). */
export type CrawlBuilder = (deps: CrawlDeps) => Promise<CrawlDocument | null>

/**
 * The site-host crawl documents: `/robots.txt`, `/sitemap.xml`, `/sitemap-pages.xml`,
 * `/sitemap-<collection>-<locale>-<n>.xml` and the theme's feed. Returns the builder of the
 * document `pathname` names, or `null` when it names none (normal routing goes on). Any other
 * `/sitemap-*.xml` path is claimed and builds `null`.
 */
export function crawlRouter(
  config: ResolvedConfig,
  theme: Theme,
  table: RouteDef[],
  now: () => string,
  pre: Readonly<Precomputed>,
): (pathname: string) => CrawlBuilder | null {
  const feed = feedSettings(theme, table)
  const pathIndex = (db: D1Database) => new PathIndex(db, config, table, now)
  // A site kept out of search engines disallows everything and links no sitemap.
  const robots = config.site.indexable ? pre.robots.indexable : pre.robots.closed

  return (pathname) => {
    if (pathname === '/robots.txt') {
      return async ({ host }) => ({
        body: robots,
        contentType: TEXT,
        tags: [`${host}:p:/robots.txt`],
      })
    }
    if (pathname === '/sitemap.xml') {
      return async ({ db, host }) => ({
        body: await sitemapIndex(config, table, pathIndex(db)),
        contentType: XML,
        tags: [...itemCollections(table).map((c) => `${host}:c:${c}`), `${host}:p:/sitemap.xml`],
      })
    }
    if (pathname === '/sitemap-pages.xml') {
      return async ({ host }) => ({
        body: pagesSitemap(config, pre.sitemapRoutes),
        contentType: XML,
        tags: [`${host}:p:/sitemap-pages.xml`],
      })
    }
    if (feed !== null && pathname === feed.path) {
      return async ({ db, repo, host }) => {
        const live = () => false
        const loader = new DataLoader(repo, config, live, host)
        const locale = config.locales.default
        const specs = feedReads(config, feed)
        loader.seed(await runPagePlan(db, planReads({ config, locale, draftFor: live, specs })))
        const body = await buildFeed({ config, table, feed, loader, now })
        return { body, contentType: ATOM, tags: loader.tags() }
      }
    }
    if (!/^\/sitemap-[^/]*\.xml$/.test(pathname)) return null
    const ref = parseCollectionSitemap(config, table, pathname)
    if (ref === null) return async () => null
    return async ({ db, host }) => {
      const body = await collectionSitemap(config, pathIndex(db), ref)
      if (body === null) return null
      return { body, contentType: XML, tags: [`${host}:c:${ref.collection}`] }
    }
  }
}
