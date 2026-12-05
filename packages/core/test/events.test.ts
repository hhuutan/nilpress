import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context, Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { errorResponse } from '../src/api/errors'
import { createApp, type NilpressAppEnv } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import { HookBus } from '../src/events/bus'
import type { DomainEvent, HookContext } from '../src/events/types'
import { HookRejection, type Plugin } from '../src/plugins/define'
import { PathIndex } from '../src/site/paths'
import type { PurgeClient, PurgeResult } from '../src/site/purge'
import { buildRouteTable } from '../src/site/router'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'
const EDITOR = 'projects.*,categories.*,contact-info.*'
const config = resolveConfig(testConfig)
const db = env.DB

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

/** `x-test-perms: a,b` → a user holding those permissions; no header → anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  return { kind: 'user', id: 'user-1', permissions: new Set(header.split(',').filter(Boolean)) }
}

/** A purge client that records every call, plus the path index row count at that moment. */
class FakeClient implements PurgeClient {
  readonly calls: string[][] = []
  readonly pathRows: number[] = []

  async purgeTags(tags: string[]): Promise<PurgeResult> {
    this.calls.push([...tags])
    const row = await db.prepare('SELECT COUNT(*) AS n FROM np_entry_paths').first<{ n: number }>()
    this.pathRows.push(row?.n ?? 0)
    return { ok: true }
  }
}

/** An app over a fresh copy of the fixture, with `plugins` set on its resolved config. */
function appWith(
  plugins: Plugin[],
  purgeClient: PurgeClient | null = null,
  /** Extra routes, under `/api/v1/plugins/probe` (an app's routes are fixed once it is created). */
  probeRoutes?: (app: Hono<NilpressAppEnv>) => void,
  /** Hooks run in the request on the paid platform; on free they are queued for the cron. */
  platform: 'free' | 'paid' = 'paid',
): Hono<NilpressAppEnv> {
  const probe = probeRoutes === undefined ? [] : [{ name: 'probe', routes: probeRoutes }]
  const input = defineConfig({ ...testConfig, platform, plugins: [...plugins, ...probe] })
  return createApp(input, {
    now,
    purgeClient,
    resolvePrincipal: async (c) => principalFromHeader(c),
  })
}

type Call = { perms?: string; body?: unknown }

/** A request through the app; after-response work (`waitUntil`) has finished when it returns. */
async function call(app: Hono<NilpressAppEnv>, method: string, path: string, opts: Call = {}) {
  const headers: Record<string, string> = { origin: SITE }
  if (opts.perms !== undefined) headers['x-test-perms'] = opts.perms
  const body = opts.body === undefined ? null : JSON.stringify(opts.body)
  if (body !== null) headers['content-type'] = 'application/json'
  const ctx = createExecutionContext()
  const res = await app.request(`${SITE}${path}`, { method, headers, body }, env, ctx)
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
  const json: any = text === '' ? null : JSON.parse(text)
  return { status: res.status, json }
}

const repo = new ContentRepo(db, config, { now })

async function draftProject(title = 'Hello', slug = 'hello'): Promise<string> {
  const doc = await repo.create('projects', { locales: { en: { title, slug } } }, null)
  return doc.id
}

/** A plugin that records every event of the given types it receives. */
function recorder(name: string, types: DomainEvent['type'][]) {
  const seen: { event: DomainEvent; ctx: HookContext }[] = []
  const hooks: Record<string, (e: DomainEvent, ctx: HookContext) => Promise<void>> = {}
  for (const type of types) {
    hooks[type] = async (event, ctx) => {
      seen.push({ event, ctx })
    }
  }
  return { plugin: { name, hooks } as Plugin, seen }
}

const baseContext = (log: HookContext['log'] = () => {}): HookContext => ({
  env: env as HookContext['env'],
  config,
  request: { host: 'example.test', url: `${SITE}/` },
  waitUntil: () => {},
  fetch: (...args) => fetch(...args),
  log,
})

beforeEach(async () => {
  await resetContent(db, config)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('entry.beforeSave', () => {
  it('saves what the hook returns', async () => {
    const plugin: Plugin = {
      name: 'upper',
      hooks: {
        'entry.beforeSave': async (e) => {
          const en = e.input.locales?.en ?? {}
          const title = typeof en.title === 'string' ? en.title.toUpperCase() : en.title
          return { ...e.input, locales: { ...e.input.locales, en: { ...en, title } } }
        },
      },
    }
    const app = appWith([plugin])
    const res = await call(app, 'POST', '/api/v1/collections/projects', {
      perms: EDITOR,
      body: { locales: { en: { title: 'hello', slug: 'hello' } } },
    })
    expect(res.status).toBe(201)
    expect(res.json.locales.en.title).toBe('HELLO')
    const saved = await repo.getDocument('projects', res.json.id)
    expect(saved?.locales.en?.title).toBe('HELLO')
  })

  it('ignores a non-object result and saves the input unchanged', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bad: Plugin = {
      name: 'bad',
      // biome-ignore lint/suspicious/noExplicitAny: simulating a plugin that breaks the contract
      hooks: { 'entry.beforeSave': (async () => null) as any },
    }
    const app = appWith([bad])
    const res = await call(app, 'POST', '/api/v1/collections/projects', {
      perms: EDITOR,
      body: { locales: { en: { title: 'plain', slug: 'plain' } } },
    })
    expect(res.status).toBe(201)
    expect(res.json.locales.en.title).toBe('plain')
    expect(errors).toHaveBeenCalledTimes(1)
  })

  it('passes each plugin the previous result, with the request input and actor', async () => {
    const seen: unknown[] = []
    const first: Plugin = {
      name: 'first',
      hooks: {
        'entry.beforeSave': async (e) => {
          seen.push({ collection: e.collection, id: e.id, actor: e.actor, input: e.input })
          return { ...e.input, data: { ...e.input.data, featured: true } }
        },
      },
    }
    const second: Plugin = {
      name: 'second',
      hooks: {
        'entry.beforeSave': async (e) => {
          seen.push(e.input.data)
        },
      },
    }
    const app = appWith([first, second])
    const id = await draftProject()
    const res = await call(app, 'PATCH', `/api/v1/collections/projects/${id}`, {
      perms: EDITOR,
      body: { locales: { en: { title: 'Changed' } } },
    })
    expect(res.status).toBe(200)
    expect(res.json.data.featured).toBe(true)
    expect(seen).toEqual([
      {
        collection: 'projects',
        id,
        actor: 'user-1',
        input: { locales: { en: { title: 'Changed' } } },
      },
      { featured: true },
    ])
  })

  it('answers 422 rejected for a HookRejection and saves nothing', async () => {
    const plugin: Plugin = {
      name: 'deny',
      hooks: {
        'entry.beforeSave': async () => {
          throw new HookRejection('no')
        },
      },
    }
    const app = appWith([plugin])
    const res = await call(app, 'POST', '/api/v1/collections/projects', {
      perms: EDITOR,
      body: { locales: { en: { title: 'Hello', slug: 'hello' } } },
    })
    expect(res.status).toBe(422)
    expect(res.json.error.code).toBe('validation_failed')
    expect(res.json.error.message).toBe('no')
    expect(res.json.error.details[0].code).toBe('rejected')
    const draft = config.collections.get('projects')?.tables.draftMain as string
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${draft}`).first<{ n: number }>()
    expect(row?.n).toBe(0)
  })

  it('keeps the details a HookRejection carries', async () => {
    const details = [{ path: 'locales.en.title', code: 'rejected', message: 'banned word' }]
    const plugin: Plugin = {
      name: 'deny',
      hooks: {
        'entry.beforeSave': async () => {
          throw new HookRejection('banned', details)
        },
      },
    }
    const id = await draftProject()
    const res = await call(appWith([plugin]), 'PATCH', `/api/v1/collections/projects/${id}`, {
      perms: EDITOR,
      body: { locales: { en: { title: 'x' } } },
    })
    expect(res.status).toBe(422)
    expect(res.json.error.details).toEqual(details)
  })

  it('runs after the expectedUpdatedAt check and ignores the expectedUpdatedAt it returns', async () => {
    const calls: unknown[] = []
    const plugin: Plugin = {
      name: 'stale',
      hooks: {
        'entry.beforeSave': async (e) => {
          calls.push(e.input)
          return { ...e.input, expectedUpdatedAt: 'nonsense' }
        },
      },
    }
    const app = appWith([plugin])
    const id = await draftProject()
    const conflict = await call(app, 'PATCH', `/api/v1/collections/projects/${id}`, {
      perms: EDITOR,
      body: { locales: { en: { title: 'x' } }, expectedUpdatedAt: '2000-01-01T00:00:00.000Z' },
    })
    expect(conflict.status).toBe(409)
    expect(calls).toEqual([])
    const ok = await call(app, 'PATCH', `/api/v1/collections/projects/${id}`, {
      perms: EDITOR,
      body: { locales: { en: { title: 'x' } } },
    })
    expect(ok.status).toBe(200)
    expect(calls).toHaveLength(1)
  })
})

describe('after-response hooks', () => {
  it('delivers entry.afterPublish and entry.afterSave with the saved field names', async () => {
    const { plugin, seen } = recorder('rec', ['entry.afterSave', 'entry.afterPublish'])
    const app = appWith([plugin])
    const id = await draftProject()
    const saved = await call(app, 'PATCH', `/api/v1/collections/projects/${id}`, {
      perms: EDITOR,
      body: { locales: { en: { title: 'Changed' } } },
    })
    expect(saved.status).toBe(200)
    expect(seen.map((s) => s.event)).toEqual([
      {
        type: 'entry.afterSave',
        collection: 'projects',
        id,
        locales: ['en'],
        actor: 'user-1',
        fields: ['title'],
      },
    ])

    const published = await call(app, 'POST', `/api/v1/collections/projects/${id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(published.status).toBe(200)
    expect(seen[1]?.event).toEqual({
      type: 'entry.afterPublish',
      collection: 'projects',
      id,
      locales: ['en'],
      actor: 'user-1',
    })
  })

  it('lists the data and locale keys after beforeSave in afterSave.fields, sorted', async () => {
    const before: Plugin = {
      name: 'stamp',
      hooks: {
        'entry.beforeSave': async (e) => ({
          ...e.input,
          data: { ...e.input.data, featured: true },
        }),
      },
    }
    const { plugin, seen } = recorder('rec', ['entry.afterSave'])
    const app = appWith([before, plugin])
    const res = await call(app, 'POST', '/api/v1/collections/projects', {
      perms: EDITOR,
      body: { locales: { en: { title: 'A', slug: 'a' }, vi: { title: 'B' } } },
    })
    expect(res.status).toBe(201)
    expect(seen[0]?.event).toMatchObject({ fields: ['featured', 'slug', 'title'] })
  })

  it('logs a throwing hook and still runs the other plugin, answering 200', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken: Plugin = {
      name: 'broken',
      hooks: {
        'entry.afterPublish': async () => {
          throw new Error('boom')
        },
      },
    }
    const { plugin, seen } = recorder('fine', ['entry.afterPublish'])
    const app = appWith([broken, plugin])
    const id = await draftProject()
    const res = await call(app, 'POST', `/api/v1/collections/projects/${id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(res.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(logged).toHaveBeenCalledTimes(1)
    const message = String(logged.mock.calls[0]?.[0])
    expect(message).toContain('broken')
    expect(message).toContain('entry.afterPublish')
  })

  it('logs a hook that does not settle within the timeout and moves on', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stuck: Plugin = {
      name: 'stuck',
      hooks: { 'media.uploaded': () => new Promise<void>(() => {}) },
    }
    const { plugin, seen } = recorder('fine', ['media.uploaded'])
    const bus = new HookBus([stuck, plugin], { timeoutMs: 50 })
    await bus.dispatch([{ type: 'media.uploaded', id: 'm1', actor: null }], baseContext())
    expect(seen).toHaveLength(1)
    expect(logged).toHaveBeenCalledTimes(1)
    const message = String(logged.mock.calls[0]?.[0])
    expect(message).toContain('stuck')
    expect(message).toContain('media.uploaded')
    expect(message).toContain('timed out')
  })

  it('hands an owned event to its last hook uncopied, and a copy to every other hook', async () => {
    const got: Record<string, DomainEvent> = {}
    const plugin = (name: string): Plugin => ({
      name,
      hooks: {
        'media.uploaded': async (e) => {
          got[name] = e
          // A hook may change what it gets: no other hook sees the change.
          ;(e as { id: string }).id = `changed by ${name}`
        },
      },
    })
    const bus = new HookBus([plugin('first'), plugin('second'), plugin('last')])
    const event: DomainEvent = { type: 'media.uploaded', id: 'm1', actor: null }
    expect(await bus.deliver(event, baseContext(), { owned: true })).toEqual([])
    expect(got.last).toBe(event)
    expect(got.first).not.toBe(event)
    expect(got.second).not.toBe(event)
    expect(got.first).toEqual({ ...event, id: 'changed by first' })
    expect(got.second).toEqual({ ...event, id: 'changed by second' })

    // Not owned (the default): every hook gets a copy, and the caller's event is untouched.
    const kept: DomainEvent = { type: 'media.uploaded', id: 'm2', actor: null }
    await bus.deliver(kept, baseContext())
    expect(got.last).not.toBe(kept)
    expect(kept).toEqual({ type: 'media.uploaded', id: 'm2', actor: null })
  })

  it('prefixes ctx.log with the plugin name and drops secret keys', async () => {
    const lines: unknown[][] = []
    const plugin: Plugin = {
      name: 'chatty',
      hooks: {
        'media.uploaded': async (_e, ctx) => {
          ctx.log('x', { token: 'abc', ok: 1, Password: 'pw', nested: { Cookie: 'c', fine: 2 } })
        },
      },
    }
    const bus = new HookBus([plugin])
    await bus.dispatch(
      [{ type: 'media.uploaded', id: 'm1', actor: null }],
      baseContext((msg, extra) => lines.push([msg, extra])),
    )
    const output = JSON.stringify(lines)
    expect(output).toContain('chatty')
    expect(output).toContain('ok')
    expect(output).toContain('fine')
    expect(output).not.toContain('abc')
    expect(output).not.toContain('pw')
    expect(output).not.toContain('"c"')
  })

  it('logs to the console through the app context', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {})
    const plugin: Plugin = {
      name: 'chatty',
      hooks: {
        'entry.afterPublish': async (_e, ctx) => {
          ctx.log('x', { token: 'abc', ok: 1 })
        },
      },
    }
    const id = await draftProject()
    await call(appWith([plugin]), 'POST', `/api/v1/collections/projects/${id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    const output = JSON.stringify(logged.mock.calls)
    expect(output).toContain('chatty')
    expect(output).toContain('ok')
    expect(output).not.toContain('abc')
  })

  it('delivers events a route emits, without purging for them', async () => {
    const fake = new FakeClient()
    const { plugin, seen } = recorder('rec', ['media.uploaded'])
    const app = appWith([plugin], fake, (sub) =>
      sub.post('/emit', (c) => {
        c.get('emit')({ type: 'media.uploaded', id: 'm1', actor: 'user-1' })
        return c.json({ ok: true })
      }),
    )
    const res = await call(app, 'POST', '/api/v1/plugins/probe/emit')
    expect(res.status).toBe(200)
    expect(seen.map((s) => s.event)).toEqual([
      { type: 'media.uploaded', id: 'm1', actor: 'user-1' },
    ])
    expect(fake.calls).toEqual([])
  })
})

describe('the request flush', () => {
  it('purges after the path index sync', async () => {
    const fake = new FakeClient()
    const app = appWith([], fake)
    const id = await draftProject()
    const res = await call(app, 'POST', `/api/v1/collections/projects/${id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(res.status).toBe(200)
    expect(fake.calls).toHaveLength(1)
    expect(fake.pathRows).toEqual([1])
  })

  it('sends the tags of every event and of c.get("purge") in one purge call', async () => {
    const fake = new FakeClient()
    const a = await draftProject('A', 'a')
    const b = await draftProject('B', 'b')
    const app = appWith([], fake, (sub) =>
      sub.post('/two', async (c) => {
        const r = c.get('repo')
        await r.update('projects', a, { locales: { en: { title: 'A2' } } }, null)
        await r.publish('projects', a, ['en'], null)
        await r.publish('projects', b, ['en'], null)
        c.get('purge')(['example.test:m:x', 'example.test:c:projects'])
        return c.json({ ok: true })
      }),
    )
    const res = await call(app, 'POST', '/api/v1/plugins/probe/two')
    expect(res.status).toBe(200)
    expect(fake.calls).toHaveLength(1)
    expect([...(fake.calls[0] ?? [])].sort()).toEqual(
      [
        'example.test:c:projects',
        `example.test:e:projects:${a}`,
        `example.test:e:projects:${b}`,
        'example.test:m:x',
      ].sort(),
    )
  })

  it('purges the tags of c.get("purge") without any event', async () => {
    const fake = new FakeClient()
    const app = appWith([], fake, (sub) =>
      sub.post('/purge', (c) => {
        c.get('purge')(['example.test:m:x'])
        return c.json({ ok: true })
      }),
    )
    expect((await call(app, 'POST', '/api/v1/plugins/probe/purge')).status).toBe(200)
    expect(fake.calls).toEqual([['example.test:m:x']])
  })

  it('delivers site.pathsChanged with absolute URLs and the request host', async () => {
    const { plugin, seen } = recorder('rec', ['site.pathsChanged'])
    const app = appWith([plugin])
    const id = await draftProject()
    await call(app, 'POST', `/api/v1/collections/projects/${id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(seen.map((s) => s.event)).toEqual([
      {
        type: 'site.pathsChanged',
        collection: 'projects',
        id,
        added: ['https://example.test/projects/hello'],
        updated: [],
        removed: [],
      },
    ])
    expect(seen[0]?.ctx.request).toEqual({
      host: 'example.test',
      url: `https://example.test/api/v1/collections/projects/${id}/publish`,
    })

    // A draft save changes no live path: no event.
    await call(app, 'PATCH', `/api/v1/collections/projects/${id}`, {
      perms: EDITOR,
      body: { locales: { en: { title: 'Draft only' } } },
    })
    expect(seen).toHaveLength(1)
  })
})

describe('PathIndex.sync results', () => {
  const routes = buildRouteTable(config, [])
  const index = new PathIndex(db, config, routes, now)
  const none = { added: [], updated: [], removed: [] }

  it('reports added, moved, updated and removed paths', async () => {
    const id = await draftProject()
    await repo.publish('projects', id, ['en'], null)
    expect(await index.sync('projects', id)).toEqual({ ...none, added: ['/projects/hello'] })
    expect(await index.sync('projects', id)).toEqual(none)

    await repo.update('projects', id, { locales: { en: { slug: 'hi' } } }, null)
    await repo.publish('projects', id, ['en'], null)
    expect(await index.sync('projects', id)).toEqual({
      ...none,
      added: ['/projects/hi'],
      removed: ['/projects/hello'],
    })

    await repo.update('projects', id, { locales: { en: { title: 'New title' } } }, null)
    await repo.publish('projects', id, ['en'], null)
    expect(await index.sync('projects', id)).toEqual({ ...none, updated: ['/projects/hi'] })

    await repo.unpublish('projects', id, 'all', null)
    expect(await index.sync('projects', id)).toEqual({ ...none, removed: ['/projects/hi'] })
  })

  it('reports nothing for a collection without an item route', async () => {
    const doc = await repo.create('categories', { locales: { en: { name: 'C', slug: 'c' } } }, null)
    expect(await index.sync('categories', doc.id)).toEqual(none)
  })
})

describe('extraStatements', () => {
  beforeEach(async () => {
    await db.batch([
      db.prepare('DROP TABLE IF EXISTS scratch_events'),
      db.prepare('CREATE TABLE scratch_events (type TEXT, id TEXT, live INTEGER, draft INTEGER)'),
    ])
  })

  it('appends its statements to the write batch', async () => {
    const extra = new ContentRepo(db, config, {
      now,
      extraStatements: ({ event, live, draft }) => [
        db
          .prepare('INSERT INTO scratch_events (type, id, live, draft) VALUES (?, ?, ?, ?)')
          .bind(event.type, event.id, live === null ? 0 : 1, draft === null ? 0 : 1),
      ],
    })
    const doc = await extra.create('projects', { locales: { en: { title: 'A', slug: 'a' } } }, null)
    await extra.publish('projects', doc.id, ['en'], null)
    await extra.unpublish('projects', doc.id, 'all', null)
    await extra.delete('projects', doc.id, null)
    const { results } = await db
      .prepare('SELECT type, id, live, draft FROM scratch_events ORDER BY rowid')
      .all()
    expect(results).toEqual([
      { type: 'entry.afterSave', id: doc.id, live: 0, draft: 1 },
      { type: 'entry.afterPublish', id: doc.id, live: 1, draft: 1 },
      { type: 'entry.afterUnpublish', id: doc.id, live: 0, draft: 1 },
      { type: 'entry.afterDelete', id: doc.id, live: 0, draft: 0 },
    ])
  })

  it('covers review requests', async () => {
    const types: string[] = []
    const extra = new ContentRepo(db, config, {
      now,
      extraStatements: ({ event }) => {
        types.push(event.type)
        return []
      },
    })
    const id = await draftProject()
    await extra.requestReview('projects', id, null)
    expect(types).toEqual(['entry.reviewRequested'])
  })

  it('writes nothing when one of its statements fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const events: DomainEvent[] = []
    const extra = new ContentRepo(db, config, {
      now,
      emit: (e) => events.push(e),
      extraStatements: () => [db.prepare('INSERT INTO missing_table (x) VALUES (1)')],
    })
    const id = await draftProject()
    const err = await extra.publish('projects', id, ['en'], null).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    // A missing table reads as a database behind the config.
    expect(errorResponse(err).status).toBe(503)
    const doc = await repo.getDocument('projects', id)
    expect(doc?.status.en).toBe('draft')
    expect(events).toEqual([])
  })
})
