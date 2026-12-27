import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS } from '../src/auth/principal'
import { defineCollection, defineConfig, defineSingleton } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { countingFetch, HookBus } from '../src/events/bus'
import type { DomainEvent, HookContext } from '../src/events/types'
import { text } from '../src/fields/builders'
import { definePlugin, type PluginDef } from '../src/plugins/define'
import { allTablesFor, type TableSpec } from '../src/schema/model'
import { createScheduledHandler } from '../src/system/scheduled'
import { countedEnv } from './helpers/count-env'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'

function withPlugins(...defs: PluginDef[]) {
  return defineConfig({ ...testConfig, plugins: defs.map(definePlugin) })
}

function problemsOf(input: ReturnType<typeof defineConfig>): string[] {
  try {
    resolveConfig(input)
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError)
    return (err as ConfigError).problems
  }
  throw new Error('expected a ConfigError')
}

const table = (name: string, indexes: string[] = []): TableSpec => ({
  name,
  kind: 'table',
  columns: [{ name: 'id', type: 'TEXT', notNull: true }],
  primaryKey: ['id'],
  indexes: indexes.map((i) => ({ name: i, columns: ['id'], unique: false })),
})

describe('plugin permissions', () => {
  it('rejects a foreign prefix and a two-segment CRUD permission', () => {
    expect(problemsOf(withPlugins({ name: 'y', permissions: ['x.read'] }))).toHaveLength(1)
    expect(problemsOf(withPlugins({ name: 'y', permissions: ['y.read'] }))).toHaveLength(1)
    expect(problemsOf(withPlugins({ name: 'y', permissions: ['y.publish'] }))).toHaveLength(1)
  })

  it('accepts longer and non-CRUD permissions, and lists them in config.permissions', () => {
    const config = resolveConfig(
      withPlugins({ name: 'y', permissions: ['y.export.run', 'y.sync'] }),
    )
    expect(config.plugins[0]?.permissions).toEqual(['y.export.run', 'y.sync'])
    expect(config.permissions).toContain('y.sync')
    expect(config.permissions).toContain('y.export.run')
  })

  it('lists access strings and admin permissions, sorted, without public', () => {
    expect(resolveConfig(testConfig).permissions).toEqual([
      'audit.view',
      'categories.create',
      'categories.delete',
      'categories.publish',
      'categories.read',
      'categories.update',
      'contact-info.create',
      'contact-info.delete',
      'contact-info.publish',
      'contact-info.read',
      'contact-info.update',
      'media.delete',
      'media.read',
      'media.update',
      'media.upload',
      'projects.create',
      'projects.delete',
      'projects.publish',
      'projects.update',
      'roles.manage',
      'settings.manage',
      'users.manage',
    ])
  })
})

describe('plugin names, tables and collections', () => {
  it('rejects bad and duplicate plugin names', () => {
    expect(problemsOf(withPlugins({ name: 'Demo' }))).toHaveLength(1)
    expect(problemsOf(withPlugins({ name: 'demo' }, { name: 'demo' }))).toEqual([
      'Duplicate plugin name "demo"',
    ])
  })

  it('rejects tables and indexes outside the plugin prefix', () => {
    expect(problemsOf(withPlugins({ name: 'y', tables: [table('c_x')] }))).toHaveLength(1)
    expect(problemsOf(withPlugins({ name: 'y', tables: [table('p_other_x')] }))).toHaveLength(1)
    expect(problemsOf(withPlugins({ name: 'y', tables: [table('p_y_x', ['ix_x'])] }))).toHaveLength(
      1,
    )
    expect(
      resolveConfig(withPlugins({ name: 'y-z', tables: [table('p_y_z_log', ['p_y_z_ix_log'])] }))
        .plugins,
    ).toHaveLength(1)
  })

  it('rejects a table that two plugins both declare', () => {
    // `p_a_b_x` is a valid name for plugin `a-b` and for `a` with suffix `b_x`.
    expect(
      problemsOf(
        withPlugins(
          { name: 'a', tables: [table('p_a_b_x')] },
          { name: 'a-b', tables: [table('p_a_b_x')] },
        ),
      ),
    ).toHaveLength(1)
  })

  it('rejects plugin collections that collide with core or reserved names', () => {
    const coll = (name: string) => [defineCollection(name, { fields: { t: text() } })]
    expect(problemsOf(withPlugins({ name: 'y', collections: coll('projects') }))[0]).toContain(
      'Duplicate collection name "projects"',
    )
    expect(problemsOf(withPlugins({ name: 'y', collections: coll('media') }))).toHaveLength(1)
    expect(problemsOf(withPlugins({ name: 'y', collections: coll('theme') }))).toHaveLength(1)
    expect(
      resolveConfig(withPlugins({ name: 'y', collections: coll('events') })).collections.has(
        'events',
      ),
    ).toBe(true)
  })

  it('reserves names for user collections and singletons', () => {
    for (const name of ['audit', 'theme', 'forms', 'plugins', 'media']) {
      const input = defineConfig({
        ...testConfig,
        collections: [...(testConfig.collections ?? []), defineCollection(name, { fields: {} })],
      })
      expect(problemsOf(input)).toHaveLength(1)
    }
  })

  it('rejects reserved names as user collections, user singletons and plugin singletons', () => {
    const single = (name: string) => [defineSingleton(name, { fields: { t: text() } })]
    const site = problemsOf(
      defineConfig({ ...testConfig, collections: [defineCollection('site', { fields: {} })] }),
    )
    expect(site[0]).toContain('built-in singleton')
    for (const name of ['audit', 'theme', 'forms', 'plugins', 'media']) {
      const user = defineConfig({
        ...testConfig,
        singletons: [...(testConfig.singletons ?? []), ...single(name)],
      })
      expect(problemsOf(user)).toHaveLength(1)
      expect(problemsOf(withPlugins({ name: 'y', singletons: single(name) }))).toHaveLength(1)
    }
  })

  it('merges a plugin singleton with a free name', () => {
    const config = resolveConfig(
      withPlugins({
        name: 'y',
        singletons: [defineSingleton('banner', { fields: { t: text() } })],
      }),
    )
    expect(config.collections.get('banner')?.singleton).toBe(true)
    expect(config.permissions).toContain('banner.update')
  })

  it('rejects a plugin table or index name used twice, or an index named like a table', () => {
    expect(
      problemsOf(withPlugins({ name: 'y', tables: [table('p_y_a'), table('p_y_a')] })),
    ).toHaveLength(1)
    expect(
      problemsOf(withPlugins({ name: 'y', tables: [table('p_y_a', ['p_y_a'])] })),
    ).toHaveLength(1)
    expect(
      problemsOf(
        withPlugins({ name: 'y', tables: [table('p_y_a', ['p_y_i']), table('p_y_b', ['p_y_i'])] }),
      ),
    ).toHaveLength(1)
  })

  it('adds plugin tables to allTablesFor', () => {
    const config = resolveConfig(withPlugins({ name: 'demo', tables: [table('p_demo_log')] }))
    expect(allTablesFor(config).map((t) => t.name)).toContain('p_demo_log')
  })
})

describe('plugin routes', () => {
  const demo = definePlugin({
    name: 'demo',
    routes: (app) => {
      app.get('/ping', (c) => c.json({ pong: true }))
    },
    publicRoutes: [
      { path: '/demo.txt', handler: (c) => c.text('hello') },
      { path: '/skip.txt', handler: async (_c, next) => next() },
    ],
  })

  async function get(path: string) {
    const app = createApp(defineConfig({ ...testConfig, plugins: [demo] }), {
      resolvePrincipal: async () => ANONYMOUS,
    })
    const ctx = createExecutionContext()
    const res = await app.request(`${SITE}${path}`, { headers: { origin: SITE } }, env, ctx)
    const body = await res.text()
    await waitOnExecutionContext(ctx)
    return { status: res.status, body, headers: res.headers }
  }

  it('mounts routes at /api/v1/plugins/<name> under the /api middleware', async () => {
    const res = await get('/api/v1/plugins/demo/ping')
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ pong: true })
    expect(res.headers.get('x-robots-tag')).toBe('noindex')
  })

  it('puts the CSRF guard in front of plugin routes', async () => {
    const app = createApp(
      defineConfig({
        ...testConfig,
        plugins: [
          definePlugin({ name: 'demo', routes: (a) => void a.post('/x', (c) => c.text('ok')) }),
        ],
      }),
      { resolvePrincipal: async () => ANONYMOUS },
    )
    const res = await app.request(`${SITE}/api/v1/plugins/demo/x`, { method: 'POST' }, env)
    expect(res.status).toBe(403)
  })

  it('serves publicRoutes at the site root and lets a handler fall through', async () => {
    const res = await get('/demo.txt')
    expect(res.status).toBe(200)
    expect(res.body).toBe('hello')
    expect((await get('/skip.txt')).status).toBe(404)
  })

  it('rejects publicRoutes under reserved prefixes or with bad characters', () => {
    const handler = demo.publicRoutes?.[0]?.handler as NonNullable<
      PluginDef['publicRoutes']
    >[0]['handler']
    for (const path of ['/api/x', '/admin', '/media/a', '/forms/f', '/x y', 'x.txt']) {
      expect(
        problemsOf(withPlugins({ name: 'y', publicRoutes: [{ path, handler }] })),
      ).toHaveLength(1)
    }
  })

  it('accepts a Hono pattern path such as the IndexNow key file', () => {
    const handler = demo.publicRoutes?.[0]?.handler as NonNullable<
      PluginDef['publicRoutes']
    >[0]['handler']
    const path = '/:file{[A-Za-z0-9-]{8,128}\\.txt}'
    expect(
      resolveConfig(withPlugins({ name: 'y', publicRoutes: [{ path, handler }] })).plugins,
    ).toHaveLength(1)
  })
})

describe('plugin hooks', () => {
  it('delivers entry.afterPublish to a definePlugin plugin', async () => {
    const seen: string[] = []
    const plugin = definePlugin({
      name: 'rec',
      hooks: {
        'entry.afterPublish': async (e) => {
          seen.push(e.id)
        },
      },
    })
    const config = resolveConfig(defineConfig({ ...testConfig, plugins: [plugin] }))
    expect(config.plugins).toEqual([plugin])
    const { HookBus } = await import('../src/events/bus')
    const bus = new HookBus(config.plugins)
    await bus.dispatch(
      [
        {
          type: 'entry.afterPublish',
          collection: 'projects',
          id: 'e1',
          locales: ['en'],
          actor: null,
        },
      ],
      {} as never,
    )
    expect(seen).toEqual(['e1'])
  })
})

describe('hook delivery', () => {
  const EDITOR = 'projects.*,categories.*'
  const STAMP = Date.UTC(2026, 10, 28)
  let t = STAMP
  const now = () => {
    t += 1000
    return new Date(t).toISOString()
  }
  const db = env.DB
  const config = resolveConfig(testConfig)

  const published = (n: number): DomainEvent => ({
    type: 'entry.afterPublish',
    collection: 'projects',
    id: `p${n}`,
    locales: ['en'],
    actor: null,
  })

  async function queue(events: DomainEvent[]): Promise<void> {
    await db.batch(
      events.map((e, i) =>
        db
          .prepare(
            'INSERT INTO np_deliveries (id, event, enqueued_at, attempts) VALUES (?, ?, ?, 0)',
          )
          .bind(`d${i}`, JSON.stringify(e), new Date(STAMP + i).toISOString()),
      ),
    )
  }
  const queued = async () =>
    (await db.prepare('SELECT COUNT(*) AS n FROM np_deliveries').first<{ n: number }>())?.n ?? 0

  /** One cron tick of a site with `plugins`, `perTick` deliveries at most. */
  async function tick(plugins: PluginDef[], perTick: number): Promise<void> {
    const input = defineConfig({
      ...testConfig,
      plugins: plugins.map(definePlugin),
      limits: { deliveriesPerTick: perTick },
    })
    const handler = createScheduledHandler(input, { now })
    const ctx = createExecutionContext()
    await handler(createScheduledController({ scheduledTime: t }), env, ctx)
    await waitOnExecutionContext(ctx)
  }

  beforeEach(async () => {
    await resetContent(db, config)
    // The timer jobs ran just now: none is overdue, so the ticks deliver.
    await db
      .prepare(
        'INSERT INTO np_jobs (name, last_run_at, more) VALUES ' +
          "('auth.cleanup', ?1, 0), ('uploads.sweep', ?1, 0), ('audit.prune', ?1, 0), ('counters.recount', ?1, 0)",
      )
      .bind(new Date(t).toISOString())
      .run()
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function publishRequest(
    platform: 'free' | 'paid',
    spy: () => void,
    e = env,
    subscribedTo: 'entry.afterPublish' | 'form.updated' = 'entry.afterPublish',
  ) {
    const hook = definePlugin({
      name: 'watcher',
      hooks: {
        [subscribedTo]: async () => {
          spy()
        },
      },
    })
    const app = createApp(defineConfig({ ...testConfig, platform, plugins: [hook] }), {
      now,
      purgeClient: null,
      resolvePrincipal: async () => ({
        kind: 'user',
        id: 'user-1',
        permissions: new Set(EDITOR.split(',')),
      }),
    })
    const doc = await new ContentRepo(db, config, { now }).create(
      'projects',
      { locales: { en: { title: 'Hello', slug: 'hello' } } },
      null,
    )
    return {
      id: doc.id,
      run: async () => {
        const ctx = createExecutionContext()
        const res = await app.request(
          `${SITE}/api/v1/collections/projects/${doc.id}/publish`,
          {
            method: 'POST',
            headers: { origin: SITE, 'content-type': 'application/json' },
            body: JSON.stringify({ locales: ['en'] }),
          },
          e,
          ctx,
        )
        await res.text()
        await waitOnExecutionContext(ctx)
        return res
      },
    }
  }

  it('on free, a publish runs no hook in the request', async () => {
    const counted = countedEnv(env)
    const spy = vi.fn()
    const { run } = await publishRequest('free', spy, counted.env as typeof env)
    const { res } = await counted.expectWithin('admin.publish', run)
    expect(res.status).toBe(200)
    expect(spy).not.toHaveBeenCalled()
    expect(await queued()).toBe(1)
    const row = await db.prepare('SELECT event, attempts FROM np_deliveries').first<{
      event: string
      attempts: number
    }>()
    expect(JSON.parse(row?.event ?? '{}')).toMatchObject({ type: 'entry.afterPublish' })
    expect(row?.attempts).toBe(0)
    // One batch carries the queued row; nothing else is sent after the response.
    const batches = counted
      .log()
      .filter((c) => c.binding === 'd1' && c.method === 'batch')
      .filter((c) => c.binding === 'd1' && c.sql.some((q) => q.includes('np_deliveries')))
    expect(batches).toHaveLength(1)
    expect(counted.fetch()).toBeLessThanOrEqual(1)
  })

  it('on free, an event no hook subscribes to is not queued', async () => {
    const { run } = await publishRequest('free', () => {}, env, 'form.updated')
    expect((await run()).status).toBe(200)
    expect(await queued()).toBe(0)
  })

  it('on paid, hooks run after the response as before', async () => {
    const spy = vi.fn()
    const { run } = await publishRequest('paid', spy)
    expect((await run()).status).toBe(200)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(await queued()).toBe(0)
  })

  it('the deliveries job runs queued hooks', async () => {
    const seen: string[] = []
    const plugin: PluginDef = {
      name: 'rec',
      hooks: {
        'entry.afterPublish': async (e) => {
          seen.push(e.id)
        },
      },
    }
    await queue([1, 2, 3, 4, 5].map(published))
    await tick([plugin], 2)
    expect(seen).toEqual(['p1', 'p2'])
    expect(await queued()).toBe(3)
    await tick([plugin], 2)
    expect(seen).toEqual(['p1', 'p2', 'p3', 'p4'])
    expect(await queued()).toBe(1)
    await tick([plugin], 2)
    expect(seen).toEqual(['p1', 'p2', 'p3', 'p4', 'p5'])
    expect(await queued()).toBe(0)
    const job = await db.prepare("SELECT more FROM np_jobs WHERE name = 'deliveries'").first<{
      more: number
    }>()
    expect(job?.more).toBe(0)
  })

  it('a failing hook retries, then drops after 5 attempts', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    let calls = 0
    const plugin: PluginDef = {
      name: 'flaky',
      hooks: {
        'entry.afterPublish': async () => {
          calls++
          throw new Error('boom')
        },
      },
    }
    await queue([published(1)])
    for (let i = 1; i <= 4; i++) {
      await tick([plugin], 3)
      expect(await queued()).toBe(1)
      const row = await db.prepare('SELECT attempts FROM np_deliveries').first<{
        attempts: number
      }>()
      expect(row?.attempts).toBe(i)
    }
    expect(error.mock.calls.filter((c) => String(c[0]).includes('dropped'))).toHaveLength(0)
    await tick([plugin], 3)
    expect(calls).toBe(5)
    expect(await queued()).toBe(0)
    const dropped = error.mock.calls.filter((c) => String(c[0]).includes('dropped'))
    expect(dropped).toEqual([
      [
        'Nilpress: hook delivery dropped after 5 attempts',
        { plugin: 'flaky', type: 'entry.afterPublish' },
      ],
    ])
  })

  it('ctx.fetch stops at 40', async () => {
    const outcome: { ok: number; error?: string } = { ok: 0 }
    const fetchSpy = vi.fn(async () => new Response('ok'))
    const bus = new HookBus([
      definePlugin({
        name: 'greedy',
        hooks: {
          'entry.afterPublish': async (_e, ctx) => {
            for (let i = 0; i < 41; i++) {
              try {
                await ctx.fetch('https://example.test/')
                outcome.ok++
              } catch (err) {
                outcome.error = (err as Error).message
              }
            }
          },
        },
      }),
    ])
    const ctx: HookContext = {
      env: env as HookContext['env'],
      config,
      request: { host: 'example.test', url: `${SITE}/` },
      waitUntil: () => {},
      fetch: countingFetch(fetchSpy as unknown as typeof fetch),
      log: () => {},
    }
    await bus.deliver(published(1), ctx)
    expect(outcome.ok).toBe(40)
    expect(outcome.error).toBe(
      'Nilpress: more than 40 outbound requests in one invocation (Workers Free allows 50)',
    )
    expect(fetchSpy).toHaveBeenCalledTimes(40)
    // A new invocation (a new counting fetch) starts from zero.
    outcome.ok = 0
    await bus.deliver(published(2), { ...ctx, fetch: countingFetch(fetchSpy as never) })
    expect(outcome.ok).toBe(40)
  })

  it('one cron tick shares the 40-request budget across its events and hooks', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('ok'))
    const results: { plugin: string; id: string; ok: number; rejected: string[] }[] = []
    const greedy = (name: string): PluginDef => ({
      name,
      hooks: {
        'entry.afterPublish': async (e, ctx) => {
          const r = { plugin: name, id: e.id, ok: 0, rejected: [] as string[] }
          results.push(r)
          for (let i = 0; i < 11; i++) {
            try {
              await ctx.fetch('https://example.test/')
              r.ok++
            } catch (err) {
              r.rejected.push((err as Error).message)
            }
          }
        },
      },
    })
    await queue([published(1), published(2)])
    await tick([greedy('a'), greedy('b')], 5)
    // 2 events x 2 hooks x 11 calls = 44: the first 40 go out, the last 4 are rejected.
    expect(fetchSpy).toHaveBeenCalledTimes(40)
    expect(results.reduce((n, r) => n + r.ok, 0)).toBe(40)
    const rejected = results.flatMap((r) => r.rejected)
    expect(rejected).toHaveLength(4)
    for (const m of rejected) {
      expect(m).toBe(
        'Nilpress: more than 40 outbound requests in one invocation (Workers Free allows 50)',
      )
    }
  })
})
