import { ConfigError, type ResolvedConfig } from '../content/resolve'
import { xmlEscape } from '../util/xml'
import type { DataLoader, LoaderListQuery } from './loader'
import type { ReadSpec } from './read-plan'
import { type RouteDef, urlFor } from './router'
import { entryDescription, entryTitle, groupOf, str } from './seo'
import { SITE_SINGLETON } from './settings'
import type { ThemeDef } from './theme'

const ATOM_NS = 'http://www.w3.org/2005/Atom'
const DEFAULT_FEED_PATH = '/feed.xml'
const DEFAULT_FEED_LIMIT = 20
const MAX_FEED_LIMIT = 100

/** A theme's feed with its defaults applied. */
export interface FeedSettings {
  collection: string
  path: string
  limit: number
}

/**
 * The theme's feed with defaults (`/feed.xml`, 20 entries, capped at 100), or `null` when the
 * theme has none. The collection must have an item route, since every entry links to its page.
 */
export function feedSettings(theme: ThemeDef, table: RouteDef[]): FeedSettings | null {
  const feed = theme.feed
  if (feed === undefined) return null
  const problems: string[] = []
  const path = feed.path ?? DEFAULT_FEED_PATH
  if (!path.startsWith('/')) problems.push(`Theme feed path "${path}" must start with "/"`)
  if (!table.some((r) => r.kind === 'item' && r.collection === feed.collection)) {
    problems.push(`Theme feed collection "${feed.collection}" needs an item route`)
  }
  const limit = feed.limit ?? DEFAULT_FEED_LIMIT
  if (!Number.isInteger(limit) || limit < 1) {
    problems.push('Theme feed limit must be a positive integer')
  }
  if (problems.length > 0) throw new ConfigError(problems)
  return { collection: feed.collection, path, limit: Math.min(limit, MAX_FEED_LIMIT) }
}

/** One `<entry>` of an Atom feed. */
export interface AtomEntry {
  title: string
  /** The absolute URL of the entry's page; also its `<id>`. */
  url: string
  updated: string
  summary: string | null
}

/** An Atom feed document. */
export function atomXml(feed: {
  title: string
  /** The absolute URL of the feed itself; also its `<id>`. */
  selfUrl: string
  /** The absolute URL of the site's home page. */
  siteUrl: string
  updated: string
  entries: AtomEntry[]
}): string {
  const x = xmlEscape
  const entries = feed.entries.map((e) => {
    const summary = e.summary === null ? '' : `<summary>${x(e.summary)}</summary>`
    return (
      `<entry><title>${x(e.title)}</title><link href="${x(e.url)}"/><id>${x(e.url)}</id>` +
      `<updated>${x(e.updated)}</updated>${summary}</entry>`
    )
  })
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="${ATOM_NS}">` +
    `<title>${x(feed.title)}</title><id>${x(feed.selfUrl)}</id>` +
    `<link rel="self" href="${x(feed.selfUrl)}"/><link href="${x(feed.siteUrl)}"/>` +
    `<updated>${x(feed.updated)}</updated><author><name>${x(feed.title)}</name></author>\n` +
    `${entries.join('\n')}</feed>\n`
  )
}

/**
 * What the feed reads of an entry: its summary with the documents of its rich-text fields,
 * which `entryDescription` may describe it with (its title, slug, `seo` and text fields are
 * the summary's).
 */
const FEED = 'described'

/** The page of the feed collection the feed lists. */
const feedQuery = (config: ResolvedConfig, feed: FeedSettings): LoaderListQuery => ({
  locale: config.locales.default,
  sort: '-published_at',
  limit: feed.limit,
  count: false,
})

/** What `buildFeed` reads, to plan in one batch (`planReads`): the site settings and the page. */
export function feedReads(config: ResolvedConfig, feed: FeedSettings): ReadSpec[] {
  return [
    { kind: 'singleton', name: SITE_SINGLETON.name, locale: config.locales.default },
    { kind: 'list', collection: feed.collection, query: feedQuery(config, feed), summary: FEED },
  ]
}

/**
 * The Atom feed: the newest `limit` published entries of the feed collection in the default
 * locale, newest first by publish date, without those marked `seo.noindex` (so the feed can
 * hold fewer than `limit`). Titled with the site name. Reads the entries as summaries with
 * their rich-text documents (`FEED`) through `loader`, which records `c:<collection>` and
 * `s:site` (seed it with `feedReads` to read them in one batch).
 */
export async function buildFeed(input: {
  config: ResolvedConfig
  table: RouteDef[]
  feed: FeedSettings
  loader: DataLoader
  now: () => string
}): Promise<string> {
  const { config, table, feed, loader } = input
  const locale = config.locales.default
  const collection = config.collections.get(feed.collection)
  const slugField = collection?.slugField
  const [site, { items }] = await Promise.all([
    loader.singleton(SITE_SINGLETON.name, locale),
    loader.summaries(feed.collection, feedQuery(config, feed), FEED),
  ])
  const entries: AtomEntry[] = []
  for (const view of items) {
    const slug = slugField == null ? null : str(view.fields[slugField])
    if (collection === undefined || slug === null) continue
    if (groupOf(view.fields.seo).noindex === true) continue
    const path = urlFor(table, config, `${feed.collection}:item`, locale, { slug })
    entries.push({
      title: entryTitle(collection, view) ?? slug,
      url: config.site.origin + path,
      updated: view.updatedAt,
      summary: entryDescription(collection, view.fields),
    })
  }
  const latest = entries.reduce<string | null>(
    (max, e) => (max === null || e.updated > max ? e.updated : max),
    null,
  )
  return atomXml({
    title: str(site?.fields.name) ?? config.site.name,
    selfUrl: config.site.origin + feed.path,
    siteUrl: `${config.site.origin}/`,
    updated: latest ?? input.now(),
    entries,
  })
}
