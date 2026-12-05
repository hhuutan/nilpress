import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context } from 'hono'
import { html } from 'hono/html'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, type NilpressAppEnv } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { cacheKey, cacheTagHeader, keptParams } from '../src/site/cache'
import { PathIndex } from '../src/site/paths'
import type { PurgeClient } from '../src/site/purge'
import { RedirectStore } from '../src/site/redirects'
import type { SearchResult } from '../src/site/render'
import { buildRouteTable, matchRoute } from '../src/site/router'
import { defineTheme, themeRouteData } from '../src/site/theme'
import { countDb } from './helpers/count-db'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const input = defineConfig({ ...testConfig, theme: testTheme })
const config = resolveConfig(input)
/** The test theme plus a search page listing result titles. */
const searchInput = defineConfig({
  ...testConfig,
  theme: defineTheme({
    ...testTheme,
    routes: {
      ...testTheme.routes,
      search: {
        path: '/search',
        view: ({ data }) =>
          html`<p class="q">${String(data.q)}</p><ul>${(data.results as SearchResult[]).map(
            (r) => html`<li>${String(r.fields.title)}</li>`,
          )}</ul>`,
      },
    },
  }),
})
const db = env.DB
const SITE = 'https://example.test'
const BROWSER_CC = 'public, max-age=0, must-revalidate'

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}
const repo = new ContentRepo(db, config, { now })

/**
 * `x-test-perms: a,b` → a user holding those permissions (an API token with
 * `x-test-kind: token`); no header → anonymous.
 */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  const kind = c.req.header('x-test-kind') === 'token' ? 'token' : 'user'
  return { kind, id: `${kind}-1`, permissions: new Set(header.split(',').filter(Boolean)) }
}

let cacheCount = 0

interface Setup {
  input?: typeof input
  resolvePrincipal?: (c: Context<NilpressAppEnv>) => Promise<Principal>
  purgeClient?: PurgeClient | null
}

/** An app with a fresh cache of its own. */
async function setup(opts: Setup = {}) {
  cacheCount += 1
  const cache = await caches.open(`test-${cacheCount}`)
  const app = createApp(opts.input ?? input, {
    cache,
    now,
    resolvePrincipal: opts.resolvePrincipal ?? (async (c) => principalFromHeader(c)),
    ...(opts.purgeClient === undefined ? {} : { purgeClient: opts.purgeClient }),
  })
  return { app, cache }
}

type App = Awaited<ReturnType<typeof setup>>['app']

interface Req {
  method?: string
  headers?: Record<string, string>
  body?: string
  env?: Record<string, unknown>
}

/** A request through the app; background work (`waitUntil`) has finished when it returns. */
async function request(app: App, url: string, opts: Req = {}) {
  const ctx = createExecutionContext()
  const res = await app.request(
    url.startsWith('/') ? `${SITE}${url}` : url,
    { method: opts.method ?? 'GET', headers: opts.headers ?? {}, body: opts.body ?? null },
    { ...env, ...opts.env },
    ctx,
  )
  const body = await res.text()
  await waitOnExecutionContext(ctx)
  return { res, body, cache: res.headers.get('x-nilpress-cache') }
}

/** Create a project in English without publishing it. */
async function draftProject(title: string, slug: string, data: Record<string, unknown> = {}) {
  await repo.create('projects', { data, locales: { en: { title, slug } } }, null)
}

/** Create and publish a project in English. */
async function project(title: string, slug: string): Promise<string> {
  const doc = await repo.create('projects', { locales: { en: { title, slug } } }, null)
  await repo.publish('projects', doc.id, ['en'], null)
  return doc.id
}

let helloId = ''

beforeEach(async () => {
  await resetContent(db, config)
  helloId = await project('Hello', 'hello')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('cacheVersion', () => {
  const appOver = (cache: Cache, cacheVersion?: string) =>
    createApp(input, {
      cache,
      now,
      resolvePrincipal: async () => ANONYMOUS,
      ...(cacheVersion === undefined ? {} : { cacheVersion }),
    })

  it('misses entries of another version and hits those of the same one', async () => {
    cacheCount += 1
    const cache = await caches.open(`test-${cacheCount}`)
    expect((await request(appOver(cache, 'a'), '/projects/hello')).cache).toBe('MISS')
    expect((await request(appOver(cache, 'a'), '/projects/hello')).cache).toBe('HIT')
    expect((await request(appOver(cache, 'b'), '/projects/hello')).cache).toBe('MISS')
    expect(await cache.match(`${SITE}/projects/hello?nv=a`)).toBeDefined()
    expect(await cache.match(`${SITE}/projects/hello?nv=b`)).toBeDefined()
    // robots.txt (the crawl key) is versioned too.
    await request(appOver(cache, 'a'), '/robots.txt')
    expect(await cache.match(`${SITE}/robots.txt?nv=a`)).toBeDefined()
  })

  it('a new cache version misses', async () => {
    cacheCount += 1
    const cache = await caches.open(`test-${cacheCount}`)
    await request(appOver(cache, 'a'), '/projects/hello')
    expect((await request(appOver(cache, 'b'), '/projects/hello')).cache).toBe('MISS')
  })

  it('puts nv after the kept params', async () => {
    cacheCount += 1
    const cache = await caches.open(`test-${cacheCount}`)
    await project('Second', 'second')
    await project('Third', 'third')
    await request(appOver(cache, 'v1.2_x-y'), '/projects?page=2')
    expect(await cache.match(`${SITE}/projects?page=2&nv=v1.2_x-y`)).toBeDefined()
  })

  it('rejects a version outside [A-Za-z0-9._-]{1,64}', () => {
    for (const bad of ['a b', '', 'a/b', 'é', 'x'.repeat(65)]) {
      expect(() => createApp(input, { cacheVersion: bad }), bad).toThrow(ConfigError)
    }
    expect(() => createApp(input, { cacheVersion: 'x'.repeat(64) })).not.toThrow()
  })
})

describe('search reads', () => {
  it('reads nothing for a query shorter than 2 characters', async () => {
    const { app } = await setup({ input: searchInput })
    const counted = countDb(db)
    const searches = () =>
      counted
        .log()
        .flatMap((call) => call.sql)
        .filter((sql) => sql.includes(' MATCH ?'))
    const one = await request(app, '/search?q=a', { env: { DB: counted.db } })
    expect(one.res.status).toBe(200)
    expect(one.body).not.toContain('<li>')
    expect(searches()).toEqual([])
    await request(app, '/search?q=he', { env: { DB: counted.db } })
    expect(searches()).not.toEqual([])
  })

  /**
   * `nilpress bench --suite free` sends page.search twice a round, the second time with its term
   * repeated: each token is a prefix term that every result must match, so the repeated term
   * finds the same results, and it is another kept `q`, so another cache entry. Both sends
   * render past the cache, as a visitor's search does, and neither needs the bench bypass.
   */
  it('the search term repeated finds the same results under another cache key', async () => {
    for (const [i, title] of [
      'Oak kitchen',
      'Oak floor',
      'Walnut kitchen',
      'Oak kitchen two',
      'Elm hall',
    ].entries()) {
      await project(title, `p-${i}`)
    }
    const { app, cache } = await setup({ input: searchInput })
    const results = (body: string) => body.match(/<li>[^<]*<\/li>/g) ?? []
    for (const term of ['oak', 'oak kitchen']) {
      const once = await request(app, `/search?q=${encodeURIComponent(term)}`)
      const twice = await request(app, `/search?q=${encodeURIComponent(`${term} ${term}`)}`)
      expect(once.cache, term).toBe('MISS')
      expect(twice.cache, term).toBe('MISS')
      expect(results(once.body).length, term).toBeGreaterThan(1)
      expect(results(twice.body), term).toEqual(results(once.body))
      // Two cache entries: the repeated term is a kept `q` of its own.
      const keyOf = (q: string) => `${SITE}/search?${new URLSearchParams({ q })}`
      expect(await cache.match(keyOf(term)), term).toBeDefined()
      expect(await cache.match(keyOf(`${term} ${term}`)), term).toBeDefined()
    }
  })
})

describe('edge cache', () => {
  it('stores a page on a miss and serves it from the cache next time', async () => {
    const { app, cache } = await setup()
    const first = await request(app, '/projects/hello')
    expect(first.res.status).toBe(200)
    expect(first.cache).toBe('MISS')
    expect(first.body).toContain('<h1>Hello</h1>')
    expect(first.res.headers.get('cache-control')).toBe(BROWSER_CC)
    const tags = (first.res.headers.get('cache-tag') ?? '').split(',')
    expect(tags).toContain(`example.test:e:projects:${helloId}`)
    expect(tags).toContain('example.test:s:site')
    expect(tags).toContain('example.test:all')
    expect(first.res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(first.res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(first.res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    expect(first.res.headers.get('x-robots-tag')).toBeNull()

    const stored = await cache.match(`${SITE}/projects/hello`)
    expect(stored?.headers.get('cache-control')).toBe('public, s-maxage=60')
    expect(stored?.headers.get('cache-tag')).toBe(first.res.headers.get('cache-tag'))

    const second = await request(app, '/projects/hello')
    expect(second.res.status).toBe(200)
    expect(second.cache).toBe('HIT')
    expect(second.body).toBe(first.body)
    expect(second.res.headers.get('cache-control')).toBe(BROWSER_CC)
    expect(second.res.headers.get('cache-tag')).toBe(first.res.headers.get('cache-tag'))
    expect(second.res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(second.res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('stores pages for the configured max age when a purge token is set', async () => {
    const { app, cache } = await setup()
    await request(app, '/projects/hello', { env: { NILPRESS_PURGE_TOKEN: 'token' } })
    const stored = await cache.match(`${SITE}/projects/hello`)
    expect(stored?.headers.get('cache-control')).toBe('public, s-maxage=86400')
  })

  it('stores pages for the short TTL when purging is off, even with a purge token', async () => {
    const { app, cache } = await setup({ purgeClient: null })
    await request(app, '/projects/hello', { env: { NILPRESS_PURGE_TOKEN: 'token' } })
    const stored = await cache.match(`${SITE}/projects/hello`)
    expect(stored?.headers.get('cache-control')).toBe('public, s-maxage=60')
  })

  it('serves workers.dev hosts with noindex and a short TTL, on the site cache key', async () => {
    const { app, cache } = await setup()
    const res = await request(app, 'https://nilpress-test.workers.dev/projects/hello', {
      env: { NILPRESS_PURGE_TOKEN: 'token' },
    })
    expect(res.res.status).toBe(200)
    expect(res.res.headers.get('x-robots-tag')).toBe('noindex')
    const stored = await cache.match(`${SITE}/projects/hello`)
    expect(stored?.headers.get('cache-control')).toBe('public, s-maxage=60')
    expect(stored?.headers.get('x-robots-tag')).toBeNull()

    // The site host gets the stored page without the other host's noindex.
    const site = await request(app, '/projects/hello')
    expect(site.cache).toBe('HIT')
    expect(site.res.headers.get('x-robots-tag')).toBeNull()
  })

  it('ignores unknown query params and page on item routes', async () => {
    const { app } = await setup()
    expect((await request(app, '/projects/hello')).cache).toBe('MISS')
    expect((await request(app, '/projects/hello?utm_source=x&fbclid=y')).cache).toBe('HIT')
    expect((await request(app, '/projects/hello?page=2')).cache).toBe('HIT')
  })

  it('shares one entry between percent-encoded aliases of a path', async () => {
    const { app } = await setup()
    expect((await request(app, '/projects/hello')).cache).toBe('MISS')
    const alias = await request(app, '/projects/%68ello')
    expect(alias.res.status).toBe(200)
    expect(alias.cache).toBe('HIT')
  })

  it('keys list pages by a valid page number only', async () => {
    await project('Second', 'second')
    await project('Third', 'third')
    const { app, cache } = await setup()
    const first = await request(app, '/projects')
    expect(first.cache).toBe('MISS')
    expect(first.body).toContain('<p class="page">Page 1, more</p>')

    const page2 = await request(app, '/projects?page=2')
    expect(page2.cache).toBe('MISS')
    expect(page2.body).toContain('<p class="page">Page 2</p>')
    expect(await cache.match(`${SITE}/projects?page=2`)).toBeDefined()
    expect((await request(app, '/projects?page=2&utm_source=x')).cache).toBe('HIT')

    for (const q of ['?page=abc', '?page=1', '?page=0', '?page=-1', '?page=2.5']) {
      const res = await request(app, `/projects${q}`)
      expect(res.cache, q).toBe('HIT')
      expect(res.body, q).toBe(first.body)
    }
  })

  it('ignores preview for anonymous visitors and users who cannot edit the collection', async () => {
    const { app } = await setup()
    await request(app, '/projects/hello')
    await repo.update('projects', helloId, { locales: { en: { title: 'Hello draft' } } }, null)

    const anon = await request(app, '/projects/hello?preview=1')
    expect(anon.cache).toBe('HIT')
    expect(anon.body).toContain('<h1>Hello</h1>')

    const other = await request(app, '/projects/hello?preview=1', {
      headers: { 'x-test-perms': 'categories.update,projects.read' },
    })
    expect(other.cache).toBe('HIT')
    expect(other.body).toContain('<h1>Hello</h1>')
  })

  it('previews drafts for editors without touching the cache', async () => {
    const { app, cache } = await setup()
    await request(app, '/projects/hello')
    await repo.update('projects', helloId, { locales: { en: { title: 'Hello draft' } } }, null)

    for (const perm of ['projects.update', 'projects.publish']) {
      const preview = await request(app, '/projects/hello?preview=1', {
        headers: { 'x-test-perms': perm },
      })
      expect(preview.res.status).toBe(200)
      expect(preview.cache).toBe('BYPASS')
      expect(preview.body).toContain('<h1>Hello draft</h1>')
      expect(preview.res.headers.get('cache-control')).toBe('private, no-store')
      expect(preview.res.headers.get('x-robots-tag')).toBe('noindex')
      expect(preview.res.headers.get('cache-tag')).toBeNull()
    }

    const stored = await cache.match(`${SITE}/projects/hello`)
    expect(await stored?.text()).toContain('<h1>Hello</h1>')
    expect((await request(app, '/projects/hello')).body).toContain('<h1>Hello</h1>')
  })

  it('ignores preview on static and search routes for principals who can edit nothing', async () => {
    const { app } = await setup({ input: searchInput })
    await draftProject('Zephyr', 'zephyr', { featured: true })

    for (const who of [{ 'x-test-perms': '' }, { 'x-test-perms': '', 'x-test-kind': 'token' }]) {
      const home = await request(app, '/?preview=1', { headers: who })
      expect(home.res.status).toBe(200)
      expect(home.cache).not.toBe('BYPASS')
      expect(home.body).not.toContain('Zephyr')

      const search = await request(app, '/search?q=zephyr&preview=1', { headers: who })
      expect(search.res.status).toBe(200)
      expect(search.cache).not.toBe('BYPASS')
      expect(search.body).toContain('<p class="q">zephyr</p>')
      expect(search.body).not.toContain('Zephyr')
    }

    // An editor of the collection does see the draft through the same search route.
    const editor = await request(app, '/search?q=zephyr&preview=1', {
      headers: { 'x-test-perms': 'projects.update' },
    })
    expect(editor.cache).toBe('BYPASS')
    expect(editor.body).toContain('<li>Zephyr</li>')
  })

  it('previews only the collections the principal can edit', async () => {
    const { app, cache } = await setup()
    await repo.update('site', '_', { locales: { en: { name: 'Live Name' } } }, null)
    await repo.publish('site', '_', ['en'], null)
    await repo.update('site', '_', { locales: { en: { name: 'Draft Name' } } }, null)
    await repo.update('projects', helloId, { locales: { en: { title: 'Hello draft' } } }, null)

    const projects = await request(app, '/projects/hello?preview=1', {
      headers: { 'x-test-perms': 'projects.update' },
    })
    expect(projects.cache).toBe('BYPASS')
    expect(projects.body).toContain('<h1>Hello draft</h1>')
    expect(projects.body).toContain('Live Name')
    expect(projects.body).not.toContain('Draft Name')

    const settings = await request(app, '/?preview=1', {
      headers: { 'x-test-perms': 'settings.manage' },
    })
    expect(settings.res.status).toBe(200)
    expect(settings.cache).toBe('BYPASS')
    expect(settings.body).toContain('Draft Name')
    expect(await cache.match(`${SITE}/`)).toBeUndefined()
  })

  it('never stores a page rendered for a signed-in user, but serves them hits', async () => {
    const { app, cache } = await setup()
    const editor = { 'x-test-perms': 'projects.update' }
    const miss = await request(app, '/projects/hello', { headers: editor })
    expect(miss.res.status).toBe(200)
    expect(miss.cache).toBe('MISS')
    expect(await cache.match(`${SITE}/projects/hello`)).toBeUndefined()

    expect((await request(app, '/projects/hello')).cache).toBe('MISS')
    expect(await cache.match(`${SITE}/projects/hello`)).toBeDefined()
    expect((await request(app, '/projects/hello', { headers: editor })).cache).toBe('HIT')
  })

  it('never stores a 404 or a 410', async () => {
    await new RedirectStore(db, now).put('/removed', null, 410)
    const { app, cache } = await setup()
    for (const path of ['/nope', '/projects/missing', '/projects?page=9', '/removed']) {
      const first = await request(app, path)
      const second = await request(app, path)
      expect(first.res.status, path).toBe(path === '/removed' ? 410 : 404)
      expect(first.cache, path).toBe('MISS')
      expect(second.cache, path).toBe('MISS')
      expect(first.res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(await cache.match(`${SITE}${path}`), path).toBeUndefined()
    }
  })

  it('renders not-found pages for unmatched paths in the locale of their prefix', async () => {
    const { app } = await setup()
    const en = await request(app, '/nope')
    expect(en.res.status).toBe(404)
    expect(en.body).toContain('<html lang="en">')
    expect(en.body).toContain('<h1 class="not-found">Page not found</h1>')
    const vi = await request(app, '/vi/nope')
    expect(vi.body).toContain('<html lang="vi">')
    expect(vi.body).toContain('Không tìm thấy trang')
  })

  it('follows redirect rows and renders 410 rows with the gone page', async () => {
    const redirects = new RedirectStore(db, now)
    await redirects.put('/old', '/projects/hello', 301)
    await redirects.put('/moved', 'https://elsewhere.test/page', 302)
    await redirects.put('/removed', null, 410)
    const { app, cache } = await setup()

    const old = await request(app, '/old')
    expect(old.res.status).toBe(301)
    expect(old.res.headers.get('location')).toBe('/projects/hello')
    expect(old.res.headers.get('set-cookie')).toBeNull()
    expect(await cache.match(`${SITE}/old`)).toBeUndefined()

    const moved = await request(app, '/moved')
    expect(moved.res.status).toBe(302)
    expect(moved.res.headers.get('location')).toBe('https://elsewhere.test/page')

    const removed = await request(app, '/removed')
    expect(removed.res.status).toBe(410)
    expect(removed.body).toContain('<h1 class="gone">Page removed</h1>')
  })
})

/** `PUT /api/v1/redirects/<from>` as an admin. */
async function putRedirect(app: App, from: string, body: unknown): Promise<number> {
  const res = await request(app, `/api/v1/redirects/${encodeURIComponent(from)}`, {
    method: 'PUT',
    headers: {
      origin: SITE,
      'content-type': 'application/json',
      'x-test-perms': 'settings.manage',
    },
    body: JSON.stringify(body),
  })
  return res.res.status
}

describe('manual redirects', () => {
  it('fire for a "from" entered with a trailing slash the site does not use', async () => {
    const { app } = await setup()
    expect(await putRedirect(app, '/old-page/', { to: '/projects/hello', code: 301 })).toBe(200)
    const slashed = await request(app, '/old-page/')
    expect(slashed.res.status).toBe(301)
    expect(slashed.res.headers.get('location')).toBe('/old-page')
    const bare = await request(app, '/old-page')
    expect(bare.res.status).toBe(301)
    expect(bare.res.headers.get('location')).toBe('/projects/hello')
    // `/old` → `/old/` would bounce between the two forever.
    expect(await putRedirect(app, '/old', { to: '/old/', code: 301 })).toBe(400)
  })

  it('fire for a "from" entered without the trailing slash the site wants', async () => {
    const always = defineConfig({
      ...testConfig,
      site: { ...testConfig.site, trailingSlash: 'always' },
      theme: testTheme,
    })
    const { app } = await setup({ input: always })
    expect(await putRedirect(app, '/old-page', { to: '/projects/hello', code: 301 })).toBe(200)
    const bare = await request(app, '/old-page')
    expect(bare.res.status).toBe(301)
    expect(bare.res.headers.get('location')).toBe('/old-page/')
    const slashed = await request(app, '/old-page/')
    expect(slashed.res.status).toBe(301)
    expect(slashed.res.headers.get('location')).toBe('/projects/hello/')
    expect(await putRedirect(app, '/old/', { to: '/old', code: 301 })).toBe(400)
  })

  it('fire for non-ASCII paths and send a percent-encoded Location', async () => {
    const { app } = await setup()
    expect(await putRedirect(app, '/c%C3%A1-ph%C3%AA', { to: '/dự-án/x', code: 301 })).toBe(200)
    for (const path of ['/c%C3%A1-ph%C3%AA', '/cá-phê']) {
      const res = await request(app, path)
      expect(res.res.status, path).toBe(301)
      expect(res.res.headers.get('location')).toBe('/d%E1%BB%B1-%C3%A1n/x')
    }
  })

  it('never fail on a stored Location that is not a valid header value', async () => {
    const redirects = new RedirectStore(db, now)
    // Rows written before validation, or by other code: raw Unicode and control characters.
    await redirects.put('/legacy', '/dự-án/x?q=ä', 301)
    await redirects.put('/legacy-away', 'https://other.test/dự-án', 302)
    await redirects.put('/legacy-dots', '/a/..//evil.test', 301)
    await redirects.put('/legacy-control', '/a\u0001b', 301)
    const { app } = await setup()
    const legacy = await request(app, '/legacy')
    expect(legacy.res.status).toBe(301)
    expect(legacy.res.headers.get('location')).toBe('/d%E1%BB%B1-%C3%A1n/x?q=%C3%A4')
    const away = await request(app, '/legacy-away')
    expect(away.res.status).toBe(302)
    expect(away.res.headers.get('location')).toBe('https://other.test/d%E1%BB%B1-%C3%A1n')
    const dots = await request(app, '/legacy-dots')
    expect(dots.res.status).toBe(301)
    expect(dots.res.headers.get('location')).toBe('/evil.test')
    const control = await request(app, '/legacy-control')
    expect(control.res.status).toBe(301)
    expect(control.res.headers.get('location')).toBe('/a%01b')
  })
})

describe('redirects on matched routes', () => {
  const paths = new PathIndex(db, config, buildRouteTable(config, themeRouteData(testTheme)), now)

  it('redirects the old path of a changed slug', async () => {
    await paths.sync('projects', helloId)
    await repo.update('projects', helloId, { locales: { en: { slug: 'hello-again' } } }, null)
    await repo.publish('projects', helloId, ['en'], null)
    await paths.sync('projects', helloId)
    const { app, cache } = await setup()

    const old = await request(app, '/projects/hello?utm_source=x')
    expect(old.res.status).toBe(301)
    expect(old.res.headers.get('location')).toBe('/projects/hello-again')
    expect(old.res.headers.get('set-cookie')).toBeNull()
    expect(await cache.match(`${SITE}/projects/hello`)).toBeUndefined()
    expect((await request(app, '/projects/hello-again')).res.status).toBe(200)
  })

  it('renders the gone page for the path of an unpublished entry', async () => {
    await paths.sync('projects', helloId)
    await repo.unpublish('projects', helloId, ['en'], null)
    await paths.sync('projects', helloId)
    const { app, cache } = await setup()

    for (let i = 0; i < 2; i++) {
      const gone = await request(app, '/projects/hello')
      expect(gone.res.status).toBe(410)
      expect(gone.cache).toBe('MISS')
      expect(gone.body).toContain('<h1 class="gone">Page removed</h1>')
      expect(gone.res.headers.get('cache-tag')).toBeNull()
    }
    expect(await cache.match(`${SITE}/projects/hello`)).toBeUndefined()
  })

  it('consults redirects for previews that render 404, without caching', async () => {
    await new RedirectStore(db, now).put('/projects/missing', '/projects/hello', 301)
    const { app, cache } = await setup()
    const res = await request(app, '/projects/missing?preview=1', {
      headers: { 'x-test-perms': 'projects.update' },
    })
    expect(res.res.status).toBe(301)
    expect(res.res.headers.get('location')).toBe('/projects/hello')
    expect(res.res.headers.get('cache-control')).toBe('private, no-store')
    expect(await cache.match(`${SITE}/projects/missing`)).toBeUndefined()
  })
})

describe('canonical URLs', () => {
  it('redirects the www host to the site host, keeping the path and query', async () => {
    const { app } = await setup()
    const res = await request(app, 'https://www.example.test/projects/hello?a=1')
    expect(res.res.status).toBe(301)
    expect(res.res.headers.get('location')).toBe(`${SITE}/projects/hello?a=1`)
    expect(res.res.headers.get('x-robots-tag')).toBe('noindex')
  })

  it('redirects the bare host when the site host starts with www', async () => {
    const www = defineConfig({
      ...testConfig,
      site: { ...testConfig.site, url: 'https://www.example.test' },
      theme: testTheme,
    })
    const { app } = await setup({ input: www })
    const res = await request(app, 'https://example.test/projects/hello')
    expect(res.res.status).toBe(301)
    expect(res.res.headers.get('location')).toBe('https://www.example.test/projects/hello')
  })

  it('removes a trailing slash, keeping the query', async () => {
    const { app } = await setup()
    const res = await request(app, '/projects/hello/?a=1&b=2')
    expect(res.res.status).toBe(301)
    expect(res.res.headers.get('location')).toBe('/projects/hello?a=1&b=2')
    expect(res.res.headers.get('x-robots-tag')).toBeNull()
    expect((await request(app, '/')).res.status).toBe(200)
  })

  it('never redirects to another host when collapsing slashes', async () => {
    const { app } = await setup()
    const res = await request(app, '//evil/')
    expect(res.res.status).toBe(301)
    expect(res.res.headers.get('location')).toBe('/evil')
  })

  it('adds a trailing slash when the site wants one', async () => {
    const always = defineConfig({
      ...testConfig,
      site: { ...testConfig.site, trailingSlash: 'always' },
      theme: testTheme,
    })
    const { app } = await setup({ input: always })
    const res = await request(app, '/projects/hello?a=1')
    expect(res.res.status).toBe(301)
    expect(res.res.headers.get('location')).toBe('/projects/hello/?a=1')
    const page = await request(app, '/projects/hello/')
    expect(page.res.status).toBe(200)
    expect(page.body).toContain('<h1>Hello</h1>')
    expect((await request(app, '/')).res.status).toBe(200)
    // Not redirected: served as is.
    expect((await request(app, '/sitemap.xml')).res.status).toBe(200)
    expect((await request(app, '//evil')).res.headers.get('location')).toBe('/evil/')
  })

  it('does not redirect paths whose last segment has a dot', async () => {
    const { app } = await setup()
    const res = await request(app, '/sitemap.xml/')
    expect(res.res.status).toBe(404)
  })
})

describe('public responses', () => {
  it('never set cookies and do not vary on them', async () => {
    const { app } = await setup({
      // As a middleware writing to the response before the handler runs would.
      resolvePrincipal: async (c) => {
        c.header('Set-Cookie', 'tracker=1; Path=/')
        c.res.headers.append('Set-Cookie', 'other=2; Path=/')
        return ANONYMOUS
      },
    })
    const first = await request(app, '/projects/hello', { headers: { cookie: 'a=1' } })
    const second = await request(app, '/projects/hello', { headers: { cookie: 'b=2' } })
    expect(first.res.headers.get('set-cookie')).toBeNull()
    expect(second.res.headers.get('set-cookie')).toBeNull()
    expect(first.res.headers.get('vary')).toBeNull()
    expect(second.cache).toBe('HIT')
    expect(second.body).toBe(first.body)
    const notFound = await request(app, '/nope')
    expect(notFound.res.headers.get('set-cookie')).toBeNull()
  })

  it('answers HEAD with the headers of GET and no body', async () => {
    const { app } = await setup()
    const miss = await request(app, '/projects/hello', { method: 'HEAD' })
    expect(miss.res.status).toBe(200)
    expect(miss.body).toBe('')
    expect(miss.cache).toBe('MISS')
    expect(miss.res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(miss.res.headers.get('cache-control')).toBe(BROWSER_CC)

    const hit = await request(app, '/projects/hello', { method: 'HEAD' })
    expect(hit.body).toBe('')
    expect(hit.cache).toBe('HIT')
    expect((await request(app, '/nope', { method: 'HEAD' })).res.status).toBe(404)
  })

  it('marks every API response noindex and keeps JSON 404s there', async () => {
    const { app } = await setup()
    const missing = await request(app, '/api/v1/nope')
    expect(missing.res.status).toBe(404)
    expect(JSON.parse(missing.body).error.code).toBe('not_found')
    expect(missing.res.headers.get('x-robots-tag')).toBe('noindex')
    const denied = await request(app, '/api/v1/redirects')
    expect(denied.res.status).toBe(401)
    expect(denied.res.headers.get('x-robots-tag')).toBe('noindex')
  })

  it('are not served when no theme is configured', async () => {
    cacheCount += 1
    const app = createApp(testConfig, { cache: await caches.open(`test-${cacheCount}`) })
    const res = await request(app, '/projects/hello')
    expect(res.res.status).toBe(404)
    expect(JSON.parse(res.body).error.code).toBe('not_found')
  })
})

describe('cacheTagHeader', () => {
  it('joins the tags and adds the site-wide tag', () => {
    expect(cacheTagHeader('example.test', ['example.test:s:site', 'example.test:c:x'])).toBe(
      'example.test:s:site,example.test:c:x,example.test:all',
    )
  })

  it('falls back to collection tags when the header would exceed 16 KB', () => {
    const tags = ['example.test:s:site']
    for (let i = 0; i < 600; i++) {
      tags.push(`example.test:e:projects:${String(i).padStart(24, '0')}`)
    }
    tags.push('example.test:e:categories:abc', 'example.test:c:projects')
    expect(cacheTagHeader('example.test', tags)).toBe(
      'example.test:s:site,example.test:c:projects,example.test:c:categories,example.test:all',
    )
  })
})

describe('cacheKey', () => {
  const table = buildRouteTable(config, [{ key: 'search', kind: 'search', path: '/search' }])
  const keyOf = (path: string) => {
    const url = new URL(`${SITE}${path}`)
    const match = matchRoute(table, config, url.pathname)
    if (match === null) throw new Error(`No route matches ${path}`)
    return cacheKey(config, table, match, keptParams(url, match.route))
  }

  it('keeps a folded, trimmed and capped q on search routes only', () => {
    expect(keyOf('/search?q=%20%20C%C3%A0%20Ph%C3%AA%20%C4%90%C3%A1%20&utm_source=x')).toBe(
      `${SITE}/search?q=ca+phe+da`,
    )
    expect(keyOf(`/search?q=${'a'.repeat(150)}`)).toBe(`${SITE}/search?q=${'a'.repeat(100)}`)
    expect(keyOf('/search?q=%20%20')).toBe(`${SITE}/search`)
    expect(keyOf('/search?page=2&q=x')).toBe(`${SITE}/search?q=x`)
    expect(keyOf('/projects?q=x&page=3')).toBe(`${SITE}/projects?page=3`)
    expect(keyOf('/projects/hello?q=x')).toBe(`${SITE}/projects/hello`)
  })
})
