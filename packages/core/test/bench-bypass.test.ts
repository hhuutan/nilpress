import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { RoleStore } from '../src/auth/roles'
import { TokenStore } from '../src/auth/tokens'
import { UserStore } from '../src/auth/users'
import { defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import { PathIndex } from '../src/site/paths'
import { buildRouteTable } from '../src/site/router'
import { themeRouteData } from '../src/site/theme'
import { BENCH_BYPASS_HEADER, BENCH_HEADER } from '../src/system/contract'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const input = defineConfig({ ...testConfig, theme: testTheme })
const config = resolveConfig(input)
const db = env.DB
const SITE = 'https://example.test'
const BROWSER_CC = 'public, max-age=0, must-revalidate'

let t = Date.UTC(2026, 10, 30)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}
const repo = new ContentRepo(db, config, { now })
const paths = new PathIndex(db, config, buildRouteTable(config, themeRouteData(testTheme)), now)

/** A cacheable class of each kind: a page, a crawl document and an anonymous API read. */
const CACHEABLE = [
  { cls: 'page.item', path: '/projects/hello', live: 'Hello' },
  { cls: 'crawl.sitemap', path: '/sitemap-projects-en-1.xml', live: '/projects/hello' },
  { cls: 'api.read', path: '/api/v1/collections/projects?limit=10', live: 'Hello' },
] as const

/** A real edge cache that records every `match` and `put` it is asked for. */
class RecordingCache {
  readonly ops: string[] = []
  constructor(private readonly inner: Cache) {}

  match(request: RequestInfo | URL, options?: CacheQueryOptions) {
    this.ops.push('match')
    return this.inner.match(request, options)
  }

  put(request: RequestInfo | URL, response: Response) {
    this.ops.push('put')
    return this.inner.put(request, response)
  }

  delete(request: RequestInfo | URL, options?: CacheQueryOptions) {
    this.ops.push('delete')
    return this.inner.delete(request, options)
  }
}

let cacheCount = 0

/** An app with a fresh cache of its own; principals come from real API tokens. */
async function setup() {
  cacheCount += 1
  const cache = new RecordingCache(await caches.open(`bench-bypass-${cacheCount}`))
  const app = createApp(input, { cache: cache as unknown as Cache, now, purgeClient: null })
  return { app, cache }
}

type App = Awaited<ReturnType<typeof setup>>['app']

/** A GET through the app; background work (`waitUntil`) has finished when it returns. */
async function get(app: App, path: string, headers: Record<string, string> = {}) {
  const ctx = createExecutionContext()
  const res = await app.request(`${SITE}${path}`, { headers }, env, ctx)
  const body = await res.text()
  await waitOnExecutionContext(ctx)
  return { res, body, cache: res.headers.get('x-nilpress-cache') }
}

/** The headers of a bench request of `cls`, with the bypass and, if given, a token. */
function bypass(cls: string, token?: string): Record<string, string> {
  return {
    [BENCH_HEADER]: cls,
    [BENCH_BYPASS_HEADER]: '1',
    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
  }
}

let adminId = ''

/** A token of the admin user holding `permissions`. */
async function tokenWith(...permissions: string[]): Promise<string> {
  return (await new TokenStore(db, now).create(adminId, { name: 'Bench', permissions })).token
}

beforeEach(async () => {
  // The bench marker logs a line per marked request: keep the output clean.
  vi.spyOn(console, 'log').mockImplementation(() => {})
  await resetContent(db, config)
  await new RoleStore(db, now).seedBuiltins()
  const users = new UserStore(db, config.auth, now)
  adminId = (await users.create({ email: 'admin@example.test', roles: ['admin'] })).id
  const doc = await repo.create(
    'projects',
    { locales: { en: { title: 'Hello', slug: 'hello' } } },
    null,
  )
  await repo.publish('projects', doc.id, ['en'], null)
  await paths.sync('projects', doc.id)
  // A draft only a preview (or a draft read) would show.
  await repo.update('projects', doc.id, { locales: { en: { title: 'Unpublished draft' } } }, null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the bench bypass', () => {
  it.each(CACHEABLE)(
    'a token with settings.manage bypasses the edge cache and renders as anonymous ($cls)',
    async ({ cls, path, live }) => {
      const { app, cache } = await setup()
      const token = await tokenWith('settings.manage')

      // Before anything is stored: a render, and nothing read from or written to the cache.
      const first = await get(app, path, bypass(cls, token))
      expect(first.res.status).toBe(200)
      expect(first.cache).toBe('BYPASS')
      expect(cache.ops).toEqual([])

      const miss = await get(app, path)
      expect(miss.cache).toBe('MISS')
      expect(cache.ops).toEqual(['match', 'put'])

      // With an entry stored: still a render, the entry neither read nor replaced.
      cache.ops.length = 0
      const second = await get(app, path, bypass(cls, token))
      expect(second.cache).toBe('BYPASS')
      expect(cache.ops).toEqual([])
      expect((await get(app, path)).cache).toBe('HIT')

      // Rendered as anonymous: the live content, the MISS's bytes and the MISS's headers.
      for (const bypassed of [first, second]) {
        expect(bypassed.body).toBe(miss.body)
        expect(bypassed.body).not.toContain('Unpublished draft')
        expect(bypassed.res.headers.get('cache-control')).toBe(BROWSER_CC)
        expect(bypassed.res.headers.get('content-type')).toBe(miss.res.headers.get('content-type'))
        expect(bypassed.res.headers.get('cache-tag')).toBe(miss.res.headers.get('cache-tag'))
      }
      expect(miss.body).toContain(live)
      expect(miss.res.headers.get('cache-control')).toBe(BROWSER_CC)
    },
  )

  it('a bypassed preview is still the anonymous page', async () => {
    const { app, cache } = await setup()
    const token = await tokenWith('*')
    const preview = await get(app, '/projects/hello?preview=1', bypass('page.item', token))
    expect(preview.cache).toBe('BYPASS')
    expect(preview.res.headers.get('cache-control')).toBe(BROWSER_CC)
    expect(preview.res.headers.get('x-robots-tag')).toBeNull()
    expect(preview.body).not.toContain('Unpublished draft')
    expect(cache.ops).toEqual([])
    expect(preview.body).toBe((await get(app, '/projects/hello')).body)
  })

  it('an anonymous request cannot bypass the cache', async () => {
    const { app } = await setup()
    for (const { cls, path } of CACHEABLE) {
      const miss = await get(app, path)
      expect(miss.cache).toBe('MISS')
      const hit = await get(app, path, bypass(cls))
      expect(hit.cache).toBe('HIT')
      expect(hit.body).toBe(miss.body)
    }
  })

  it('a token without settings.manage cannot bypass the cache', async () => {
    const { app } = await setup()
    const token = await tokenWith('projects.*')
    for (const { cls, path } of CACHEABLE.filter((c) => !c.cls.startsWith('api.'))) {
      expect((await get(app, path)).cache).toBe('MISS')
      expect((await get(app, path, bypass(cls, token))).cache).toBe('HIT')
    }
    // A signed-in API read never uses the shared cache, so it is never a bypassed render either:
    // it is read as its token, not as anonymous.
    const api = CACHEABLE[2]
    const read = await get(app, api.path, bypass(api.cls, token))
    expect(read.cache).toBe('BYPASS')
    expect(read.res.headers.get('cache-control')).toBe('private, no-store')
  })

  it('needs the bench header and the bypass value 1', async () => {
    const { app } = await setup()
    const token = await tokenWith('settings.manage')
    const { cls, path } = CACHEABLE[0]
    expect((await get(app, path)).cache).toBe('MISS')
    const unmarked = { [BENCH_BYPASS_HEADER]: '1', authorization: `Bearer ${token}` }
    expect((await get(app, path, unmarked)).cache).toBe('HIT')
    const other = { ...bypass(cls, token), [BENCH_BYPASS_HEADER]: 'true' }
    expect((await get(app, path, other)).cache).toBe('HIT')
  })
})
