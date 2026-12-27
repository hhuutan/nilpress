import type { Context, MiddlewareHandler } from 'hono'
import type { NilpressAppEnv, NilpressEnv } from '../app'
import { SESSION_COOKIE } from '../auth/sessions'
import type { ResolvedCollection, ResolvedConfig } from '../content/resolve'
import {
  BROWSER_CACHE_CONTROL,
  cacheTagHeader,
  defaultCache,
  EdgeCache,
  isShortTtl,
  versionedKey,
} from '../site/cache'
import type { PurgeClient } from '../site/purge'
import { afterResponse } from '../util/after-response'
import { foldText } from '../util/text'

/** The query params the content read routes depend on, besides `where[<field>]`. */
const KEPT_PARAMS = new Set(['locale', 'sort', 'limit', 'offset', 'after', 'q', 'ids', 'count'])
const WHERE_PARAM = /^where\[.+\]$/
const JSON_HEADERS = { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' }

/**
 * The cache key of an anonymous API read: the site origin, the path and the params the routes
 * read (`locale`, `sort`, `limit`, `offset`, `after`, `q` folded, `ids`, `count`,
 * `where[<field>]`) in name order, then `nv=<cacheVersion>` when set. Every other param is
 * dropped, since no route reads it.
 */
export function apiCacheKey(config: ResolvedConfig, url: URL, cacheVersion?: string): string {
  const search = new URLSearchParams()
  for (const [name, value] of url.searchParams) {
    if (name === 'q') search.append(name, foldText(value))
    else if (KEPT_PARAMS.has(name) || WHERE_PARAM.test(name)) search.append(name, value)
  }
  search.sort()
  return versionedKey(`${config.site.origin}${url.pathname}`, search, cacheVersion)
}

/** Whether a `Cookie` header names the session cookie, whatever its value. */
function hasSessionCookie(header: string | undefined): boolean {
  if (header === undefined) return false
  return header.split(';').some((part) => part.split('=', 1)[0]?.trim() === SESSION_COOKIE)
}

export interface ApiCacheOptions {
  /** The edge cache. Defaults to `caches.default`. */
  cache?: Cache | undefined
  /** Appended to every cache key as `nv=<value>`. */
  cacheVersion?: string | undefined
  /** The purge client of a request's bindings; without one, entries get the short TTL. */
  purgeClientFor: (env: NilpressEnv) => PurgeClient | null
}

/** The read route a cache middleware sits on. */
export type ApiRead = 'list' | 'item' | 'singleton'

type Ctx = Context<NilpressAppEnv>

/**
 * The edge cache of anonymous API reads (docs/configuration.md, `cache`), as middleware for the
 * list, item and singleton routes. Only a read of live content in a public collection, by an
 * anonymous principal, without an `Authorization` header or a session cookie (even one that
 * resolves to no one) is served from or stored in the cache; every other request runs the route
 * as is, marked `x-nilpress-cache: BYPASS`. Only 200 responses are stored, tagged like pages
 * (`c:<collection>` for a list, `e:<collection>:<id>` for an item, `s:<name>` for a
 * singleton), so the content and media purges reach them.
 *
 * A cache-bypassed render of the bench suite (`benchBypass`, read as anonymous) of such a read
 * runs the route as a MISS would, with the same headers, but neither reads nor stores the
 * entry, and is marked `x-nilpress-cache: BYPASS`.
 */
export function apiCache(
  config: ResolvedConfig,
  opts: ApiCacheOptions,
): (read: ApiRead) => MiddlewareHandler<NilpressAppEnv> {
  const siteHost = new URL(config.site.origin).hostname

  /** The collection a read names, when the request may use the shared cache. */
  function cacheableCollection(c: Ctx, read: ApiRead): ResolvedCollection | null {
    const col = config.collections.get(c.req.param(read === 'singleton' ? 's' : 'c') ?? '')
    if (col === undefined || col.singleton !== (read === 'singleton')) return null
    if (col.access.read !== 'public') return null
    const version = c.req.query('version')
    if (version !== undefined && version !== 'live') return null
    // Its token chose the bypass; the request reads as anonymous and stores nothing.
    if (c.get('benchBypass') === true) return col
    if (c.get('principal').kind !== 'anonymous') return null
    if (c.req.header('authorization') !== undefined) return null
    if (hasSessionCookie(c.req.header('cookie'))) return null
    return col
  }

  function tagOf(c: Ctx, read: ApiRead, col: ResolvedCollection): string {
    if (read === 'list') return `${siteHost}:c:${col.name}`
    if (read === 'item') return `${siteHost}:e:${col.name}:${c.req.param('id') ?? ''}`
    return `${siteHost}:s:${col.name}`
  }

  /** The edge cache for a request; short TTL without a purge client or on `*.workers.dev`. */
  function edgeFor(c: Ctx, url: URL): EdgeCache {
    return new EdgeCache(opts.cache ?? defaultCache(), {
      host: siteHost,
      maxAgeSeconds: config.cache.maxAgeSeconds,
      shortTtl: isShortTtl(opts.purgeClientFor(c.env), url),
    })
  }

  return (read) => async (c, next) => {
    const col = cacheableCollection(c, read)
    if (col === null) {
      await next()
      c.res.headers.set('x-nilpress-cache', 'BYPASS')
      return
    }
    const bypass = c.get('benchBypass') === true
    const url = new URL(c.req.url)
    const edge = edgeFor(c, url)
    const key = apiCacheKey(config, url, opts.cacheVersion)
    const hit = bypass ? null : await edge.get(key)
    if (hit !== null) {
      hit.headers.set('x-nilpress-cache', 'HIT')
      return hit
    }

    await next()
    const res = c.res
    res.headers.set('x-nilpress-cache', bypass ? 'BYPASS' : 'MISS')
    if (res.status !== 200) return
    const tags = [tagOf(c, read, col)]
    const body = await res.clone().text()
    for (const [name, value] of Object.entries(JSON_HEADERS)) res.headers.set(name, value)
    res.headers.set('Cache-Control', BROWSER_CACHE_CONTROL)
    const tagHeader = cacheTagHeader(siteHost, tags)
    if (tagHeader !== null) res.headers.set('Cache-Tag', tagHeader)
    if (bypass) return
    const stored = edge.put(key, { status: 200, html: body, tags, headers: JSON_HEADERS })
    await afterResponse(
      c,
      stored.catch((err) => console.error(`Edge cache put failed for ${key}`, err)),
    )
  }
}
