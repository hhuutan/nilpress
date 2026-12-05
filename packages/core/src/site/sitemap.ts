import type { ResolvedConfig } from '../content/resolve'
import { xmlEscape } from '../util/xml'
import type { PathIndex } from './paths'
import type { SitemapRoute } from './precompute'
import type { RouteDef } from './router'
import { eachHreflang, hreflangPairs } from './seo'

const SITEMAP_NS = 'http://www.sitemaps.org/schemas/sitemap/0.9'
const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const XML_DECL = '<?xml version="1.0" encoding="UTF-8"?>\n'

/** One `<url>` of a urlset: absolute URLs only. */
export interface SitemapUrl {
  loc: string
  /** `YYYY-MM-DD`, or `null` for none. */
  lastmod: string | null
  /** `[hreflang, absolute URL]` pairs, written as `xhtml:link` alternates. */
  alternates: [string, string][]
}

/** The `YYYY-MM-DD` date of an ISO timestamp, or `null` when it does not start with one. */
export function lastmodOf(timestamp: string): string | null {
  return LEADING_DATE.test(timestamp) ? timestamp.slice(0, 10) : null
}

const LEADING_DATE = /^\d{4}-\d{2}-\d{2}/

/** A sitemap index of the sitemaps at `locs` (absolute URLs). */
export function sitemapIndexXml(locs: string[]): string {
  const items = locs.map((loc) => `<sitemap><loc>${xmlEscape(loc)}</loc></sitemap>`)
  return `${XML_DECL}<sitemapindex xmlns="${SITEMAP_NS}">${items.join('\n')}</sitemapindex>\n`
}

const URLSET_OPEN = `${XML_DECL}<urlset xmlns="${SITEMAP_NS}" xmlns:xhtml="${XHTML_NS}">`
const URLSET_CLOSE = '</urlset>\n'

/** The `xhtml:link` alternates of a `<url>`: `[hreflang, href]` pairs, both escaped. */
function alternateLinks(pairs: readonly (readonly [string, string])[]): string {
  let out = ''
  for (const [hreflang, href] of pairs) {
    out += `<xhtml:link rel="alternate" hreflang="${hreflang}" href="${href}"/>`
  }
  return out
}

/** One `<url>` element: `loc` escaped, `lastmod` a `YYYY-MM-DD` date (or `null`). */
function urlElement(loc: string, lastmod: string | null, links: string): string {
  return `<url><loc>${loc}</loc>${lastmod === null ? '' : `<lastmod>${lastmod}</lastmod>`}${links}</url>`
}

/** A urlset of `urls`, with the `xhtml` namespace for hreflang alternates. */
export function urlsetXml(urls: SitemapUrl[]): string {
  const items = urls.map((u) =>
    urlElement(
      xmlEscape(u.loc),
      u.lastmod === null ? null : xmlEscape(u.lastmod),
      alternateLinks(u.alternates.map(([l, href]) => [xmlEscape(l), xmlEscape(href)] as const)),
    ),
  )
  return `${URLSET_OPEN}${items.join('\n')}${URLSET_CLOSE}`
}

/** A collection sitemap: one locale of one collection, chunk `n` (from 1). */
export interface CollectionSitemapRef {
  collection: string
  locale: string
  n: number
}

/** The collections with an item route, in route table (config) order. */
export function itemCollections(table: RouteDef[]): string[] {
  return table.flatMap((r) => (r.kind === 'item' && r.collection !== null ? [r.collection] : []))
}

/** The path of a collection sitemap. */
export const collectionSitemapPath = (ref: CollectionSitemapRef) =>
  `/sitemap-${ref.collection}-${ref.locale}-${ref.n}.xml`

/**
 * The collection sitemap `pathname` names (`/sitemap-<collection>-<locale>-<n>.xml`, `n` a
 * positive integer without leading zeros), or `null` when it names none: malformed, or an
 * unknown locale or collection without an item route.
 */
export function parseCollectionSitemap(
  config: ResolvedConfig,
  table: RouteDef[],
  pathname: string,
): CollectionSitemapRef | null {
  const m = /^\/sitemap-(.+)-([1-9][0-9]*)\.xml$/.exec(pathname)
  if (m === null) return null
  const [, name, digits] = m as unknown as [string, string, string]
  const n = Number(digits)
  if (!Number.isSafeInteger(n)) return null
  // Names and locales can contain `-`, so match the whole `<collection>-<locale>` pair.
  for (const collection of itemCollections(table)) {
    for (const locale of config.locales.available) {
      if (name === `${collection}-${locale}`) return { collection, locale, n }
    }
  }
  return null
}

/**
 * The sitemap index: the pages sitemap, then each chunk of each collection sitemap (at least
 * chunk 1 of every item-route collection in every locale).
 */
export async function sitemapIndex(
  config: ResolvedConfig,
  table: RouteDef[],
  paths: PathIndex,
): Promise<string> {
  const counts = new Map(
    (await paths.counts()).map((c) => [`${c.collection}\n${c.locale}`, c.count]),
  )
  const origin = config.site.origin
  const locs = [`${origin}/sitemap-pages.xml`]
  for (const collection of itemCollections(table)) {
    for (const locale of config.locales.available) {
      const count = counts.get(`${collection}\n${locale}`) ?? 0
      const chunks = Math.max(1, Math.ceil(count / config.limits.sitemapChunk))
      for (let n = 1; n <= chunks; n++) {
        locs.push(origin + collectionSitemapPath({ collection, locale, n }))
      }
    }
  }
  return sitemapIndexXml(locs)
}

/** The absolute `[hreflang, URL]` alternates of a page that exists at `paths`. */
function absoluteAlternates(config: ResolvedConfig, paths: Record<string, string>) {
  return hreflangPairs(config.locales, paths).map(([hreflang, path]): [string, string] => [
    hreflang,
    config.site.origin + path,
  ])
}

/** The pages sitemap: every static theme route and collection list route (page 1), per locale. */
export function pagesSitemap(config: ResolvedConfig, routes: readonly SitemapRoute[]): string {
  const urls: SitemapUrl[] = []
  for (const { paths } of routes) {
    const alternates = absoluteAlternates(config, paths)
    for (const locale of config.locales.available) {
      const path = paths[locale]
      if (path !== undefined)
        urls.push({ loc: config.site.origin + path, lastmod: null, alternates })
    }
  }
  return urlsetXml(urls)
}

/**
 * Chunk `ref.n` of a collection sitemap: its indexable published paths with their last
 * modification date and alternates. `null` past the last chunk (chunk 1 always exists).
 *
 * A chunk holds up to `limits.sitemapChunk` URLs, so it is written in one pass over the rows
 * as read, with one reused array of alternates and each path escaped once.
 */
export async function collectionSitemap(
  config: ResolvedConfig,
  paths: PathIndex,
  ref: CollectionSitemapRef,
): Promise<string | null> {
  const rows = await paths.listAlternateRows(ref.collection, ref.locale, {
    offset: (ref.n - 1) * config.limits.sitemapChunk,
    limit: config.limits.sitemapChunk,
  })
  if (rows.length === 0 && ref.n > 1) return null
  const origin = xmlEscape(config.site.origin)
  const { available } = config.locales
  const columns = available.map((_, i) => `alt_${i}` as const)
  const hreflangs = available.map(xmlEscape)
  const own = available.indexOf(ref.locale)
  // The entry's absolute, escaped URL in each locale (`undefined` where it has none).
  const urls: (string | undefined)[] = available.map(() => undefined)
  let links = ''
  const link = (i: number, url: string) => {
    const hreflang = i < 0 ? 'x-default' : hreflangs[i]
    links += `<xhtml:link rel="alternate" hreflang="${hreflang}" href="${url}"/>`
  }
  let body = ''
  for (const row of rows) {
    for (let i = 0; i < columns.length; i++) {
      const alt = row[columns[i] as `alt_${number}`]
      urls[i] = alt === null || alt === undefined ? undefined : origin + xmlEscape(alt)
    }
    links = ''
    eachHreflang(config.locales, urls, link)
    const loc = urls[own] ?? origin + xmlEscape(row.path)
    if (body !== '') body += '\n'
    body += urlElement(loc, lastmodOf(row.updated_at ?? ''), links)
  }
  return `${URLSET_OPEN}${body}${URLSET_CLOSE}`
}
