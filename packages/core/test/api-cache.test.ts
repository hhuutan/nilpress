import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context } from 'hono'
import { beforeEach, describe, expect, it } from 'vitest'
import { apiCacheKey } from '../src/api/cache'
import { type CreateAppOptions, createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE, SessionStore } from '../src/auth/sessions'
import { TokenStore } from '../src/auth/tokens'
import { UserStore } from '../src/auth/users'
import { defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import type { PurgeClient, PurgeResult } from '../src/site/purge'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

/** The fixture with the `contact-info` singleton readable by anyone. */
const input = defineConfig({
  ...testConfig,
  singletons: (testConfig.singletons ?? []).map((s) => ({ ...s, access: { read: 'public' } })),
})
const config = resolveConfig(input)
const db = env.DB
const SITE = 'https://example.test'
const PROJECTS = '/api/v1/collections/projects'
const BROWSER_CC = 'public, max-age=0, must-revalidate'
const EDITOR = 'projects.*,categories.*,contact-info.*'

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}
const repo = new ContentRepo(db, config, { now })

/** `x-test-perms: a,b` → a user holding those permissions; no header → anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  return { kind: 'user', id: 'user-1', permissions: new Set(header.split(',').filter(Boolean)) }
}

/** A purge client that records the tags of every call. */
class FakeClient implements PurgeClient {
  readonly calls: string[][] = []

  async purgeTags(tags: string[]): Promise<PurgeResult> {
    this.calls.push([...tags])
    return { ok: true }
  }
}

let cacheCount = 0

/**
 * An app with a fresh cache of its own. Principals come from `x-test-perms` unless `real` is
 * set (API tokens and session cookies, as in production).
 */
async function setup(opts: { real?: boolean } & CreateAppOptions = {}) {
  cacheCount += 1
  const cache = await caches.open(`api-cache-${cacheCount}`)
  const { real, ...rest } = opts
  const app = createApp(input, {
    cache,
    now,
    ...(real === true ? {} : { resolvePrincipal: async (c) => principalFromHeader(c) }),
    ...rest,
  })
  return { app, cache }
}

type App = Awaited<ReturnType<typeof setup>>['app']

interface Req {
  method?: string
  headers?: Record<string, string>
  body?: unknown
  env?: Record<string, unknown>
}

/** A request through the app; background work (`waitUntil`) has finished when it returns. */
async function request(app: App, url: string, opts: Req = {}) {
  const headers: Record<string, string> = { ...opts.headers }
  let body: string | null = null
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body)
    headers['content-type'] = 'application/json'
    headers.origin = SITE
  }
  const ctx = createExecutionContext()
  const res = await app.request(
    url.startsWith('/') ? `${SITE}${url}` : url,
    { method: opts.method ?? 'GET', headers, body },
    { ...env, ...opts.env },
    ctx,
  )
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  return { res, body: text, cache: res.headers.get('x-nilpress-cache') }
}

/** The stored entry of a request URL. */
const stored = (cache: Cache, path: string, cacheVersion?: string) =>
  cache.match(apiCacheKey(config, new URL(`${SITE}${path}`), cacheVersion))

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

describe('apiCacheKey', () => {
  const key = (path: string, cacheVersion?: string) =>
    apiCacheKey(config, new URL(`https://other.example${path}`), cacheVersion)

  it('keeps the site origin, the path and the meaningful params in name order', () => {
    expect(key(`${PROJECTS}?utm_source=x&sort=-title&locale=vi&limit=5&offset=10`)).toBe(
      `${SITE}${PROJECTS}?limit=5&locale=vi&offset=10&sort=-title`,
    )
    expect(key(`${PROJECTS}?where%5Bfeatured%5D=true&fbclid=1&version=live`)).toBe(
      `${SITE}${PROJECTS}?where%5Bfeatured%5D=true`,
    )
    expect(key(PROJECTS)).toBe(`${SITE}${PROJECTS}`)
    expect(key(`${PROJECTS}?limit=5&after=abc`)).toBe(`${SITE}${PROJECTS}?after=abc&limit=5`)
  })

  it('folds q', () => {
    expect(key(`${PROJECTS}?q=%20Caf%C3%A9%20%20%C4%90%C3%A0%20`)).toBe(
      `${SITE}${PROJECTS}?q=cafe+da`,
    )
  })

  it('ends with nv=<cacheVersion> after the kept params', () => {
    expect(key(`${PROJECTS}?limit=5&a=1`, 'v2')).toBe(`${SITE}${PROJECTS}?limit=5&nv=v2`)
    expect(key(PROJECTS, 'v2')).toBe(`${SITE}${PROJECTS}?nv=v2`)
  })
})

describe('anonymous reads', () => {
  it('stores a list on a miss and serves it from the cache next time', async () => {
    const { app, cache } = await setup()
    const first = await request(app, PROJECTS)
    expect(first.res.status).toBe(200)
    expect(first.cache).toBe('MISS')
    expect(JSON.parse(first.body).items).toHaveLength(1)
    expect(first.res.headers.get('cache-control')).toBe(BROWSER_CC)
    expect(first.res.headers.get('x-robots-tag')).toBe('noindex')

    const entry = await stored(cache, PROJECTS)
    expect(entry?.headers.get('content-type')).toBe('application/json')
    expect(entry?.headers.get('x-content-type-options')).toBe('nosniff')
    expect(entry?.headers.get('cache-control')).toBe('public, s-maxage=60')
    const tags = (entry?.headers.get('cache-tag') ?? '').split(',')
    expect(tags).toContain('example.test:c:projects')

    const second = await request(app, PROJECTS)
    expect(second.res.status).toBe(200)
    expect(second.cache).toBe('HIT')
    expect(second.body).toBe(first.body)
    expect(second.res.headers.get('cache-control')).toBe(BROWSER_CC)
    expect(second.res.headers.get('content-type')).toBe('application/json')
    expect(second.res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(second.res.headers.get('x-robots-tag')).toBe('noindex')
  })

  it('ignores params the routes do not read, but not the ones they do', async () => {
    const { app } = await setup()
    expect((await request(app, PROJECTS)).cache).toBe('MISS')
    expect((await request(app, `${PROJECTS}?utm_source=x`)).cache).toBe('HIT')
    expect((await request(app, `${PROJECTS}?version=live`)).cache).toBe('HIT')
    expect((await request(app, `${PROJECTS}?limit=5`)).cache).toBe('MISS')
    expect((await request(app, `${PROJECTS}?limit=5`)).cache).toBe('HIT')
  })

  it('tags an item with its entry and a singleton with its name', async () => {
    const { app, cache } = await setup()
    const item = await request(app, `${PROJECTS}/${helloId}?locale=en`)
    expect(item.res.status).toBe(200)
    expect(item.cache).toBe('MISS')
    const itemEntry = await stored(cache, `${PROJECTS}/${helloId}?locale=en`)
    expect(itemEntry?.headers.get('cache-tag')?.split(',')).toContain(
      `example.test:e:projects:${helloId}`,
    )
    expect((await request(app, `${PROJECTS}/${helloId}?locale=en`)).cache).toBe('HIT')

    await repo.update('contact-info', '_', { data: { phone: '123' } }, null)
    await repo.publish('contact-info', '_', ['en'], null)
    const single = await request(app, '/api/v1/singletons/contact-info')
    expect(single.res.status).toBe(200)
    expect(single.cache).toBe('MISS')
    const singleEntry = await stored(cache, '/api/v1/singletons/contact-info')
    expect(singleEntry?.headers.get('cache-tag')?.split(',')).toContain(
      'example.test:s:contact-info',
    )
    const hit = await request(app, '/api/v1/singletons/contact-info')
    expect(hit.cache).toBe('HIT')
    expect(hit.body).toBe(single.body)
  })

  it('does not store a response other than 200', async () => {
    const { app, cache } = await setup()
    const missing = await request(app, `${PROJECTS}/nope`)
    expect(missing.res.status).toBe(404)
    expect(await stored(cache, `${PROJECTS}/nope`)).toBeUndefined()
    expect((await request(app, `${PROJECTS}/nope`)).cache).not.toBe('HIT')
    const bad = await request(app, `${PROJECTS}?limit=x`)
    expect(bad.res.status).toBe(400)
    expect(await stored(cache, `${PROJECTS}?limit=x`)).toBeUndefined()
  })

  it('a page after a cursor is not served the first page from the cache', async () => {
    const { app } = await setup()
    const newer = await project('Newer', 'newer')
    const page = async (path: string) => {
      const out = await request(app, path)
      expect(out.res.status, path).toBe(200)
      const body = JSON.parse(out.body)
      return { cache: out.cache, next: body.next, ids: body.items.map((i: { id: string }) => i.id) }
    }
    const first = await page(`${PROJECTS}?limit=1`)
    expect(first).toMatchObject({ cache: 'MISS', ids: [newer] })
    const second = `${PROJECTS}?limit=1&after=${first.next}`
    expect(await page(second)).toEqual({ cache: 'MISS', next: null, ids: [helloId] })
    expect(await page(second)).toEqual({ cache: 'HIT', next: null, ids: [helloId] })
  })

  it('does not store the 400 of a list anonymous requests may not ask for', async () => {
    const { app, cache } = await setup()
    for (const query of ['where%5Bcategory%5D=x', 'sort=-updated_at', 'count=true', 'offset=501']) {
      const path = `${PROJECTS}?${query}`
      const refused = await request(app, path)
      expect(refused.res.status, query).toBe(400)
      expect(await stored(cache, path), query).toBeUndefined()
      expect((await request(app, path)).cache, query).not.toBe('HIT')
    }
  })

  it('purges the cached list and item when an entry is published', async () => {
    const purge = new FakeClient()
    const { app } = await setup({ purgeClient: purge })
    expect((await request(app, PROJECTS)).cache).toBe('MISS')
    const doc = await repo.create('projects', { locales: { en: { title: 'New' } } }, null)
    const res = await request(app, `${PROJECTS}/${doc.id}/publish`, {
      method: 'POST',
      headers: { 'x-test-perms': EDITOR },
      body: { locales: ['en'] },
    })
    expect(res.res.status).toBe(200)
    const tags = purge.calls.flat()
    expect(tags).toContain('example.test:c:projects')
    expect(tags).toContain(`example.test:e:projects:${doc.id}`)
  })

  it('stores for the configured max age with a purge client', async () => {
    const { app, cache } = await setup({ purgeClient: new FakeClient() })
    await request(app, PROJECTS)
    expect((await stored(cache, PROJECTS))?.headers.get('cache-control')).toBe(
      'public, s-maxage=86400',
    )
  })

  it('misses after a cacheVersion change', async () => {
    cacheCount += 1
    const cache = await caches.open(`api-cache-${cacheCount}`)
    const appOver = (cacheVersion: string) =>
      createApp(input, { cache, now, resolvePrincipal: async () => ANONYMOUS, cacheVersion })
    expect((await request(appOver('a'), PROJECTS)).cache).toBe('MISS')
    expect((await request(appOver('a'), PROJECTS)).cache).toBe('HIT')
    expect((await request(appOver('b'), PROJECTS)).cache).toBe('MISS')
    expect(await stored(cache, PROJECTS, 'a')).toBeDefined()
    expect(await stored(cache, PROJECTS, 'b')).toBeDefined()
  })
})

describe('requests that bypass the cache', () => {
  let editorId = ''

  beforeEach(async () => {
    await new RoleStore(db, now).seedBuiltins()
    const users = new UserStore(db, config.auth, now)
    editorId = (await users.create({ email: 'editor@example.test', roles: ['editor'] })).id
  })

  /** After a bypassing request, the entry is still absent and the next anonymous read misses. */
  async function expectNothingStored(app: App, cache: Cache, path: string) {
    expect(await stored(cache, path)).toBeUndefined()
    expect((await request(app, path)).cache).toBe('MISS')
  }

  it('bypasses a request with a session cookie, even one that resolves to anonymous', async () => {
    const { app, cache } = await setup({ real: true })
    const bogus = await request(app, PROJECTS, { headers: { cookie: `${SESSION_COOKIE}=bogus` } })
    expect(bogus.res.status).toBe(200)
    expect(bogus.cache).toBe('BYPASS')
    expect(bogus.res.headers.get('x-robots-tag')).toBe('noindex')
    expect(bogus.res.headers.get('cache-control')).toBe('private, no-store')
    await expectNothingStored(app, cache, PROJECTS)

    // A stored entry is not served to it either.
    const again = await request(app, PROJECTS, {
      headers: { cookie: `a=1; ${SESSION_COOKIE}=bogus` },
    })
    expect(again.cache).toBe('BYPASS')

    const session = (await new SessionStore(db, config.auth, now).create(editorId)).token
    const live = await request(app, PROJECTS, {
      headers: { cookie: `${SESSION_COOKIE}=${session}` },
    })
    expect(live.res.status).toBe(200)
    expect(live.cache).toBe('BYPASS')
  })

  it('uses the cache for a request with only other cookies', async () => {
    const { app } = await setup({ real: true })
    expect((await request(app, PROJECTS, { headers: { cookie: 'theme=dark' } })).cache).toBe('MISS')
    expect((await request(app, PROJECTS, { headers: { cookie: 'theme=dark' } })).cache).toBe('HIT')
  })

  it('bypasses a request with an Authorization header', async () => {
    const { app, cache } = await setup({ real: true })
    const { token } = await new TokenStore(db, now).create(editorId, {
      name: 'CI',
      permissions: ['projects.read'],
    })
    const bearer = await request(app, PROJECTS, { headers: { authorization: `Bearer ${token}` } })
    expect(bearer.res.status).toBe(200)
    expect(bearer.cache).toBe('BYPASS')
    await expectNothingStored(app, cache, PROJECTS)
    const again = await request(app, PROJECTS, { headers: { authorization: `Bearer ${token}` } })
    expect(again.cache).toBe('BYPASS')

    // Not a Bearer token, so the request is anonymous; the header alone rules it out.
    const basic = await request(app, `${PROJECTS}?limit=1`, {
      headers: { authorization: 'Basic dTpw' },
    })
    expect(basic.res.status).toBe(200)
    expect(basic.cache).toBe('BYPASS')
    expect(await stored(cache, `${PROJECTS}?limit=1`)).toBeUndefined()
  })

  it('bypasses drafts and signed-in principals', async () => {
    const { app, cache } = await setup()
    const draft = await request(app, `${PROJECTS}?version=draft`, {
      headers: { 'x-test-perms': EDITOR },
    })
    expect(draft.res.status).toBe(200)
    expect(draft.cache).toBe('BYPASS')
    const editor = await request(app, PROJECTS, { headers: { 'x-test-perms': EDITOR } })
    expect(editor.cache).toBe('BYPASS')
    await expectNothingStored(app, cache, PROJECTS)

    // With the live list now stored, editors still get their own reads.
    await repo.create('projects', { locales: { en: { title: 'Draft' } } }, null)
    const later = await request(app, `${PROJECTS}?version=draft`, {
      headers: { 'x-test-perms': EDITOR },
    })
    expect(later.cache).toBe('BYPASS')
    expect(JSON.parse(later.body).total).toBe(2)
    const editorLater = await request(app, PROJECTS, { headers: { 'x-test-perms': EDITOR } })
    expect(editorLater.cache).toBe('BYPASS')

    const anonymousDraft = await request(app, `${PROJECTS}?version=draft`)
    expect(anonymousDraft.res.status).toBe(401)
    expect(anonymousDraft.cache).toBe('BYPASS')
  })

  it('never caches a collection that is not public', async () => {
    const { app, cache } = await setup()
    const anonymous = await request(app, '/api/v1/collections/categories')
    expect(anonymous.res.status).toBe(401)
    expect(anonymous.cache).toBe('BYPASS')
    for (let i = 0; i < 2; i++) {
      const reader = await request(app, '/api/v1/collections/categories', {
        headers: { 'x-test-perms': 'categories.read' },
      })
      expect(reader.res.status).toBe(200)
      expect(reader.cache).toBe('BYPASS')
    }
    expect(await stored(cache, '/api/v1/collections/categories')).toBeUndefined()
  })
})
