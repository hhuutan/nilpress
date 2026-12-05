import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  buildRouteTable,
  cacheKey,
  createApp,
  defineConfig,
  matchRoute,
  type PurgeClient,
  type PurgeResult,
  RoleStore,
  resolveConfig,
  SESSION_COOKIE,
  SessionStore,
  UserStore,
} from '../src/index'
import { themeRouteData } from '../src/site/theme'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const input = defineConfig({ ...testConfig, theme: testTheme })
const config = resolveConfig(input)
const table = buildRouteTable(config, themeRouteData(testTheme))
const db = env.DB
const SITE = 'https://example.test'

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

/** A purge client that records the tags of every call and always succeeds. */
class FakePurgeClient implements PurgeClient {
  readonly calls: string[][] = []

  async purgeTags(tags: string[]): Promise<PurgeResult> {
    this.calls.push([...tags])
    return { ok: true }
  }
}

/** The cache key the app uses for a page: the site origin and the page's canonical path. */
function pageKey(path: string): string {
  const match = matchRoute(table, config, path)
  if (match === null) throw new Error(`No route matches ${path}`)
  return cacheKey(config, table, match, { page: 1 })
}

/** The cache key of a crawl document (sitemap, robots.txt, feed): origin and path. */
const crawlKey = (path: string) => `${SITE}${path}`

/** The attributes of every `<link>` tag in the `<head>` of `html`. */
function headLinks(html: string): Record<string, string>[] {
  const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'))
  return [...head.matchAll(/<link\b([^>]*)>/g)].map((m) =>
    Object.fromEntries(
      [...(m[1] ?? '').matchAll(/([\w:.-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]),
    ),
  )
}

const canonicalOf = (html: string) => headLinks(html).find((l) => l.rel === 'canonical')?.href
const hreflangOf = (html: string) =>
  Object.fromEntries(
    headLinks(html)
      .filter((l) => l.rel === 'alternate' && l.hreflang !== undefined)
      .map((l) => [l.hreflang, l.href]),
  )

/** The `<loc>` URLs of a sitemap. */
const locs = (xml: string) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])

let ownerSession = ''
let editorSession = ''

beforeEach(async () => {
  await resetContent(db, config)
  await new RoleStore(db, now).seedBuiltins()
  const users = new UserStore(db, config.auth, now)
  const sessions = new SessionStore(db, config.auth, now)
  const owner = await users.create({ email: 'owner@example.test', roles: ['owner'] })
  const editor = await users.create({ email: 'editor@example.test', roles: ['editor'] })
  ownerSession = (await sessions.create(owner.id)).token
  editorSession = (await sessions.create(editor.id)).token
})

describe('public site end to end', () => {
  it('serves, caches, purges, redirects, localizes and retires a project', async () => {
    const cache = await caches.open('site-e2e')
    const purge = new FakePurgeClient()
    // The default principal resolver: anonymous visitors, and editors by session cookie.
    const app = createApp(input, { cache, now, purgeClient: purge })

    /** A request through the app; background work (`waitUntil`) has finished when it returns. */
    async function request(
      path: string,
      opts: { method?: string; session?: string; body?: unknown } = {},
    ) {
      const method = opts.method ?? 'GET'
      const headers: Record<string, string> = {}
      if (opts.session !== undefined) headers.cookie = `${SESSION_COOKIE}=${opts.session}`
      // A same-site Origin, as a browser sends it, so mutating calls pass the CSRF guard.
      if (method !== 'GET') headers.origin = SITE
      let body: string | null = null
      if (opts.body !== undefined) {
        body = JSON.stringify(opts.body)
        headers['content-type'] = 'application/json'
      }
      const ctx = createExecutionContext()
      const res = await app.request(`${SITE}${path}`, { method, headers, body }, env, ctx)
      const text = await res.text()
      await waitOnExecutionContext(ctx)
      return { res, text, cache: res.headers.get('x-nilpress-cache') }
    }

    async function api(session: string, method: string, path: string, body?: unknown) {
      const res = await request(`/api/v1${path}`, { method, session, body })
      expect(res.res.status, `${method} ${path}: ${res.text}`).toBeLessThan(300)
      return JSON.parse(res.text) as { id: string }
    }

    /**
     * Simulate the CDN acting on the purge requests since `from`: every cached entry at `keys`
     * must carry a tag the purge client was sent (that is what makes the CDN drop it), and is
     * then deleted from the test cache.
     */
    async function applyPurge(from: number, keys: string[]): Promise<void> {
      const purged = new Set(purge.calls.slice(from).flat())
      for (const key of keys) {
        const entry = await cache.match(key)
        expect(entry, `cached ${key}`).toBeDefined()
        const tags = (entry?.headers.get('cache-tag') ?? '').split(',')
        expect(
          tags.some((tag) => purged.has(tag)),
          `${key} carries a purged tag`,
        ).toBe(true)
        expect(await cache.delete(key)).toBe(true)
      }
    }

    // 1. An owner session creates and publishes a project in English.
    const { id } = await api(ownerSession, 'POST', '/collections/projects', {
      data: { featured: true },
      locales: { en: { title: 'Oak Kitchen', slug: 'oak-kitchen' } },
    })
    await api(ownerSession, 'POST', `/collections/projects/${id}/publish`, { locales: ['en'] })

    // 2. Anonymous visitors: the home page and the project page are rendered once, then cached.
    const home = await request('/')
    expect(home.res.status).toBe(200)
    expect(home.cache).toBe('MISS')
    expect(home.text).toContain('>Oak Kitchen</a>')
    expect((await request('/')).cache).toBe('HIT')
    const page = await request('/projects/oak-kitchen')
    expect(page.res.status).toBe(200)
    expect(page.cache).toBe('MISS')
    expect((await request('/projects/oak-kitchen')).cache).toBe('HIT')

    // 3. An editor changes the title and slug and publishes; the entry and collection tags
    // are purged.
    let from = purge.calls.length
    await api(editorSession, 'PATCH', `/collections/projects/${id}`, {
      locales: { en: { title: 'White Oak Kitchen', slug: 'white-oak-kitchen' } },
    })
    expect(purge.calls.length).toBe(from)
    await api(editorSession, 'POST', `/collections/projects/${id}/publish`, { locales: ['en'] })
    expect(purge.calls.slice(from).flat()).toEqual(
      expect.arrayContaining(['example.test:c:projects', `example.test:e:projects:${id}`]),
    )

    // 4. The CDN drops the pages that carry those tags.
    await applyPurge(from, [pageKey('/'), pageKey('/projects/oak-kitchen')])

    // 5. The home page shows the new title; the old URL moved to the new one.
    const fresh = await request('/')
    expect(fresh.cache).toBe('MISS')
    expect(fresh.text).toContain('>White Oak Kitchen</a>')
    expect(fresh.text).not.toContain('>Oak Kitchen</a>')
    const moved = await request('/projects/oak-kitchen')
    expect(moved.res.status).toBe(301)
    expect(new URL(moved.res.headers.get('location') ?? '', SITE).href).toBe(
      `${SITE}/projects/white-oak-kitchen`,
    )
    const renamed = await request('/projects/white-oak-kitchen')
    expect(renamed.res.status).toBe(200)
    expect(renamed.text).toContain('<h1>White Oak Kitchen</h1>')
    expect(canonicalOf(renamed.text)).toBe(`${SITE}/projects/white-oak-kitchen`)
    expect(hreflangOf(renamed.text)).toEqual({})

    // 6. Publishing Vietnamese links the English page to it and lists it in the vi sitemap.
    from = purge.calls.length
    await api(editorSession, 'PATCH', `/collections/projects/${id}`, {
      locales: { vi: { title: 'Bếp gỗ sồi trắng', slug: 'bep-go-soi-trang' } },
    })
    await api(editorSession, 'POST', `/collections/projects/${id}/publish`, { locales: ['vi'] })
    await applyPurge(from, [pageKey('/projects/white-oak-kitchen')])
    const linked = await request('/projects/white-oak-kitchen')
    expect(linked.res.status).toBe(200)
    expect(linked.cache).toBe('MISS')
    expect(hreflangOf(linked.text)).toEqual({
      en: `${SITE}/projects/white-oak-kitchen`,
      vi: `${SITE}/vi/du-an/bep-go-soi-trang`,
      'x-default': `${SITE}/projects/white-oak-kitchen`,
    })
    const vi = await request('/vi/du-an/bep-go-soi-trang')
    expect(vi.res.status).toBe(200)
    expect(vi.text).toContain('<h1>Bếp gỗ sồi trắng</h1>')
    expect(canonicalOf(vi.text)).toBe(`${SITE}/vi/du-an/bep-go-soi-trang`)
    const viSitemap = await request('/sitemap-projects-vi-1.xml')
    expect(viSitemap.res.status).toBe(200)
    expect(locs(viSitemap.text)).toEqual([`${SITE}/vi/du-an/bep-go-soi-trang`])
    const enSitemap = await request('/sitemap-projects-en-1.xml')
    expect(locs(enSitemap.text)).toEqual([`${SITE}/projects/white-oak-kitchen`])

    // 7. Unpublishing every locale retires both URLs with a 410 and empties the sitemaps.
    from = purge.calls.length
    await api(ownerSession, 'POST', `/collections/projects/${id}/unpublish`, { locales: 'all' })
    await applyPurge(from, [
      pageKey('/'),
      pageKey('/projects/white-oak-kitchen'),
      pageKey('/vi/du-an/bep-go-soi-trang'),
      crawlKey('/sitemap-projects-en-1.xml'),
      crawlKey('/sitemap-projects-vi-1.xml'),
    ])
    for (const path of ['/projects/white-oak-kitchen', '/vi/du-an/bep-go-soi-trang']) {
      const gone = await request(path)
      expect(gone.res.status, path).toBe(410)
      expect(gone.text, path).toContain('class="gone"')
      expect(await cache.match(pageKey(path)), path).toBeUndefined()
    }
    for (const path of ['/sitemap-projects-en-1.xml', '/sitemap-projects-vi-1.xml']) {
      const sitemap = await request(path)
      expect(sitemap.res.status, path).toBe(200)
      expect(locs(sitemap.text), path).toEqual([])
    }
    const emptied = await request('/')
    expect(emptied.res.status).toBe(200)
    expect(emptied.text).not.toContain('Oak Kitchen')
  })
})
