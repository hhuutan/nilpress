import type { Context, MiddlewareHandler } from 'hono'
import { schemaOutOfDateLog } from '../api/errors'
import { canEditCollection } from '../api/permissions'
import type { NilpressAppEnv, NilpressEnv } from '../app'
import type { Principal } from '../auth/principal'
import type { ResolvedConfig } from '../content/resolve'
import { turnstileSiteKey } from '../forms/intake'
import { afterResponse } from '../util/after-response'
import {
  BROWSER_CACHE_CONTROL,
  cacheKey,
  cacheTagHeader,
  defaultCache,
  EdgeCache,
  isShortTtl,
  type KeptParams,
  keptParams,
  versionedKey,
} from './cache'
import { type CrawlBuilder, crawlRouter, OFF_SITE_ROBOTS, TEXT } from './crawl'
import { DataLoader } from './loader'
import type { Precomputed } from './precompute'
import type { PurgeClient } from './purge'
import { discoverReads, discoverTargets, planPageReads, runPagePlan } from './read-plan'
import { type RedirectLookup, RedirectStore } from './redirects'
import { renderRoute, renderStatusPage, statusMatch } from './render'
import {
  decodePath,
  matchRoute,
  type RouteDef,
  type RouteMatch,
  trailingSlashTarget,
} from './router'
import { createRenderContext, type RenderContext, type Theme } from './theme'

export interface PublicHandlerOptions {
  /** The route table of the config and theme, built once per app. */
  table: RouteDef[]
  /** The tables built once at app creation. */
  precomputed: Readonly<Precomputed>
  /** The clock of the redirect store. */
  now: () => string
  /** The edge cache. Defaults to `caches.default`. */
  cache?: Cache | undefined
  /** Appended to every cache key as `nv=<value>`; changing it misses all earlier entries. */
  cacheVersion?: string | undefined
  /** The build's asset manifest, for `ctx.asset`. */
  assetManifest?: Record<string, string> | undefined
  /** The purge client of a request's bindings; without one, pages get the short TTL. */
  purgeClientFor: (env: NilpressEnv) => PurgeClient | null
  /** Development mode: the page's loader warns about theme reads that may scan. */
  dev?: boolean | undefined
}

type PublicContext = Context<NilpressAppEnv>

const HTML = 'text/html; charset=utf-8'
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
}

/** The answer to a public page that failed to render. */
const ERROR_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<meta name="robots" content="noindex"><title>Something went wrong</title></head>' +
  '<body><h1>Something went wrong</h1><p>Please try again later.</p></body></html>'

/** Whether a request to `host` belongs on the site host: `www.` added or removed. */
export function isAlternateHost(host: string, siteHost: string): boolean {
  if (siteHost.startsWith('www.')) return host === siteHost.slice(4)
  return host === `www.${siteHost}`
}

/**
 * The collections (and singletons) `principal` sees as drafts in a preview: those it holds
 * `update` or `publish` on. Always false for anonymous visitors.
 */
export function previewScope(
  config: ResolvedConfig,
  principal: Principal,
): (collection: string) => boolean {
  return (collection) => {
    const col = config.collections.get(collection)
    return col !== undefined && canEditCollection(principal, col)
  }
}

/**
 * Whether `principal` may preview `route`: its collection must be in the preview scope, or,
 * for routes without one (static, search), at least one collection.
 */
export function canPreview(config: ResolvedConfig, principal: Principal, route: RouteDef): boolean {
  const scope = previewScope(config, principal)
  if (route.collection !== null) return scope(route.collection)
  return [...config.collections.keys()].some(scope)
}

/**
 * The public site: canonical host and trailing-slash redirects, then the matched page through
 * the edge cache, or a redirect row, a 410 or a 404 for unmatched paths. Mount for `GET`
 * after the API routes; `HEAD` gets the same response without a body. Paths under `/api`
 * fall through to the app's not-found handler.
 */
export function publicHandler(
  config: ResolvedConfig,
  theme: Theme,
  opts: PublicHandlerOptions,
): MiddlewareHandler<NilpressAppEnv> {
  const { table, now } = opts
  /** The hostname of `site.url`, which cache tags use and request hosts are compared with. */
  const siteHost = new URL(config.site.origin).hostname
  const crawlDocument = crawlRouter(config, theme, table, now, opts.precomputed)

  /** Headers of every public response; `noindex` off the site host and on previews. */
  function baseHeaders(noindex: boolean): Headers {
    const headers = new Headers({ ...SECURITY_HEADERS, 'Cache-Control': BROWSER_CACHE_CONTROL })
    if (noindex) headers.set('X-Robots-Tag', 'noindex')
    return headers
  }

  /**
   * `location` as a header value: always ASCII, percent-encoded by the URL parser, so a value
   * from stored data can never make the response fail. A path stays relative to the site, with
   * leading slashes collapsed so it can never read as another host.
   */
  function locationHeader(location: string): string {
    if (!location.startsWith('/')) return new URL(location).href
    const url = new URL(location, config.site.origin)
    return `${url.pathname.replace(/^\/+/, '/')}${url.search}${url.hash}`
  }

  function redirect(status: 301 | 302, location: string, headers: Headers): Response {
    headers.set('Location', locationHeader(location))
    return new Response(null, { status, headers })
  }

  function html(body: string, status: number, headers: Headers, cache: string): Response {
    return send(body, HTML, status, headers, cache)
  }

  function send(
    body: string,
    type: string,
    status: number,
    headers: Headers,
    cache: string,
  ): Response {
    headers.set('Content-Type', type)
    headers.set('x-nilpress-cache', cache)
    return new Response(body, { status, headers })
  }

  /** The edge cache for a request; short TTL without a purge client or on `*.workers.dev`. */
  function edgeFor(c: PublicContext, url: URL): EdgeCache {
    return new EdgeCache(opts.cache ?? defaultCache(), {
      host: siteHost,
      maxAgeSeconds: config.cache.maxAgeSeconds,
      shortTtl: isShortTtl(opts.purgeClientFor(c.env), url),
    })
  }

  /** The `Cache-Tag` of a response; none when the tags do not fit (the page is not stored). */
  function setCacheTag(headers: Headers, tags: string[]): void {
    const header = cacheTagHeader(siteHost, tags)
    if (header !== null) headers.set('Cache-Tag', header)
  }

  /** A cached response as served: robots header per request, since entries are host-free. */
  function served(hit: Response, robots: string | null): Response {
    if (robots !== null) hit.headers.set('X-Robots-Tag', robots)
    hit.headers.set('x-nilpress-cache', 'HIT')
    return hit
  }

  /**
   * The edge cache entry of `key`, or null: always null on a cache-bypassed render of the bench
   * suite, which never reads the cache.
   */
  async function lookup(c: PublicContext, edge: EdgeCache, key: string): Promise<Response | null> {
    return c.get('benchBypass') === true ? null : edge.get(key)
  }

  /** How a rendered response is marked: `BYPASS` on a cache-bypassed render, else `MISS`. */
  function rendered(c: PublicContext): 'BYPASS' | 'MISS' {
    return c.get('benchBypass') === true ? 'BYPASS' : 'MISS'
  }

  /**
   * Store a 200 response in the background, unless it was produced for a signed-in principal
   * (such a response never seeds the shared cache) or is a cache-bypassed render of the bench
   * suite.
   */
  async function store(
    c: PublicContext,
    edge: EdgeCache,
    key: string,
    page: { status: number; body: string; type: string; tags: string[] },
  ): Promise<void> {
    if (c.get('principal').kind !== 'anonymous' || c.get('benchBypass') === true) return
    const stored = edge.put(key, {
      status: page.status,
      html: page.body,
      tags: page.tags,
      headers: { ...SECURITY_HEADERS, 'Content-Type': page.type },
    })
    await afterResponse(
      c,
      stored.catch((err) => console.error(`Edge cache put failed for ${key}`, err)),
    )
  }

  /**
   * A robots.txt, sitemap or feed through the edge cache, keyed by the site origin and path
   * (no params). A document that does not exist gets the normal 404 path.
   */
  async function crawl(
    c: PublicContext,
    url: URL,
    build: CrawlBuilder,
    headers: Headers,
    offSite: boolean,
  ): Promise<Response> {
    const edge = edgeFor(c, url)
    const key = versionedKey(
      `${config.site.origin}${url.pathname}`,
      new URLSearchParams(),
      opts.cacheVersion,
    )
    const hit = await lookup(c, edge, key)
    if (hit !== null) return served(hit, offSite ? 'noindex' : null)
    const doc = await build({ db: c.env.DB, repo: c.get('repo'), host: siteHost })
    if (doc === null) return unmatched(c, url, headers)
    setCacheTag(headers, doc.tags)
    await store(c, edge, key, {
      status: 200,
      body: doc.body,
      type: doc.contentType,
      tags: doc.tags,
    })
    return send(doc.body, doc.contentType, 200, headers, rendered(c))
  }

  /** The preview scope of the request's principal, or live reads only. */
  function draftsFor(c: PublicContext, preview: boolean): (collection: string) => boolean {
    return preview ? previewScope(config, c.get('principal')) : () => false
  }

  /**
   * The loader and render context of a page, the loader seeded with the page's reads, done in
   * one planned D1 batch, two for a preview (`planPageReads`): the route's own reads, those its
   * `load` makes up front, the relation targets of an item it reads, and with `redirectPath`
   * (status pages) the redirect row of that path.
   */
  async function prepare(
    c: PublicContext,
    match: RouteMatch,
    read: { preview: boolean; params: KeptParams } | { preview: false; redirectPath: string },
  ): Promise<{ loader: DataLoader; ctx: RenderContext; redirect: RedirectLookup | null }> {
    const draftFor = draftsFor(c, read.preview)
    const loader = new DataLoader(c.get('repo'), config, draftFor, siteHost, match.locale, {
      dev: opts.dev,
    })
    const params = 'params' in read ? read.params : undefined
    const context = () =>
      createRenderContext({
        config,
        table,
        theme,
        match,
        ...(params === undefined
          ? {}
          : { page: params.page, query: params.q === undefined ? {} : { q: params.q } }),
        preview: read.preview,
        media: loader.media,
        turnstileSiteKey: turnstileSiteKey(c.env),
        assetManifest: opts.assetManifest,
      })
    const load = params === undefined ? undefined : theme.routes[match.route.key]?.load
    const query: Record<string, string> = {}
    if (params !== undefined && params.page > 1) query.page = String(params.page)
    if (params?.q !== undefined) query.q = params.q
    const { route } = match
    const plan = planPageReads({
      config,
      precomputed: opts.precomputed,
      match,
      locale: match.locale,
      draftFor,
      query,
      // A context of its own: `load` may set SEO values or add head elements.
      extra: load === undefined ? [] : await discoverReads(load, context()),
      // An item's relation targets: only those `load` reads.
      targetLimits:
        load === undefined || route.kind !== 'item' || route.collection === null
          ? null
          : await discoverTargets(load, context(), config, route.collection),
      ...('redirectPath' in read ? { redirectPath: read.redirectPath } : {}),
      preview: read.preview,
    })
    const reads = await runPagePlan(c.env.DB, plan)
    loader.seed(reads)
    return { loader, ctx: context(), redirect: reads.redirect }
  }

  /** Render a matched route; the loader is returned for the 404 path's status page. */
  async function render(c: PublicContext, match: RouteMatch, params: KeptParams, preview: boolean) {
    const { loader, ctx } = await prepare(c, match, { preview, params })
    const page = await renderRoute({
      theme,
      match,
      loader,
      ctx,
      searched: opts.precomputed.searched,
    })
    return { ...page, loader }
  }

  /** A status page, through a loader that holds its reads (the settings) already. */
  function statusPage(
    c: PublicContext,
    match: RouteMatch,
    status: 404 | 410,
    preview: boolean,
    loader: DataLoader,
  ) {
    const ctx = createRenderContext({
      config,
      table,
      theme,
      match,
      preview,
      media: loader.media,
      turnstileSiteKey: turnstileSiteKey(c.env),
      assetManifest: opts.assetManifest,
    })
    return renderStatusPage({ theme, loader, ctx, status })
  }

  /**
   * The 404 path: the redirect row of the request path gives a 301/302, a 410 row
   * the `gone` page; `null` when there is no row. Never cached. `loader` holds the reads of the
   * 404 page already.
   */
  async function fromRedirects(
    c: PublicContext,
    url: URL,
    match: RouteMatch,
    headers: Headers,
    preview: boolean,
    loader: DataLoader,
    row?: RedirectLookup | null,
  ): Promise<Response | null> {
    const found =
      row === undefined
        ? await new RedirectStore(c.env.DB, now).lookup(decodePath(url.pathname))
        : row
    if (found === null) return null
    if (found.code !== 410) {
      if (found.to === null) return null
      try {
        return redirect(found.code, found.to, headers)
      } catch (err) {
        // A stored target that does not parse as a URL: answer as if there were no row.
        console.error(`Invalid redirect target for ${url.pathname}`, err)
        return null
      }
    }
    const page = await statusPage(c, match, 410, preview, loader)
    return html(page.html, page.status, headers, preview ? 'BYPASS' : 'MISS')
  }

  /** A path no route matches: a redirect row, or the 404 page. */
  async function unmatched(c: PublicContext, url: URL, headers: Headers): Promise<Response> {
    const match = statusMatch(config, url.pathname)
    // The redirect row is read with the status page's own reads.
    const { loader, redirect: row } = await prepare(c, match, {
      preview: false,
      redirectPath: decodePath(url.pathname),
    })
    const routed = await fromRedirects(c, url, match, headers, false, loader, row)
    if (routed !== null) return routed
    const page = await statusPage(c, match, 404, false, loader)
    return html(page.html, page.status, headers, 'MISS')
  }

  async function respond(c: PublicContext, url: URL): Promise<Response> {
    const offSite = url.hostname !== siteHost
    const headers = baseHeaders(offSite)

    if (isAlternateHost(url.hostname, siteHost)) {
      return redirect(301, `${config.site.origin}${url.pathname}${url.search}`, headers)
    }
    const slashed = trailingSlashTarget(config.site.trailingSlash, url.pathname)
    if (slashed !== null) return redirect(301, `${slashed}${url.search}`, headers)

    if (offSite && url.pathname === '/robots.txt') {
      // Never through the cache: its entry belongs to the site host's robots.txt.
      headers.set('Cache-Control', 'no-store')
      return send(OFF_SITE_ROBOTS, TEXT, 200, headers, 'BYPASS')
    }
    const build = crawlDocument(url.pathname)
    if (build !== null) return crawl(c, url, build, headers, offSite)

    const match = matchRoute(table, config, url.pathname)
    if (match === null) return unmatched(c, url, headers)

    const principal = c.get('principal')
    const params = keptParams(url, match.route)
    if (url.searchParams.get('preview') === '1' && canPreview(config, principal, match.route)) {
      headers.set('Cache-Control', 'private, no-store')
      headers.set('X-Robots-Tag', 'noindex')
      const page = await render(c, match, params, true)
      if (page.status === 404) {
        const routed = await fromRedirects(c, url, match, headers, true, page.loader)
        if (routed !== null) return routed
      }
      return html(page.html, page.status, headers, 'BYPASS')
    }

    // Search result pages are not indexed, but their links are followed.
    let robots: string | null = offSite ? 'noindex' : null
    if (!offSite && match.route.kind === 'search') robots = 'noindex, follow'
    if (robots !== null) headers.set('X-Robots-Tag', robots)
    const edge = edgeFor(c, url)
    const key = cacheKey(config, table, match, params, opts.cacheVersion)
    const hit = await lookup(c, edge, key)
    if (hit !== null) return served(hit, robots)

    const page = await render(c, match, params, false)
    if (page.status === 404) {
      // A matched pattern can still be an old or removed path (a changed slug, an unpublished
      // entry), so the 404 path consults the redirect rows too.
      return (
        (await fromRedirects(c, url, match, headers, false, page.loader)) ??
        html(page.html, page.status, headers, 'MISS')
      )
    }
    setCacheTag(headers, page.tags)
    await store(c, edge, key, { status: page.status, body: page.html, type: HTML, tags: page.tags })
    return html(page.html, page.status, headers, rendered(c))
  }

  return async (c, next) => {
    const url = new URL(c.req.url)
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return next()
    // Setting `c.res` merges in what earlier middleware put on the response; public responses
    // are shared, so any cookie among it goes.
    try {
      c.res = await respond(c, url)
    } catch (err) {
      // The theme may be the cause, so the page is fixed text: no theme, no error detail.
      const schemaLog = schemaOutOfDateLog(err)
      if (schemaLog === null) console.error(`Render failed for ${url.pathname}`, err)
      else console.error(schemaLog)
      c.res = new Response(ERROR_PAGE, {
        status: schemaLog === null ? 500 : 503,
        headers: {
          ...SECURITY_HEADERS,
          'Content-Type': HTML,
          'Cache-Control': 'no-store',
          'x-nilpress-cache': 'MISS',
        },
      })
    }
    c.res.headers.delete('Set-Cookie')
  }
}
