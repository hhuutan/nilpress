import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import type { Context } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import type { ContentEvent } from '../src/content/types'
import {
  cloudflarePurgeClient,
  type PurgeClient,
  type PurgeResult,
  PurgeService,
  tagsForEvent,
} from '../src/site/purge'
import { createScheduledHandler } from '../src/system/scheduled'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const input = defineConfig({ ...testConfig, theme: testTheme })
const config = resolveConfig(input)
const db = env.DB
const SITE = 'https://example.test'
const EDITOR = 'projects.*,categories.*,contact-info.*'

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}
const repo = new ContentRepo(db, config, { now })

/** A purge client that records every call and answers from a script (default: success). */
class FakeClient implements PurgeClient {
  readonly calls: string[][] = []
  readonly script: PurgeResult[] = []

  async purgeTags(tags: string[]): Promise<PurgeResult> {
    this.calls.push([...tags])
    return this.script.shift() ?? { ok: true }
  }
}

const RATE_LIMITED: PurgeResult = { ok: false, retryable: true, status: 429 }
const FORBIDDEN: PurgeResult = { ok: false, retryable: false, status: 403 }

type QueueRow = { tag: string; enqueued_at: string; attempts: number }

async function queueRows(): Promise<QueueRow[]> {
  const { results } = await db
    .prepare('SELECT tag, enqueued_at, attempts FROM np_purge_queue ORDER BY enqueued_at, tag')
    .all<QueueRow>()
  return results
}

const range = (n: number, prefix = 'example.test:e:projects:') =>
  Array.from({ length: n }, (_, i) => `${prefix}${i}`)

/** `x-test-perms: a,b` → a user holding those permissions; no header → anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  return { kind: 'user', id: 'user-1', permissions: new Set(header.split(',').filter(Boolean)) }
}

let cacheCount = 0

async function appWith(purgeClient?: PurgeClient | null, clock: () => string = now) {
  cacheCount += 1
  const cache = await caches.open(`purge-test-${cacheCount}`)
  return createApp(input, {
    cache,
    now: clock,
    resolvePrincipal: async (c) => principalFromHeader(c),
    ...(purgeClient === undefined ? {} : { purgeClient }),
  })
}

type App = Awaited<ReturnType<typeof appWith>>
type Call = { perms?: string; body?: unknown; env?: Record<string, unknown> }

/** A request through the app; background work (`waitUntil`) has finished when it returns. */
async function call(app: App, method: string, path: string, opts: Call = {}) {
  // A same-site Origin, as a browser sends it, so mutating calls pass the CSRF guard.
  const headers: Record<string, string> = { origin: SITE }
  if (opts.perms !== undefined) headers['x-test-perms'] = opts.perms
  const body = opts.body === undefined ? null : JSON.stringify(opts.body)
  if (body !== null) headers['content-type'] = 'application/json'
  const ctx = createExecutionContext()
  const res = await app.request(
    `${SITE}${path}`,
    { method, headers, body },
    { ...env, ...opts.env },
    ctx,
  )
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
  let json: any = null
  if (res.headers.get('content-type')?.startsWith('application/json')) json = JSON.parse(text)
  return { res, text, json }
}

beforeEach(async () => {
  await resetContent(db, config)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('tagsForEvent', () => {
  const event = (collection: string, id: string): ContentEvent => ({
    type: 'entry.afterPublish',
    collection,
    id,
    locales: ['en'],
    actor: null,
  })

  it('tags a collection entry with its collection and entry tags', () => {
    expect(tagsForEvent(config, event('projects', 'p1'))).toEqual([
      'example.test:c:projects',
      'example.test:e:projects:p1',
    ])
  })

  it('tags a singleton with its singleton tag', () => {
    expect(tagsForEvent(config, event('contact-info', '_'))).toEqual([
      'example.test:s:contact-info',
    ])
    expect(tagsForEvent(config, event('site', '_'))).toEqual(['example.test:s:site'])
  })
})

describe('content events purge through createApp', () => {
  it('purges the collection and entry tags when a project is published', async () => {
    const fake = new FakeClient()
    const app = await appWith(fake)
    const created = await call(app, 'POST', '/api/v1/collections/projects', {
      perms: EDITOR,
      body: { locales: { en: { title: 'Hello', slug: 'hello' } } },
    })
    expect(created.res.status).toBe(201)
    // A draft save changes nothing live.
    expect(fake.calls).toEqual([])

    const id = created.json.id as string
    const published = await call(app, 'POST', `/api/v1/collections/projects/${id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(published.res.status).toBe(200)
    expect(fake.calls).toEqual([['example.test:c:projects', `example.test:e:projects:${id}`]])
  })

  it('purges the singleton tag when a singleton is published', async () => {
    const fake = new FakeClient()
    const app = await appWith(fake)
    const saved = await call(app, 'PATCH', '/api/v1/singletons/contact-info', {
      perms: EDITOR,
      body: { data: { phone: '123' } },
    })
    expect(saved.res.status).toBe(200)
    expect(fake.calls).toEqual([])
    const published = await call(app, 'POST', '/api/v1/singletons/contact-info/publish', {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(published.res.status).toBe(200)
    expect(fake.calls).toEqual([['example.test:s:contact-info']])
  })

  it('logs a failing purge without failing the request', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(PurgeService.prototype, 'purge').mockRejectedValueOnce(new Error('db down'))
    const app = await appWith(new FakeClient())
    const doc = await repo.create('projects', { locales: { en: { title: 'A', slug: 'a' } } }, null)
    const published = await call(app, 'POST', `/api/v1/collections/projects/${doc.id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(published.res.status).toBe(200)
    expect(logged).toHaveBeenCalledTimes(1)
  })

  it('purges a tag of the page after an edit is published (end to end)', async () => {
    const doc = await repo.create(
      'projects',
      { locales: { en: { title: 'Hello', slug: 'hello' } } },
      null,
    )
    await repo.publish('projects', doc.id, ['en'], null)
    const fake = new FakeClient()
    const app = await appWith(fake)

    const page = await call(app, 'GET', '/projects/hello')
    expect(page.res.status).toBe(200)
    expect(page.res.headers.get('x-nilpress-cache')).toBe('MISS')
    const pageTags = (page.res.headers.get('cache-tag') ?? '').split(',')
    expect(pageTags.length).toBeGreaterThan(0)

    const edited = await call(app, 'PATCH', `/api/v1/collections/projects/${doc.id}`, {
      perms: EDITOR,
      body: { locales: { en: { title: 'Hello again' } } },
    })
    expect(edited.res.status).toBe(200)
    expect(fake.calls).toEqual([])
    const published = await call(app, 'POST', `/api/v1/collections/projects/${doc.id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(published.res.status).toBe(200)

    const purged = fake.calls.flat()
    expect(purged.some((tag) => pageTags.includes(tag))).toBe(true)
    expect(pageTags).toContain(`example.test:e:projects:${doc.id}`)
  })
})

describe("the zone's purge token bucket", () => {
  const T0 = Date.UTC(2026, 10, 28, 12)
  let clock = T0
  const fixed = () => new Date(clock).toISOString()
  const at0 = (ms: number) => new Date(T0 + ms).toISOString()
  const ALL = 'example.test:all'

  /** The Cloudflare API, refusing every purge with code 1134 until `open`; `calls` has their tags. */
  function bucketApi() {
    const api = { calls: [] as string[][], open: false }
    const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = (await new Request(input, init).json()) as { tags: string[] }
      api.calls.push(body.tags)
      if (api.open) return Response.json({ success: true, result: { id: 'x' } })
      return Response.json(
        { success: false, errors: [{ code: 1134, message: 'Purge rate limited' }] },
        { status: 429 },
      )
    }) as typeof fetch
    const client = cloudflarePurgeClient({
      token: 't',
      zoneId: 'zone-1',
      zoneName: 'example.test',
      fetch: stub,
    })
    return { api, client }
  }

  const purgeState = () =>
    db.prepare("SELECT next_at, backlog FROM np_purge_state WHERE id = 'zone'").first()

  const queuedTags = async () => (await queueRows()).map((r) => r.tag)

  async function draft(slug: string): Promise<string> {
    return (await repo.create('projects', { locales: { en: { title: slug, slug } } }, null)).id
  }

  const publish = (app: App, id: string) =>
    call(app, 'POST', `/api/v1/collections/projects/${id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })

  async function queueTags(n: number): Promise<string[]> {
    const tags = range(n).sort()
    await db
      .prepare(
        'INSERT INTO np_purge_queue (tag, enqueued_at, attempts) ' +
          'SELECT value, ?, 1 FROM json_each(?)',
      )
      .bind(at0(-60_000), JSON.stringify(tags))
      .run()
    return tags
  }

  /** One cron tick at `at` with `client`; the other jobs have just run, so only a flush is due. */
  async function tick(at: string, client: PurgeClient) {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await db
      .prepare(
        'INSERT OR REPLACE INTO np_jobs (name, last_run_at, more) VALUES ' +
          "('auth.cleanup', ?1, 0), ('uploads.sweep', ?1, 0), ('audit.prune', ?1, 0), ('counters.recount', ?1, 0)",
      )
      .bind(at)
      .run()
    const handler = createScheduledHandler(input, { now: () => at, purgeClient: client })
    const ctx = createExecutionContext()
    await handler(createScheduledController({ scheduledTime: Date.parse(at) }), env, ctx)
    await waitOnExecutionContext(ctx)
  }

  beforeEach(() => {
    clock = T0
  })

  it('a 1134 answer queues and waits 12-18 s', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { api, client } = bucketApi()
    expect(await client.purgeTags(['a'])).toEqual({
      ok: false,
      retryable: true,
      status: 429,
      rateLimited: true,
    })
    api.calls.length = 0
    const app = await appWith(client, fixed)
    const id = await draft('a')
    expect((await publish(app, id)).res.status).toBe(200)
    expect(api.calls).toEqual([['example.test:c:projects', `example.test:e:projects:${id}`]])
    expect(await queuedTags()).toEqual(['example.test:c:projects', `example.test:e:projects:${id}`])
    expect(await purgeState()).toEqual({ next_at: at0(15_000), backlog: 1 })
  })

  it('no request before next_at', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { api, client } = bucketApi()
    const app = await appWith(client, fixed)
    await publish(app, await draft('a'))
    expect(api.calls).toHaveLength(1)

    clock += 5_000
    const second = await draft('b')
    expect((await publish(app, second)).res.status).toBe(200)
    expect(api.calls).toHaveLength(1)
    expect(await queuedTags()).toContain(`example.test:e:projects:${second}`)
    expect(await purgeState()).toEqual({ next_at: at0(15_000), backlog: 1 })
  })

  it('a backlog makes publishes queue', async () => {
    const { api, client } = bucketApi()
    api.open = true
    await db
      .prepare("INSERT INTO np_purge_state (id, next_at, backlog) VALUES ('zone', ?, 1)")
      .bind(at0(-60_000))
      .run()
    const app = await appWith(client, fixed)
    const id = await draft('a')
    expect((await publish(app, id)).res.status).toBe(200)
    expect(api.calls).toEqual([])
    expect(await queuedTags()).toEqual(['example.test:c:projects', `example.test:e:projects:${id}`])
  })

  it('a refusal or a pending backoff makes publishes queue, and sets the backlog', async () => {
    const { api, client } = bucketApi()
    api.open = true
    // A backoff still running, with an empty queue.
    await db
      .prepare("INSERT INTO np_purge_state (id, next_at, backlog) VALUES ('zone', ?, 0)")
      .bind(at0(10_000))
      .run()
    const app = await appWith(client, fixed)
    const id = await draft('a')
    await publish(app, id)
    expect(api.calls).toEqual([])
    expect(await queuedTags()).toHaveLength(2)
    expect(await purgeState()).toEqual({ next_at: at0(10_000), backlog: 1 })
  })

  it('sends at most 100 tags at once and queues the rest', async () => {
    const { api, client } = bucketApi()
    api.open = true
    const service = new PurgeService(db, client, fixed)
    expect(await service.purge(range(130))).toBe(true)
    expect(api.calls.map((c) => c.length)).toEqual([100])
    expect(await queuedTags()).toEqual(range(130).slice(100).sort())
    expect(await purgeState()).toEqual({ next_at: null, backlog: 1 })
  })

  it('one request per tick', async () => {
    const tags = await queueTags(250)
    const { api, client } = bucketApi()
    api.open = true
    await tick(at0(0), client)
    expect(api.calls).toEqual([tags.slice(0, 100)])
    expect(await queuedTags()).toEqual(tags.slice(100))
    await tick(at0(60_000), client)
    expect(api.calls).toEqual([tags.slice(0, 100), tags.slice(100, 200)])
    expect(await queuedTags()).toEqual(tags.slice(200))
    expect(await purgeState()).toEqual({ next_at: null, backlog: 1 })
    await tick(at0(120_000), client)
    expect(api.calls.at(-1)).toEqual(tags.slice(200))
    expect(await queuedTags()).toEqual([])
    expect(await purgeState()).toEqual({ next_at: null, backlog: 0 })
  })

  it('collapses above 500', async () => {
    // 499 queued behind a backlog; a publish queues two more: 501 tags.
    await queueTags(499)
    await db
      .prepare("INSERT INTO np_purge_state (id, next_at, backlog) VALUES ('zone', ?, 1)")
      .bind(at0(-60_000))
      .run()
    const { api, client } = bucketApi()
    api.open = true
    const app = await appWith(client, fixed)
    await publish(app, await draft('a'))
    expect(api.calls).toEqual([])
    expect(await queuedTags()).toEqual([ALL])
    await tick(at0(60_000), client)
    expect(api.calls).toEqual([[ALL]])
    expect(await queuedTags()).toEqual([])
    expect(await purgeState()).toEqual({ next_at: at0(-60_000), backlog: 0 })
  })

  it('a refused flush keeps the rows and waits for next_at', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const tags = await queueTags(3)
    const { api, client } = bucketApi()
    await tick(at0(0), client)
    expect(api.calls).toEqual([tags])
    expect((await queueRows()).map((r) => [r.tag, r.attempts])).toEqual(tags.map((t) => [t, 1]))
    expect(await purgeState()).toEqual({ next_at: at0(12_000), backlog: 1 })

    // A refusal on a request just before the next tick: that tick does not send.
    await db
      .prepare("UPDATE np_purge_state SET next_at = ? WHERE id = 'zone'")
      .bind(at0(70_000))
      .run()
    api.open = true
    await tick(at0(60_000), client)
    expect(api.calls).toHaveLength(1)
    await tick(at0(120_000), client)
    expect(api.calls).toEqual([tags, tags])
    expect(await queuedTags()).toEqual([])
  })

  it('jitter stays within 0-6 s', async () => {
    const { client } = bucketApi()
    await new PurgeService(db, client, fixed, db, { random: () => 0 }).purge(['example.test:s:a'])
    expect(await purgeState()).toEqual({ next_at: at0(12_000), backlog: 1 })
    await db.exec('DELETE FROM np_purge_state')
    await new PurgeService(db, client, fixed, db, { random: () => 0.999 }).purge([
      'example.test:s:b',
    ])
    expect(await purgeState()).toEqual({ next_at: at0(17_994), backlog: 1 })
  })
})

describe('PurgeService', () => {
  it('deduplicates, sends one request of at most 100 tags and queues the rest', async () => {
    const fake = new FakeClient()
    const service = new PurgeService(db, fake, now)
    const tags = range(230)
    expect(await service.purge([...tags, ...tags.slice(0, 10)])).toBe(true)
    expect(fake.calls).toEqual([tags.slice(0, 100)])
    expect((await queueRows()).map((r) => r.tag)).toEqual(tags.slice(100).sort())
  })

  it('queues the tags of a refused request for the flush', async () => {
    const fake = new FakeClient()
    fake.script.push(RATE_LIMITED)
    const service = new PurgeService(db, fake, now)
    expect(await service.purge(['example.test:c:projects', 'example.test:e:projects:1'])).toBe(
      false,
    )
    const queued = await queueRows()
    expect(queued.map((r) => [r.tag, r.attempts])).toEqual([
      ['example.test:c:projects', 1],
      ['example.test:e:projects:1', 1],
    ])

    // Behind the backlog, the next purge only queues.
    expect(await service.purge(['example.test:s:site'])).toBe(false)
    expect(fake.calls).toHaveLength(1)
    expect(await service.flushPurgeQueue()).toEqual({ sent: 3, remaining: 0 })
    expect(fake.calls[1]).toEqual([
      'example.test:c:projects',
      'example.test:e:projects:1',
      'example.test:s:site',
    ])
    expect(await queueRows()).toEqual([])
  })

  it('counts attempts and keeps the original enqueue time when a tag is queued again', async () => {
    const fake = new FakeClient()
    fake.script.push(RATE_LIMITED)
    const service = new PurgeService(db, fake, now)
    await service.purge(['example.test:c:projects'])
    const [first] = await queueRows()
    await service.purge(['example.test:c:projects'])
    expect(await queueRows()).toEqual([
      { tag: 'example.test:c:projects', enqueued_at: first?.enqueued_at, attempts: 2 },
    ])
  })

  it('queues tags on a network error', async () => {
    const client: PurgeClient = {
      purgeTags: async () => {
        throw new TypeError('fetch failed')
      },
    }
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await new PurgeService(db, client, now).purge(['example.test:c:projects'])
    expect((await queueRows()).map((r) => [r.tag, r.attempts])).toEqual([
      ['example.test:c:projects', 1],
    ])
    expect(logged).toHaveBeenCalled()
  })

  it('sends a tag queued twice once', async () => {
    const fake = new FakeClient()
    fake.script.push(RATE_LIMITED)
    const service = new PurgeService(db, fake, now)
    await service.purge(['example.test:c:projects', 'example.test:s:site'])
    await service.purge(['example.test:c:projects', 'example.test:e:projects:1'])
    await service.flushPurgeQueue()
    expect(fake.calls).toEqual([
      ['example.test:c:projects', 'example.test:s:site'],
      ['example.test:c:projects', 'example.test:s:site', 'example.test:e:projects:1'],
    ])
    expect(await queueRows()).toEqual([])
  })

  it('queues every tag of a refused purge, sent or not', async () => {
    const fake = new FakeClient()
    fake.script.push(RATE_LIMITED)
    const service = new PurgeService(db, fake, now)
    expect(await service.purge(range(150))).toBe(false)
    expect(fake.calls.map((c) => c.length)).toEqual([100])
    expect((await queueRows()).map((r) => r.tag).sort()).toEqual(range(150).sort())
  })

  it('never loses a purge when publishes outrun the rate limit', async () => {
    // The zone allows a burst of 25 purge requests; later ones are refused until it refills.
    let budget = 25
    const fake = new FakeClient()
    const limited: PurgeClient = {
      purgeTags: async (tags) => {
        await fake.purgeTags(tags)
        if (budget === 0) return { ...RATE_LIMITED, rateLimited: true }
        budget -= 1
        return { ok: true }
      },
    }
    const service = new PurgeService(db, limited, now)
    const tags = range(30)
    for (const tag of tags) await service.purge([tag])
    // The 26th is refused; the four after it queue without a request.
    expect(fake.calls).toHaveLength(26)
    expect((await queueRows()).map((r) => r.tag)).toEqual(tags.slice(25))

    budget = 25
    expect(await service.flushPurgeQueue()).toEqual({ sent: 5, remaining: 0 })
    expect(fake.calls.at(-1)).toEqual(tags.slice(25))
  })

  it('flushes the queue oldest first, at most 100 tags', async () => {
    const fake = new FakeClient()
    fake.script.push(RATE_LIMITED)
    const service = new PurgeService(db, fake, now)
    await service.purge(['example.test:s:b'])
    await service.purge(['example.test:s:a'])
    await service.purge(range(120))
    fake.calls.length = 0

    expect(await service.flushPurgeQueue()).toEqual({ sent: 100, remaining: 22 })
    expect(fake.calls[0]?.slice(0, 2)).toEqual(['example.test:s:b', 'example.test:s:a'])
    expect(await service.flushPurgeQueue()).toEqual({ sent: 22, remaining: 0 })
    expect(fake.calls).toHaveLength(2)
  })

  it('a refused flush keeps the rows as they were', async () => {
    const fake = new FakeClient()
    const service = new PurgeService(db, fake, now)
    fake.script.push(RATE_LIMITED)
    await service.purge(range(250))
    fake.calls.length = 0

    fake.script.push(RATE_LIMITED)
    expect(await service.flushPurgeQueue()).toEqual({ sent: 0, remaining: 250 })
    expect(fake.calls.map((c) => c.length)).toEqual([100])
    expect((await queueRows()).every((r) => r.attempts === 1)).toBe(true)
    expect(await service.flushPurgeQueue()).toEqual({ sent: 100, remaining: 150 })
  })

  it('keeps the rows a request queued while a flush was in flight', async () => {
    const seed = new FakeClient()
    seed.script.push(RATE_LIMITED)
    await new PurgeService(db, seed, now).purge(['example.test:c:projects'])

    let release = () => {}
    const latch = new Promise<void>((resolve) => {
      release = resolve
    })
    let started = () => {}
    const inFlight = new Promise<void>((resolve) => {
      started = resolve
    })
    const slow: PurgeClient = {
      purgeTags: async () => {
        started()
        await latch
        return { ok: true }
      },
    }
    const flushing = new PurgeService(db, slow, now).flushPurgeQueue()
    await inFlight
    // A request queues a tag already queued, and a new one: the flush went out before its
    // change may have been committed.
    const queuing = new FakeClient()
    await new PurgeService(db, queuing, now).purge([
      'example.test:c:projects',
      'example.test:e:projects:2',
    ])
    expect(queuing.calls).toEqual([])
    release()
    expect(await flushing).toEqual({ sent: 1, remaining: 0 })
    expect((await queueRows()).map((r) => [r.tag, r.attempts])).toEqual([
      ['example.test:c:projects', 2],
      ['example.test:e:projects:2', 1],
    ])
  })

  it('drops and logs tags on a non-retryable failure', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = new FakeClient()
    fake.script.push(FORBIDDEN)
    await new PurgeService(db, fake, now).purge(['example.test:c:projects'])
    expect(fake.calls).toHaveLength(1)
    expect(await queueRows()).toEqual([])
    expect(logged).toHaveBeenCalledTimes(1)
    expect(String(logged.mock.calls[0]?.[0])).toContain('403')
  })

  it('records the last permanent failure until a purge succeeds', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = new FakeClient()
    const service = new PurgeService(db, fake, now)
    expect(await service.lastFailure()).toBeNull()
    fake.script.push(FORBIDDEN)
    await service.purge(['example.test:c:projects', 'example.test:s:site'])
    const failure = await service.lastFailure()
    expect(failure).toEqual({ at: expect.any(String), status: 403, dropped: 2 })

    // A retryable failure is queued, not dropped: the record stays as it was.
    fake.script.push(RATE_LIMITED)
    await service.purge(['example.test:c:categories'])
    expect(await service.lastFailure()).toEqual(failure)

    const app = await appWith(fake)
    const status = await call(app, 'GET', '/api/v1/system/cache', { perms: 'settings.manage' })
    expect(status.json).toEqual({ mode: 'purge', queued: 1, lastFailure: failure })

    expect(await service.flushPurgeQueue()).toEqual({ sent: 1, remaining: 0 })
    expect(await service.lastFailure()).toBeNull()
    const after = await call(app, 'GET', '/api/v1/system/cache', { perms: 'settings.manage' })
    expect(after.json).toEqual({ mode: 'purge', queued: 0, lastFailure: null })
  })

  it("clears a recorded failure on a request's success", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = new FakeClient()
    const service = new PurgeService(db, fake, now)
    fake.script.push(FORBIDDEN)
    await service.purge(['example.test:c:projects'])
    expect(await service.lastFailure()).not.toBeNull()
    await service.purge(['example.test:c:projects'])
    expect(await service.lastFailure()).toBeNull()
  })

  it('records a failed zone lookup as a permanent failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchStub = async () =>
      new Response(JSON.stringify({ success: true, result: [] }), { status: 200 })
    const client = cloudflarePurgeClient({
      token: 't',
      zoneName: 'www.example.test',
      fetch: fetchStub as typeof fetch,
    })
    const service = new PurgeService(db, client, now)
    await service.purge(['example.test:s:site'])
    expect(await service.lastFailure()).toEqual({
      at: expect.any(String),
      status: 200,
      dropped: 1,
    })
  })

  it('purges nothing without a client, and a flush empties the queue', async () => {
    const fake = new FakeClient()
    fake.script.push(RATE_LIMITED)
    await new PurgeService(db, fake, now).purge(['example.test:c:projects'])
    const service = new PurgeService(db, null, now)
    expect(await service.purge(['example.test:s:site'])).toBe(false)
    expect((await queueRows()).map((r) => r.tag)).toEqual(['example.test:c:projects'])
    expect(await service.flushPurgeQueue()).toEqual({ sent: 0, remaining: 0 })
    expect(await queueRows()).toEqual([])
  })
})

describe('cloudflarePurgeClient', () => {
  const API = 'https://api.cloudflare.com/client/v4'

  type Seen = {
    method: string
    url: string
    auth: string | null
    type: string | null
    body: string
  }

  /** A fake `fetch` answering zone lookups from `zones` and purges with `purge`. */
  function fakeFetch(zones: Record<string, string>, purge: () => Response = () => okPurge()) {
    const seen: Seen[] = []
    const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.get('authorization'),
        type: req.headers.get('content-type'),
        body: req.method === 'GET' ? '' : await req.text(),
      })
      const url = new URL(req.url)
      if (req.method === 'GET' && url.pathname === '/client/v4/zones') {
        const name = url.searchParams.get('name') ?? ''
        const id = zones[name]
        return Response.json({ success: true, result: id === undefined ? [] : [{ id, name }] })
      }
      return purge()
    }
    return { seen, fetch: impl as typeof fetch }
  }

  const okPurge = () => Response.json({ success: true, result: { id: 'x' } })

  it('looks the zone up once, walking up the host, and posts the tags', async () => {
    const f = fakeFetch({ 'example.com': 'zone-1' })
    const client = cloudflarePurgeClient({
      token: 'secret',
      zoneName: 'www.shop.example.com',
      fetch: f.fetch,
    })
    expect(await client.purgeTags(['a', 'b'])).toEqual({ ok: true })
    expect(await client.purgeTags(['c'])).toEqual({ ok: true })
    expect(f.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      `GET ${API}/zones?name=www.shop.example.com`,
      `GET ${API}/zones?name=shop.example.com`,
      `GET ${API}/zones?name=example.com`,
      `POST ${API}/zones/zone-1/purge_cache`,
      `POST ${API}/zones/zone-1/purge_cache`,
    ])
    for (const s of f.seen) expect(s.auth).toBe('Bearer secret')
    const posts = f.seen.filter((s) => s.method === 'POST')
    expect(posts.map((s) => JSON.parse(s.body))).toEqual([{ tags: ['a', 'b'] }, { tags: ['c'] }])
    for (const s of posts) expect(s.type).toBe('application/json')
  })

  it('uses a given zone id without a lookup', async () => {
    const f = fakeFetch({})
    const client = cloudflarePurgeClient({
      token: 'secret',
      zoneId: 'zone-9',
      zoneName: 'example.com',
      fetch: f.fetch,
    })
    expect(await client.purgeTags(['a'])).toEqual({ ok: true })
    expect(f.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      `POST ${API}/zones/zone-9/purge_cache`,
    ])
  })

  it('gives up without trying a single label or more than three names', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const short = fakeFetch({})
    const client = cloudflarePurgeClient({
      token: 't',
      zoneName: 'shop.example.com',
      fetch: short.fetch,
    })
    expect(await client.purgeTags(['a'])).toEqual({ ok: false, retryable: false, status: 200 })
    expect(short.seen.map((s) => s.url)).toEqual([
      `${API}/zones?name=shop.example.com`,
      `${API}/zones?name=example.com`,
    ])

    const long = fakeFetch({ 'example.com': 'zone-1' })
    const deep = cloudflarePurgeClient({
      token: 't',
      zoneName: 'a.b.c.example.com',
      fetch: long.fetch,
    })
    expect(await deep.purgeTags(['a'])).toEqual({ ok: false, retryable: false, status: 200 })
    expect(long.seen.map((s) => s.url)).toEqual([
      `${API}/zones?name=a.b.c.example.com`,
      `${API}/zones?name=b.c.example.com`,
      `${API}/zones?name=c.example.com`,
    ])
    expect(logged).toHaveBeenCalled()
  })

  it('retries a zone lookup that failed retryably', async () => {
    let down = true
    const f = fakeFetch({ 'example.com': 'zone-1' })
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (down) {
        down = false
        return new Response('unavailable', { status: 503 })
      }
      return f.fetch(input, init)
    }) as typeof fetch
    const client = cloudflarePurgeClient({ token: 't', zoneName: 'example.com', fetch: flaky })
    expect(await client.purgeTags(['a'])).toEqual({ ok: false, retryable: true, status: 503 })
    expect(await client.purgeTags(['a'])).toEqual({ ok: true })
  })

  it('maps purge responses to results', async () => {
    const cases: [() => Response, PurgeResult][] = [
      [
        () => new Response('slow down', { status: 429 }),
        { ok: false, retryable: true, status: 429 },
      ],
      [
        () =>
          Response.json(
            { success: false, errors: [{ code: 1134, message: 'Purge rate limited' }] },
            { status: 429 },
          ),
        { ok: false, retryable: true, status: 429, rateLimited: true },
      ],
      [
        () => Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 429 }),
        { ok: false, retryable: true, status: 429 },
      ],
      [
        () => Response.json({ success: false, errors: [{ code: 1134 }] }, { status: 503 }),
        { ok: false, retryable: true, status: 503 },
      ],
      [() => new Response('oops', { status: 502 }), { ok: false, retryable: true, status: 502 }],
      [() => new Response('no', { status: 403 }), { ok: false, retryable: false, status: 403 }],
      [
        () => Response.json({ success: false, errors: [] }, { status: 200 }),
        { ok: false, retryable: false, status: 200 },
      ],
      [
        () => {
          throw new TypeError('network down')
        },
        { ok: false, retryable: true, status: 0 },
      ],
    ]
    for (const [respond, expected] of cases) {
      const f = fakeFetch({}, respond)
      const client = cloudflarePurgeClient({
        token: 't',
        zoneId: 'zone-1',
        zoneName: 'example.com',
        fetch: f.fetch,
      })
      expect(await client.purgeTags(['a'])).toEqual(expected)
    }
  })
})

describe('GET /api/v1/system/cache', () => {
  it('needs settings.manage', async () => {
    const app = await appWith()
    expect((await call(app, 'GET', '/api/v1/system/cache')).res.status).toBe(401)
    expect((await call(app, 'GET', '/api/v1/system/cache', { perms: EDITOR })).res.status).toBe(403)
  })

  it('reports short-ttl without a token and purge with one', async () => {
    const app = await appWith()
    const admin = { perms: 'settings.manage' }
    const short = await call(app, 'GET', '/api/v1/system/cache', admin)
    expect(short.res.status).toBe(200)
    expect(short.json).toEqual({ mode: 'short-ttl', queued: 0, lastFailure: null })

    const fake = new FakeClient()
    fake.script.push(RATE_LIMITED)
    await new PurgeService(db, fake, now).purge(['example.test:c:projects'])
    const purge = await call(app, 'GET', '/api/v1/system/cache', {
      ...admin,
      env: { NILPRESS_PURGE_TOKEN: 'token' },
    })
    expect(purge.json).toEqual({ mode: 'purge', queued: 1, lastFailure: null })
  })

  it('reports short-ttl on a workers.dev site even with a token', async () => {
    const workers = defineConfig({
      ...input,
      site: { url: 'https://nilpress-test.workers.dev', name: 'Test Site' },
    })
    const app = createApp(workers, { now, resolvePrincipal: async (c) => principalFromHeader(c) })
    const ctx = createExecutionContext()
    const res = await app.request(
      'https://nilpress-test.workers.dev/api/v1/system/cache',
      { headers: { 'x-test-perms': 'settings.manage' } },
      { ...env, NILPRESS_PURGE_TOKEN: 'token' },
      ctx,
    )
    await waitOnExecutionContext(ctx)
    expect(await res.json()).toEqual({ mode: 'short-ttl', queued: 0, lastFailure: null })
  })

  it('follows an injected client', async () => {
    const app = await appWith(new FakeClient())
    const res = await call(app, 'GET', '/api/v1/system/cache', { perms: 'settings.manage' })
    expect(res.json).toEqual({ mode: 'purge', queued: 0, lastFailure: null })
    const none = await appWith(null)
    const off = await call(none, 'GET', '/api/v1/system/cache', {
      perms: 'settings.manage',
      env: { NILPRESS_PURGE_TOKEN: 'token' },
    })
    expect(off.json).toEqual({ mode: 'short-ttl', queued: 0, lastFailure: null })
  })
})
