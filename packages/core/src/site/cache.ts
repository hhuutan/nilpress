import type { ResolvedConfig } from '../content/resolve'
import { foldQuery } from '../util/text'
import type { PurgeClient } from './purge'
import { type RouteDef, type RouteMatch, urlFor } from './router'

/** The Worker's default cache. The DOM typings in scope declare `caches` without `default`. */
export const defaultCache = (): Cache => (caches as unknown as { default: Cache }).default

/** `Cache-Control` of every public response sent to a browser: always revalidate. */
export const BROWSER_CACHE_CONTROL = 'public, max-age=0, must-revalidate'

/** The edge TTL in short-TTL mode (no purge token, or a `*.workers.dev` host). */
export const SHORT_TTL_SECONDS = 60

/**
 * Whether a request's edge-cache entries get the short TTL: when no purge client would reach
 * them (`client` is the purge client of the request's bindings), or on a `*.workers.dev` host.
 * Pages, anonymous API reads and media objects all decide by this rule.
 */
export function isShortTtl(client: PurgeClient | null, url: URL): boolean {
  return client === null || url.hostname.endsWith('.workers.dev')
}

/** The edge TTL of an entry: `SHORT_TTL_SECONDS` in short-TTL mode, else `maxAgeSeconds`. */
export const edgeTtlSeconds = (maxAgeSeconds: number, shortTtl: boolean): number =>
  shortTtl ? SHORT_TTL_SECONDS : maxAgeSeconds

/** Cloudflare's limit on the total length of the `Cache-Tag` header. */
const MAX_CACHE_TAG_BYTES = 16 * 1024
const MAX_QUERY_LENGTH = 100
const PAGE_RE = /^[1-9][0-9]*$/

/** The query params a public page depends on; every other param is ignored. */
export interface KeptParams {
  /** List routes: the page number, 1 when absent or invalid. Always 1 on other routes. */
  page: number
  /** Search routes: the folded query, absent when empty. */
  q?: string
}

/**
 * The params of `url` that a page on `route` depends on: `page` on list routes (a positive
 * integer, else 1) and `q` on search routes (folded without control characters, trimmed, at
 * most 100 characters).
 */
export function keptParams(url: URL, route: RouteDef): KeptParams {
  const out: KeptParams = { page: 1 }
  if (route.kind === 'list') {
    const raw = url.searchParams.get('page') ?? ''
    const page = Number(raw)
    if (PAGE_RE.test(raw) && Number.isSafeInteger(page)) out.page = page
  } else if (route.kind === 'search') {
    const q = foldQuery(url.searchParams.get('q') ?? '')
      .slice(0, MAX_QUERY_LENGTH)
      .trim()
    if (q !== '') out.q = q
  }
  return out
}

/**
 * The cache key of a matched page: the site origin, the canonical path of the match (so
 * encoded aliases share an entry) and the kept params in name order (`page=1` is dropped, so
 * it shares the entry of the bare list URL).
 */
export function cacheKey(
  config: ResolvedConfig,
  table: RouteDef[],
  match: RouteMatch,
  params: KeptParams,
  cacheVersion?: string,
): string {
  const path = urlFor(table, config, match.route.key, match.locale, match.params)
  const search = new URLSearchParams()
  if (params.page > 1) search.set('page', String(params.page))
  if (params.q !== undefined) search.set('q', params.q)
  search.sort()
  return versionedKey(`${config.site.origin}${path}`, search, cacheVersion)
}

/** What `CreateAppOptions.cacheVersion` may look like. */
const CACHE_VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/

export const isCacheVersion = (v: string): boolean => CACHE_VERSION_RE.test(v)

/**
 * A cache key: `base`, then the (already sorted) `search` params, then `nv=<cacheVersion>` when
 * a version is set, so bumping the version misses every earlier entry.
 */
export function versionedKey(base: string, search: URLSearchParams, cacheVersion?: string): string {
  const params = new URLSearchParams(search)
  if (cacheVersion !== undefined) params.set('nv', cacheVersion)
  const query = params.toString()
  return query === '' ? base : `${base}?${query}`
}

const byteLength = (s: string) => new TextEncoder().encode(s).length

/**
 * The `Cache-Tag` header for a render's tags, plus `<host>:all`. When the header would
 * exceed 16 KB, entry tags (`<host>:e:<collection>:<id>`) give way to their collection tags;
 * `null` when it is still over 16 KB then (such a response must not be cached, since no purge
 * could reach it).
 */
export function cacheTagHeader(host: string, tags: string[]): string | null {
  const all = `${host}:all`
  const header = [...tags, all].join(',')
  if (byteLength(header) <= MAX_CACHE_TAG_BYTES) return header
  const entryPrefix = `${host}:e:`
  const collapsed = new Set<string>()
  for (const tag of tags) {
    if (!tag.startsWith(entryPrefix)) {
      collapsed.add(tag)
      continue
    }
    const collection = tag.slice(entryPrefix.length).split(':')[0]
    collapsed.add(`${host}:c:${collection}`)
  }
  collapsed.add(all)
  const fallback = [...collapsed].join(',')
  return byteLength(fallback) <= MAX_CACHE_TAG_BYTES ? fallback : null
}

/** A rendered page as the edge cache stores it. */
export interface CacheablePage {
  status: number
  html: string
  tags: string[]
  /** Response headers that do not depend on the request (content type, security headers). */
  headers: Record<string, string>
}

/**
 * The edge cache of public pages. Entries carry `Cache-Control: public, s-maxage=<ttl>` and
 * `Cache-Tag`; reads hand back the browser `Cache-Control` instead. Only status-200 pages
 * whose tags fit in the header are stored.
 */
export class EdgeCache {
  private readonly cache: Cache
  private readonly host: string
  private readonly ttl: number

  constructor(cache: Cache, opts: { host: string; maxAgeSeconds: number; shortTtl: boolean }) {
    this.cache = cache
    this.host = opts.host
    this.ttl = edgeTtlSeconds(opts.maxAgeSeconds, opts.shortTtl)
  }

  async get(key: string): Promise<Response | null> {
    const stored = await this.cache.match(key)
    if (stored === undefined) return null
    const headers = new Headers(stored.headers)
    headers.set('Cache-Control', BROWSER_CACHE_CONTROL)
    return new Response(stored.body, { status: stored.status, headers })
  }

  async put(key: string, page: CacheablePage): Promise<void> {
    if (page.status !== 200) return
    const tags = cacheTagHeader(this.host, page.tags)
    if (tags === null) return
    const headers = new Headers(page.headers)
    headers.set('Cache-Control', `public, s-maxage=${this.ttl}`)
    headers.set('Cache-Tag', tags)
    await this.cache.put(key, new Response(page.html, { status: 200, headers }))
  }
}
