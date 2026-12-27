import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context } from 'hono'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NilpressAppEnv, NilpressEnv } from '../src/app'
import { checkVerifier, makeVerifier, resetPepperWarning } from '../src/auth/password'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { RoleStore } from '../src/auth/roles'
import { TokenStore } from '../src/auth/tokens'
import { UserStore } from '../src/auth/users'
import { defineCollection, defineConfig } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import type { EntryView } from '../src/content/types'
import { images, text } from '../src/fields/builders'
import { attachments, defineForm, phone } from '../src/forms/define'
import { createApp, createWorker, warmUpOf } from '../src/index'
import { definePlugin } from '../src/plugins/define'
import { extendTheme } from '../src/site/extend-theme'
import { allCacheTag } from '../src/site/purge'
import type { Theme } from '../src/site/theme'
import { benchMarker, ENDPOINT_CLASSES, type EndpointClassId } from '../src/system/contract'
import { JOBS } from '../src/system/jobs'
import { DEFAULT_WARM_UP_PASSES, WARM_UP_STEP_TURNS, type WarmUpStep } from '../src/system/warm-up'
import { WarmWorld } from '../src/system/warm-up-world'
import { countedEnv } from './helpers/count-env'
import { TEST_SALT, testCredential, testKey } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

/** The bodies the warm-up's stand-in of the Cloudflare API (`warmFetch`) was sent, in order. */
const warmFetchBodies = vi.hoisted(() => [] as string[])
/** What the warm-up stored in its stand-in edge cache (`warmCache`), by request path, in order. */
const warmCachePuts = vi.hoisted(() => [] as { path: string; res: Response }[])
vi.mock('../src/system/warm-up-world', async (importOriginal) => {
  const world = await importOriginal<typeof import('../src/system/warm-up-world')>()
  const warmFetch: typeof fetch = (input, init) => {
    warmFetchBodies.push(typeof init?.body === 'string' ? init.body : '')
    return world.warmFetch(input, init)
  }
  const warmCache = (): Cache => {
    const cache = world.warmCache()
    const put = cache.put.bind(cache)
    cache.put = (req, res) => {
      const url = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url
      warmCachePuts.push({ path: new URL(url).pathname, res: res.clone() })
      return put(req, res)
    }
    return cache
  }
  return { ...world, warmFetch, warmCache }
})

const SITE = 'https://example.test'
/** A form with attachments, as a site's quote request: Turnstile on, no Turnstile keys set. */
const contactForm = defineForm('contact', {
  turnstile: true,
  fields: {
    name: text({ required: true }),
    phone: phone({ required: true }),
    photos: attachments({ max: 2 }),
  },
  statuses: { new: 'New' },
})
const input = defineConfig({ ...testConfig, theme: testTheme, forms: [contactForm] })
const config = resolveConfig(input)
const OWNER: Principal = { kind: 'user', id: 'owner', permissions: new Set(['*']) }
const noCache = {
  match: async () => undefined,
  put: async () => {},
  delete: async () => false,
} as unknown as Cache

/** Signed in as the owner with the `x-test-owner` header, else anonymous. */
const resolvePrincipal = async (c: Context<NilpressAppEnv>) =>
  c.req.header('x-test-owner') === undefined ? ANONYMOUS : OWNER
const opts = {
  now: () => '2026-11-28T00:00:00.000Z',
  cache: noCache,
  purgeClient: null,
  resolvePrincipal,
}

/** The request a Worker gets: `ExportedHandler.fetch` wants the runtime's request type. */
type WorkerRequest = Request<unknown, IncomingRequestCfProperties>
type Worker = ReturnType<typeof createWorker>

/** One request through `worker` with its `waitUntil` work done: status, headers and body. */
async function call(
  worker: Worker,
  path: string,
  init: RequestInit = {},
  bindings: NilpressEnv = env,
) {
  const ctx = createExecutionContext()
  const res = (await worker.fetch?.(
    new Request(`${SITE}${path}`, init) as WorkerRequest,
    bindings,
    ctx,
  )) as Response
  const body = await res.text()
  await waitOnExecutionContext(ctx)
  return { status: res.status, headers: [...res.headers], body }
}

let projectId = ''
/** The owner: signs in with `PASSWORD`, and holds `ownerToken`, an API token of every permission. */
const OWNER_EMAIL = 'owner@example.test'
const PASSWORD = 'correct horse battery'
let ownerToken = ''

beforeAll(async () => {
  await resetContent(env.DB, config)
  const seedNow = () => opts.now()
  await new RoleStore(env.DB, seedNow).seedBuiltins()
  const owner = await new UserStore(env.DB, config.auth, seedNow).create({
    email: OWNER_EMAIL,
    credential: await testCredential(PASSWORD),
    roles: ['owner'],
  })
  ownerToken = (
    await new TokenStore(env.DB, seedNow).create(owner.id, { name: 'test', permissions: ['*'] })
  ).token
  // Content through the admin API: a category and a published project that relates to it.
  const seed = createApp(input, { ...opts, resolvePrincipal: async () => OWNER })
  const api = async (method: string, path: string, body: unknown) => {
    const res = await seed.request(
      `${SITE}/api/v1${path}`,
      {
        method,
        headers: { origin: SITE, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    )
    expect(res.status, `${method} ${path}`).toBeLessThan(300)
    return (await res.json()) as { id: string }
  }
  const categories = []
  for (const name of ['Kitchens', 'Bathrooms']) {
    const { id } = await api('POST', '/collections/categories', {
      locales: { en: { name, slug: name.toLowerCase() } },
    })
    categories.push(id)
  }
  const project = await api('POST', '/collections/projects', {
    data: { featured: true, category: categories[0], tags: categories },
    locales: {
      en: {
        title: 'Oak kitchen',
        slug: 'oak-kitchen',
        body: {
          doc: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Done.' }] }],
          },
        },
      },
    },
  })
  projectId = project.id
  await api('POST', `/collections/projects/${projectId}/publish`, { locales: 'all' })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  warmCachePuts.length = 0
})

/**
 * A fresh instance of every module (`vi.resetModules()`): the core, the test theme and config,
 * and the options of the Worker, so that no value memoised by an earlier Worker carries over.
 */
async function freshSite() {
  vi.resetModules()
  const core = await import('../src/index')
  const contract = await import('../src/system/contract')
  const { ANONYMOUS: anonymous } = await import('../src/auth/principal')
  const { testTheme: theme } = await import('./helpers/theme')
  const { testConfig: fixture } = await import('./helpers/fixture')
  const siteOpts = {
    ...opts,
    resolvePrincipal: async (c: Context<NilpressAppEnv>) =>
      c.req.header('x-test-owner') === undefined ? anonymous : OWNER,
  }
  // The default principal resolver: API tokens and session cookies.
  const { resolvePrincipal: _, ...authOpts } = opts
  return {
    core,
    contract,
    input: defineConfig({ ...fixture, theme, forms: [contactForm] }),
    opts: siteOpts,
    authOpts,
  }
}

/** A JSON POST from the site's origin. */
const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { origin: SITE, 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

/** The session cookie a response sets (`name=value`), or `''`. */
const sessionOf = (headers: [string, string][]) =>
  headers.find(([name]) => name === 'set-cookie')?.[1].split(';')[0] ?? ''

describe('a request after the warm-up', () => {
  it('a warmed worker answers every class byte-for-byte like an unwarmed one', async () => {
    const key = await testKey(PASSWORD)
    const token = { authorization: `Bearer ${ownerToken}` }
    // Each request, given the session cookie of the sign-in before it.
    const requests: [string, (cookie: string) => RequestInit][] = [
      ['/projects/oak-kitchen', () => ({})],
      ['/', () => ({})],
      // Anonymous, through the API cache.
      ['/api/v1/collections/projects?limit=10', () => ({})],
      // Signed in with an API token.
      ['/api/v1/collections/projects?version=draft', () => ({ headers: token })],
      [`/api/v1/collections/projects/${projectId}?version=draft`, () => ({ headers: token })],
      ['/api/v1/auth/salt', () => post({ email: 'nobody@example.test' })],
      ['/api/v1/auth/login', () => post({ email: OWNER_EMAIL, key })],
      // The password changed to itself, in the session of that sign-in.
      [
        '/api/v1/auth/password',
        (cookie) => post({ currentKey: key, newSalt: TEST_SALT, newKey: key }, { cookie }),
      ],
    ]
    const run = async (worker: Worker) => {
      // Bindings of its own: the site secret is cached per database binding.
      const counted = countedEnv(env)
      const out = []
      let cookie = ''
      for (const [path, init] of requests) {
        counted.reset()
        const res = await call(worker, path, init(cookie), counted.env)
        cookie = sessionOf(res.headers) || cookie
        // A session token is random: the rest of the cookie is compared.
        const headers = res.headers.map(([name, value]): [string, string] => [
          name,
          name === 'set-cookie' ? value.replace(/=[^;]+/, '=<token>') : value,
        ])
        // The calls, not the rows they read: the first run creates the site secret.
        const calls = counted
          .log()
          .map((c) => (c.binding === 'd1' ? { method: c.method, sql: c.sql } : c))
        out.push({ path, ...res, headers, d1: calls })
      }
      // Two cron ticks from the same jobs state: auth.cleanup, then uploads.sweep.
      await env.DB.prepare('DELETE FROM np_jobs').run()
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      for (let tick = 0; tick < 2; tick++) {
        counted.reset()
        log.mockClear()
        const ctx = createExecutionContext()
        const controller = {
          scheduledTime: Date.parse(opts.now()),
          cron: '* * * * *',
          noRetry: () => {},
        } as ScheduledController
        await worker.scheduled?.(controller, counted.env, ctx)
        await waitOnExecutionContext(ctx)
        // The marker's counts, not its random isolate id.
        const marker = log.mock.calls
          .map((c) => String(c[0]))
          .filter((line) => line.startsWith('nilpress-cron '))
          .map((line) => {
            const {
              isolate: _,
              version: __,
              ...rest
            } = JSON.parse(line.slice('nilpress-cron '.length))
            return rest
          })
        const calls = counted
          .log()
          .map((c) => (c.binding === 'd1' ? { method: c.method, sql: c.sql } : c))
        out.push({ tick, marker, d1: calls })
      }
      log.mockRestore()
      return out
    }
    // The unwarmed reference first, then each warmed Worker, each in modules of its own: a value
    // the reference memoised cannot hide one the warm-up would have memoised before it.
    const reference = await freshSite()
    const without = await run(
      reference.core.createWorker(
        { ...reference.input, performance: { warmUp: false } },
        reference.authOpts,
      ),
    )
    expect(without.map((r) => ('status' in r ? r.status : r.marker))).toEqual([
      200,
      200,
      200,
      200,
      200,
      200,
      200,
      204,
      [{ job: 'auth.cleanup', n: 1, classN: 1 }],
      [{ job: 'uploads.sweep', n: 2, classN: 1 }],
    ])
    expect(without[0]).toMatchObject({ body: expect.stringContaining('Oak kitchen') })
    for (const passes of [1, 3]) {
      const site = await freshSite()
      const warmed = site.core.createWorker(
        { ...site.input, performance: { warmUp: { passes } } },
        site.authOpts,
      )
      const report = await site.core.warmUpOf(warmed)
      expect(report?.passes, `passes ${passes}`).toBe(passes)
      expect(report?.steps.length, `passes ${passes}`).toBeGreaterThan(0)
      expect(await run(warmed), `passes ${passes}`).toEqual(without)
    }
  })
})

describe('performance.warmUp', () => {
  it('more than one pass on the Free plan warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const passes = (n: number, platform?: 'free' | 'paid') =>
      resolveConfig({
        ...input,
        ...(platform === undefined ? {} : { platform }),
        performance: { warmUp: { passes: n } },
      })
    // One pass, or the paid plan: silent.
    passes(1)
    passes(1, 'free')
    passes(5, 'paid')
    expect(warn).not.toHaveBeenCalled()
    for (let i = 0; i < 2; i++) passes(4)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      'Nilpress: performance.warmUp.passes = 4 on platform "free": each pass makes the Worker start-up longer, and on a Workers Free account 4 passes took it to 626 ms, over the 300 ms start-up limit',
    )
  })

  it('performance.warmUp accepts true, false and { passes: 1..20 }', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const resolve = (warmUp: unknown) =>
      resolveConfig({ ...input, performance: { warmUp: warmUp as never } }).performance
    expect(DEFAULT_WARM_UP_PASSES).toBe(1)
    expect(resolveConfig({ ...input }).performance).toEqual({
      warmUp: true,
      passes: DEFAULT_WARM_UP_PASSES,
    })
    expect(resolve(true)).toEqual({ warmUp: true, passes: DEFAULT_WARM_UP_PASSES })
    expect(resolve({})).toEqual({ warmUp: true, passes: DEFAULT_WARM_UP_PASSES })
    expect(resolve(false)).toEqual({ warmUp: false })
    expect(resolve({ passes: 1 })).toEqual({ warmUp: true, passes: 1 })
    expect(resolve({ passes: 20 })).toEqual({ warmUp: true, passes: 20 })
    for (const passes of [0, 21, 1.5, '3']) {
      let problems: string[] = []
      try {
        resolve({ passes })
      } catch (err) {
        expect(err, String(passes)).toBeInstanceOf(ConfigError)
        problems = (err as ConfigError).problems
      }
      expect(problems, String(passes)).toEqual([
        expect.stringContaining('performance.warmUp.passes'),
      ])
    }
  })
})

describe('warm-up', () => {
  it('sends every hot request at startup without randomness, time, timers or I/O', async () => {
    const realResponse = globalThis.Response
    const consoleBefore = Object.getOwnPropertyDescriptors(console)
    const spies = [
      vi.spyOn(crypto, 'getRandomValues'),
      vi.spyOn(crypto, 'randomUUID'),
      vi.spyOn(Math, 'random'),
      vi.spyOn(Date, 'now'),
      vi.spyOn(performance, 'now'),
      vi.spyOn(globalThis, 'fetch'),
      vi.spyOn(globalThis, 'setTimeout'),
      vi.spyOn(globalThis, 'setInterval'),
    ]
    // `new Date()` reads the clock too: counted by a stand-in that is the real `Date` otherwise.
    let clockReads = 0
    vi.stubGlobal(
      'Date',
      new Proxy(Date, {
        construct(target, args, newTarget) {
          if (args.length === 0) clockReads++
          return Reflect.construct(target, args, newTarget)
        },
      }),
    )
    const worker = createWorker({ ...input }, { cacheVersion: 'test' })
    const report = await warmUpOf(worker)
    vi.unstubAllGlobals()
    expect(spies.map((s) => s.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
    expect(clockReads).toBe(0)
    // Every request got the answer it gets on real data: pages first, then the public API and
    // forms, the admin (an entry read with a session, every class with an API token), sign-in,
    // and a scheduled event per cron job (the uploads sweep in its media turn, then its forms
    // turn). An upload's body is one byte too long: its write cannot run during startup.
    expect(report?.steps.map((s) => `${s.cls} ${s.method} ${s.path} ${s.status}`)).toEqual([
      'page.list GET /projects 200',
      'page.item GET /projects/warm-up-1 200',
      'page.static GET / 200',
      'page.item GET /vi/du-an/warm-up-1 200',
      'page.notFound GET /warm-up-not-found 404',
      'page.hit GET / 200',
      'crawl.sitemap GET /robots.txt 200',
      'crawl.sitemap GET /sitemap.xml 200',
      'crawl.sitemap GET /sitemap-pages.xml 200',
      'crawl.sitemap GET /sitemap-projects-en-1.xml 200',
      'api.read GET /api/v1/collections/projects?limit=10 200',
      'form.submit POST /forms/contact 201',
      'form.ticket POST /forms/contact/uploads 201',
      'form.put PUT /forms/contact/uploads/warmupform01/1 400',
      'admin.read GET /api/v1/collections/projects/warmupentry1?version=draft 200',
      'admin.read GET /api/v1/collections/projects?limit=20&version=draft 200',
      'admin.dashboard GET /api/v1/admin/dashboard 200',
      'admin.save PATCH /api/v1/collections/projects/warmupentry1 200',
      'admin.publish POST /api/v1/collections/projects/warmupentry1/publish 200',
      'media.ticket POST /api/v1/media/uploads 201',
      'media.put PUT /api/v1/media/uploads/warmupupload/w800.webp 400',
      'media.complete POST /api/v1/media/uploads/warmupupload/complete 201',
      'export.page GET /api/v1/forms/contact/export.csv 200',
      'system.batch POST /api/v1/system/reindex 200',
      'auth.salt POST /api/v1/auth/salt 200',
      'auth.login POST /api/v1/auth/login 200',
      'auth.reauth POST /api/v1/auth/password 204',
      'cron.tick:purge.flush SCHEDULED * * * * * null',
      'cron.tick:deliveries SCHEDULED * * * * * null',
      'cron.tick:auth.cleanup SCHEDULED * * * * * null',
      'cron.tick:uploads.sweep SCHEDULED * * * * * null',
      'cron.tick:uploads.sweep SCHEDULED * * * * * null',
      'cron.tick:audit.prune SCHEDULED * * * * * null',
      'cron.tick:counters.recount SCHEDULED * * * * * null',
    ])
    // The first page was rendered, its second request served from the (stand-in) edge cache.
    expect(report?.steps.filter((s) => s.path === '/').map((s) => s.cache)).toEqual(['MISS', 'HIT'])
    // Nothing failed quietly: no request or job logged an error or a warning.
    expect(report?.logged).toEqual([])
    expect(report?.error).toBeUndefined()
    // The window is closed: what it replaced is back.
    expect(globalThis.Response).toBe(realResponse)
    expect(Object.getOwnPropertyDescriptors(console)).toEqual(consoleBefore)
  })

  it('covers every request class of the free suite', async () => {
    // Not warmed on their own: a page.hit is answered by the edge cache before any page code
    // runs, and media.serve streams an R2 object; neither compiles anything the other classes
    // do not warm already.
    const needNoWarmUp = new Set<EndpointClassId>(['page.hit', 'media.serve'])
    // A theme with a search page and a feed, as the suite's reference site has.
    const theme = {
      ...testTheme,
      routes: {
        ...testTheme.routes,
        search: { path: '/search', view: testTheme.routes.services?.view },
      },
      feed: { collection: 'projects' },
    } as Theme
    const report = await warmUpOf(createWorker({ ...input, theme }, opts))
    const warmed = new Set(report?.steps.map((s) => s.cls))
    const classes = [
      ...ENDPOINT_CLASSES.filter((c) => c.kind === 'request' && !needNoWarmUp.has(c.id)).map(
        (c) => c.id,
      ),
      ...JOBS.map((job) => `cron.tick:${job.name}`),
    ]
    expect(classes.filter((cls) => !warmed.has(cls as WarmUpStep['cls']))).toEqual([])
    // One page per kind plus one item page per other locale, and the crawl documents: at most 48
    // requests a pass.
    const pages = report?.steps.filter((s) => /^(page|crawl)\./.test(s.cls)) ?? []
    expect(pages.length).toBeLessThanOrEqual(48)
  })

  it('sends one page request per route kind in the default locale and one item page per other locale', async () => {
    // Two static routes, a search page and a feed: each kind once in English, the item page in
    // Vietnamese too (its locale fallback and alternates differ), then the crawl documents.
    const theme = {
      ...testTheme,
      routes: {
        ...testTheme.routes,
        search: { path: '/search', view: testTheme.routes.services?.view },
      },
      feed: { collection: 'projects' },
    } as Theme
    expect(config.locales).toMatchObject({ default: 'en', available: ['en', 'vi'] })
    const report = await warmUpOf(createWorker({ ...input, theme }, opts))
    expect(report?.error).toBeUndefined()
    const pages = report?.steps.filter((s) => /^(page|crawl)\./.test(s.cls))
    expect(pages?.map((s) => `${s.cls} ${s.method} ${s.path} ${s.status}`)).toEqual([
      'page.list GET /projects 200',
      'page.item GET /projects/warm-up-1 200',
      'page.static GET / 200',
      'page.search GET /search?q=example 200',
      'page.item GET /vi/du-an/warm-up-1 200',
      'page.notFound GET /warm-up-not-found 404',
      'page.hit GET / 200',
      'crawl.sitemap GET /robots.txt 200',
      'crawl.sitemap GET /sitemap.xml 200',
      'crawl.sitemap GET /sitemap-pages.xml 200',
      'crawl.sitemap GET /sitemap-projects-en-1.xml 200',
      'crawl.feed GET /feed.xml 200',
    ])
  })

  it('every warm-up step answers its success status', async () => {
    const created = new Set<string>([
      'media.ticket',
      'media.complete',
      'form.submit',
      'form.ticket',
    ])
    const noContent = new Set<string>(['auth.reauth'])
    // An upload's body is one byte longer than its ticket says: refused (400) after every
    // check, before the write, which streams through a FixedLengthStream, a runtime stream
    // that moves only on the event loop, and so never during startup.
    const oversized = new Set<string>(['media.put', 'form.put'])
    const site = { ...input, auxDatabase: true, performance: { warmUp: { passes: 2 } } }
    const report = await warmUpOf(createWorker(site, opts))
    expect(report?.error).toBeUndefined()
    expect(report?.logged).toEqual([])
    for (const step of report?.steps ?? []) {
      const expected = step.cls.startsWith('cron.tick:')
        ? null
        : step.cls === 'page.notFound'
          ? 404
          : created.has(step.cls)
            ? 201
            : noContent.has(step.cls)
              ? 204
              : oversized.has(step.cls)
                ? 400
                : 200
      // A scheduled event has no status: it ran its job without logging an error.
      expect(step, `${step.cls} ${step.method} ${step.path}`).toEqual({
        cls: step.cls,
        method: step.method,
        path: step.path,
        pass: step.pass,
        status: expected,
        ...(step.cache === undefined ? {} : { cache: step.cache }),
      })
    }
  })

  it('the warmed sitemap chunk lists its paths and the warmed item page renders a related entry', async () => {
    // A status says nothing of a body: the world answers SQL it does not match with no rows,
    // and a page or a sitemap of no rows still answers 200.
    warmCachePuts.length = 0
    const report = await warmUpOf(createWorker({ ...input }, opts))
    expect(report?.error).toBeUndefined()
    const bodyOf = async (path: string) => {
      const put = warmCachePuts.filter((p) => p.path === path).at(-1)
      expect(put, path).toBeDefined()
      return (put as { res: Response }).res.text()
    }
    expect(await bodyOf('/sitemap-projects-en-1.xml')).toContain(`<loc>${SITE}/projects/`)
    // The test theme shows the category of a project, a relation target the page reads as a
    // related view (`relatedViewsRead`).
    expect(await bodyOf('/projects/warm-up-1')).toMatch(/<p class="category">[^<]+<\/p>/)
  })

  it('the warmed feed, list, item pages and reindex do real work', async () => {
    // A status says nothing of a body, nor of the rows a step read: an entry marked noindex is
    // left out of the feed and has no hreflang links, and a SELECT the world does not match reads
    // no rows.
    const theme = { ...testTheme, feed: { collection: 'projects' } } as Theme
    const rows = vi.spyOn(WarmWorld.prototype, 'rows')
    warmCachePuts.length = 0
    const report = await warmUpOf(createWorker({ ...input, theme }, opts))
    expect(report?.error).toBeUndefined()
    const bodyOf = async (path: string) => {
      const put = warmCachePuts.filter((p) => p.path === path).at(-1)
      expect(put, path).toBeDefined()
      return (put as { res: Response }).res.text()
    }
    // The feed lists an entry; the item page of an indexable entry links its other language.
    expect(await bodyOf('/feed.xml')).toContain('<entry>')
    expect(await bodyOf('/projects/warm-up-1')).toContain('hreflang="vi"')
    expect(await bodyOf('/vi/du-an/warm-up-1')).toContain('hreflang="en"')
    // The list shows both entries, and so does the API's list.
    expect((await bodyOf('/projects')).match(/<li>/g)).toHaveLength(2)
    const api = JSON.parse(await bodyOf('/api/v1/collections/projects'))
    expect(api.items).toHaveLength(2)
    expect(api).toMatchObject({ hasNext: false, next: null })
    // The reindex reads the rows of the entries it indexes (named columns, by id).
    const reads = rows.mock.calls.flatMap(([sql], i) =>
      /^SELECT id, updated_at\b.* FROM c_projects WHERE id IN \(SELECT value FROM json_each\(\?\)\)$/.test(
        sql,
      )
        ? [((rows.mock.results[i]?.value ?? []) as unknown[]).length]
        : [],
    )
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every((n) => n > 0)).toBe(true)
  })

  it('the warmed list reads its entries when a summary holds several media values', async () => {
    // A summary list selects one media column per media value (`_media`, `_media1`, …).
    const collections = (testConfig.collections ?? []).map((c) =>
      c.name === 'projects'
        ? defineCollection('projects', { ...c, fields: { ...c.fields, gallery: images() } })
        : c,
    )
    warmCachePuts.length = 0
    const report = await warmUpOf(createWorker({ ...input, collections }, opts))
    expect(report?.error).toBeUndefined()
    const put = warmCachePuts.filter((p) => p.path === '/projects').at(-1)
    expect(put).toBeDefined()
    expect((await (put as { res: Response }).res.text()).match(/<li>/g)).toHaveLength(2)
  })

  it('the warmed search reads its entries', async () => {
    // With and without a fallback language, whose search has a read of its own.
    for (const fallback of ['hide', 'default'] as const) {
      const collections = (testConfig.collections ?? []).map((c) =>
        c.name === 'projects' ? defineCollection('projects', { ...c, fallback }) : c,
      )
      const theme = extendTheme(testTheme, {
        routes: {
          search: {
            path: '/search',
            view: ({ data }) =>
              `found ${(data.results as EntryView[]).map((e) => e.fields.title).join(', ')};`,
          },
        },
      })
      warmCachePuts.length = 0
      const rows = vi.spyOn(WarmWorld.prototype, 'rows')
      const report = await warmUpOf(createWorker({ ...input, collections, theme }, opts))
      expect(report?.error).toBeUndefined()
      const found = rows.mock.calls.flatMap(([sql], i) =>
        / FROM found /.test(sql) ? [((rows.mock.results[i]?.value ?? []) as unknown[]).length] : [],
      )
      rows.mockRestore()
      expect(found.length, fallback).toBeGreaterThan(0)
      expect(
        found.every((n) => n > 0),
        fallback,
      ).toBe(true)
      // The page shows them: rows without their sort key would be read, then dropped.
      const page = await warmCachePuts.find((p) => p.path === '/search')?.res.text()
      expect(page, fallback).toContain('found Example 1, Example 2;')
    }
  })

  it('the warm-up sends no fetch outside its stubs and writes nothing to real bindings', async () => {
    const bindings = { DB: env.DB, DB_AUX: env.DB_AUX as D1Database }
    const buckets = { MEDIA: env.MEDIA as R2Bucket, FORM_FILES: env.FORM_FILES as R2Bucket }
    const spies = [
      ...Object.entries(bindings).flatMap(([name, db]) =>
        (['prepare', 'batch', 'exec'] as const).map((m) =>
          vi.spyOn(db, m).mockName(`${name}.${m}`),
        ),
      ),
      ...Object.entries(buckets).flatMap(([name, bucket]) =>
        (['head', 'get', 'put', 'delete', 'list'] as const).map((m) =>
          vi.spyOn(bucket, m).mockName(`${name}.${m}`),
        ),
      ),
      vi.spyOn(globalThis, 'fetch').mockName('fetch'),
    ]
    for (const auxDatabase of [false, true]) {
      const report = await warmUpOf(createWorker({ ...input, auxDatabase }, opts))
      expect(report?.steps.filter((s) => s.cls === 'admin.publish').length).toBeGreaterThan(0)
      expect(report?.error).toBeUndefined()
    }
    expect(spies.filter((s) => s.mock.calls.length > 0).map((s) => s.getMockName())).toEqual([])
    // The spies do count calls to the real bindings.
    env.DB.prepare('SELECT 1')
    await buckets.MEDIA.head('nothing')
    expect(spies.filter((s) => s.mock.calls.length > 0).map((s) => s.getMockName())).toEqual([
      'DB.prepare',
      'MEDIA.head',
    ])
  })

  it("sends the publish's purge and the purge flush's to the Cloudflare API's stand-in", async () => {
    warmFetchBodies.length = 0
    const report = await warmUpOf(createWorker({ ...input }, opts))
    expect(report?.error).toBeUndefined()
    const sent = warmFetchBodies.map((body) => (JSON.parse(body) as { tags: string[] }).tags)
    // The publish purges the entry's own tags; the flush sends the queue the stand-in holds,
    // the whole-site tag.
    const all = allCacheTag(config)
    expect(sent.filter((tags) => !tags.includes(all)).length).toBeGreaterThanOrEqual(1)
    expect(sent.filter((tags) => tags.includes(all)).length).toBeGreaterThanOrEqual(1)
  })

  it('runs no plugin code: no hook, no plugin route', async () => {
    for (const platform of ['free', 'paid'] as const) {
      const calls: string[] = []
      const hook = (name: string) => async () => {
        calls.push(name)
      }
      const spy = definePlugin({
        name: 'spy',
        hooks: {
          'entry.beforeSave': hook('entry.beforeSave'),
          'entry.afterSave': hook('entry.afterSave'),
          'entry.afterPublish': hook('entry.afterPublish'),
          'site.pathsChanged': hook('site.pathsChanged'),
          'media.uploaded': hook('media.uploaded'),
        },
        routes: () => {
          calls.push('routes')
        },
      })
      const worker = createWorker({ ...input, platform, plugins: [spy] }, opts)
      // The real app mounted the plugin's routes; the warm-up's app ran nothing of the plugin.
      expect(calls).toEqual(['routes'])
      const report = await warmUpOf(worker)
      const publish = report?.steps.find((s) => s.path.endsWith('/publish'))
      expect(publish?.status, platform).toBe(200)
      expect(calls, platform).toEqual(['routes'])
    }
  })

  it("runs no plugin code in its scheduled ticks, even a hook of the queued event's type", async () => {
    const calls: string[] = []
    // A hook for the warm-up's made-up event type, and a catch-all that has one for any type.
    const named = definePlugin({
      name: 'named',
      hooks: {
        'warm-up': async () => {
          calls.push('named warm-up')
        },
      } as never,
    })
    const catchAll = definePlugin({
      name: 'catch-all',
      hooks: new Proxy(
        {},
        {
          get: (_, type) => async (_event: unknown, ctx: { fetch: typeof fetch }) => {
            calls.push(`catch-all ${String(type)}`)
            await ctx.fetch('https://hooks.example.test/')
          },
        },
      ),
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'))
    for (const platform of ['free', 'paid'] as const) {
      const worker = createWorker({ ...input, platform, plugins: [named, catchAll] }, opts)
      const report = await warmUpOf(worker)
      const deliveries = report?.steps.find((s) => s.cls === 'cron.tick:deliveries')
      expect(deliveries, platform).toBeDefined()
      expect(deliveries?.error, platform).toBeUndefined()
      expect(report?.error, platform).toBeUndefined()
    }
    expect(fetchSpy).toHaveBeenCalledTimes(0)
    expect(calls).toEqual([])
  })

  it('warms the upload of the next form when the first one has no file it can send', async () => {
    // Two bytes cannot hold a WebP header: the warm-up has no file for this form.
    const tiny = defineForm('tiny', {
      turnstile: true,
      fields: { scan: attachments({ maxBytes: 2, accept: ['image/webp'] }) },
      statuses: { new: 'New' },
    })
    const report = await warmUpOf(createWorker({ ...input, forms: [tiny, contactForm] }, opts))
    expect(report?.error).toBeUndefined()
    expect(
      report?.steps.filter((s) => s.cls === 'form.put').map((s) => `${s.path} ${s.status}`),
    ).toEqual(['/forms/contact/uploads/warmupform01/1 400'])
  })

  it('does nothing with performance.warmUp false', async () => {
    const worker = createWorker({ ...input, performance: { warmUp: false } }, opts)
    expect(warmUpOf(worker)).toBeNull()
    expect(() => resolveConfig({ ...input, performance: { warmUp: 'no' as never } })).toThrow(
      ConfigError,
    )
  })

  it('puts back what it replaced when the window cannot open', async () => {
    const realResponse = globalThis.Response
    const consoleBefore = Object.getOwnPropertyDescriptors(console)
    const define = Object.defineProperty
    const spy = vi.spyOn(Object, 'defineProperty').mockImplementation((target, key, desc) => {
      if (target === globalThis && key === 'Response' && desc.value !== realResponse) {
        throw new TypeError('Response is locked')
      }
      return define(target, key, desc)
    })
    const report = await warmUpOf(createWorker({ ...input }, opts))
    spy.mockRestore()
    expect(report?.error).toBe('Response is locked')
    expect(report?.steps).toEqual([])
    // The console methods it had already replaced are back.
    expect(globalThis.Response).toBe(realResponse)
    expect(Object.getOwnPropertyDescriptors(console)).toEqual(consoleBefore)
  })

  it('closing the window puts back everything it can past a restore that fails', async () => {
    const realResponse = globalThis.Response
    const before = Object.getOwnPropertyDescriptor(globalThis, 'Response')
    const consoleBefore = Object.getOwnPropertyDescriptors(console)
    // The window replaced an inherited Response with an own one: putting it back deletes that.
    expect(before).toBeUndefined()
    const remove = Reflect.deleteProperty
    const spy = vi.spyOn(Reflect, 'deleteProperty').mockImplementation((target, key) => {
      if (target === globalThis && key === 'Response') throw new TypeError('Response is locked')
      return remove(target, key)
    })
    const report = await warmUpOf(createWorker({ ...input }, opts))
    spy.mockRestore()
    const left = globalThis.Response
    remove(globalThis, 'Response')
    expect(left).not.toBe(realResponse)
    expect(report?.steps.length).toBeGreaterThan(0)
    expect(report?.error).toBe('closing the window: Response is locked')
    // The console, put back after the failing restore, is back.
    expect(globalThis.Response).toBe(realResponse)
    expect(Object.getOwnPropertyDescriptors(console)).toEqual(consoleBefore)
  })

  it('closing the window reports every restore that fails', async () => {
    const realResponse = globalThis.Response
    const consoleBefore = Object.getOwnPropertyDescriptors(console)
    // Neither is an own property: putting each back deletes the window's own one.
    expect([consoleBefore.debug, Object.getOwnPropertyDescriptor(globalThis, 'Response')]).toEqual([
      undefined,
      undefined,
    ])
    const remove = Reflect.deleteProperty
    const locked = new Map<object, string>([
      [globalThis, 'Response'],
      [console, 'debug'],
    ])
    const spy = vi.spyOn(Reflect, 'deleteProperty').mockImplementation((target, key) => {
      if (locked.get(target) === key) throw new TypeError(`${String(key)} is locked`)
      return remove(target, key)
    })
    const report = await warmUpOf(createWorker({ ...input }, opts))
    spy.mockRestore()
    remove(globalThis, 'Response')
    remove(console, 'debug')
    // Undone in the reverse order of the overrides: the Response, then the console.
    expect(report?.error).toBe('closing the window: Response is locked; debug is locked')
    // Every other restore ran, the bench marker's included.
    expect(globalThis.Response).toBe(realResponse)
    expect(Object.getOwnPropertyDescriptors(console)).toEqual(consoleBefore)
    expect(benchMarker('request', 'warm-up-test').isolate).not.toBe('warm-up')
  })

  it('ends when the Worker is invoked before it started', async () => {
    const worker = createWorker({ ...input }, opts)
    const res = await call(worker, '/projects/oak-kitchen')
    expect(res.status).toBe(200)
    expect((await warmUpOf(worker))?.steps).toEqual([])
  })

  it('runs every step once per pass', async () => {
    const one = await warmUpOf(
      createWorker({ ...input, performance: { warmUp: { passes: 1 } } }, opts),
    )
    const three = await warmUpOf(
      createWorker({ ...input, performance: { warmUp: { passes: 3 } } }, opts),
    )
    const perPass = one?.steps.length ?? 0
    expect(perPass).toBeGreaterThan(0)
    expect([one?.passes, three?.passes]).toEqual([1, 3])
    expect(three?.steps.length).toBe(3 * perPass)
    expect(three?.steps.map((s) => s.pass)).toEqual(
      [1, 2, 3].flatMap((pass) => Array(perPass).fill(pass)),
    )
    // Each pass is the first one again: the same requests, answers and edge cache states.
    const withoutPass = (steps: WarmUpStep[] = []) => steps.map(({ pass: _, ...step }) => step)
    for (const pass of [1, 2, 3]) {
      const steps = three?.steps.filter((s) => s.pass === pass)
      expect(withoutPass(steps), `pass ${pass}`).toEqual(withoutPass(one?.steps))
    }
    expect(three?.error).toBeUndefined()
  })

  it('the bench marker is untouched by the warm-up', async () => {
    const site = await freshSite()
    const { BENCH_HEADER, logBenchRequest } = site.contract
    // The home page logs a marker the first time it loads: during the warm-up.
    let loads = 0
    const theme = {
      ...site.input.theme,
      routes: {
        ...site.input.theme?.routes,
        home: {
          ...site.input.theme?.routes.home,
          load: async () => {
            if (loads++ === 0) logBenchRequest('page.static')
            return { featured: [] }
          },
        },
      },
    } as Theme
    const random = vi.spyOn(crypto, 'getRandomValues')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const markers = () =>
      log.mock.calls.map((c) => String(c[0])).filter((line) => line.startsWith('nilpress-bench '))
    const worker = site.core.createWorker({ ...site.input, theme }, site.opts)
    await site.core.warmUpOf(worker)
    expect(loads).toBeGreaterThan(0)
    // Its line, and those of the warm-up's own marked requests, never reached the console, and
    // it asked for no random isolate id at startup.
    expect(markers()).toEqual([])
    expect(random).not.toHaveBeenCalled()
    const res = await call(worker, '/projects', { headers: { [BENCH_HEADER]: 'page.list' } })
    expect(res.status).toBe(200)
    const [marker] = markers()
    expect(JSON.parse(marker?.slice('nilpress-bench '.length) ?? '{}')).toEqual({
      class: 'page.list',
      isolate: expect.stringMatching(/^[0-9a-f]{8}$/),
      n: 1,
      classN: 1,
      version: site.core.VERSION,
    })
  })

  it('the window closes even if a step never settles', async () => {
    const site = await freshSite()
    const realResponse = globalThis.Response
    const normal = await site.core.warmUpOf(site.core.createWorker(site.input, site.opts))
    // The item page never finishes loading the first time.
    let loads = 0
    const item = site.input.theme?.routes['projects:item']
    const theme = {
      ...site.input.theme,
      routes: {
        ...site.input.theme?.routes,
        'projects:item': {
          ...item,
          load: (q, ctx) =>
            loads++ === 0 ? new Promise<never>(() => {}) : Promise.resolve(item?.load?.(q, ctx)),
        },
      },
    } as Theme
    const report = await site.core.warmUpOf(
      site.core.createWorker({ ...site.input, theme }, site.opts),
    )
    expect(WARM_UP_STEP_TURNS).toBe(1_000)
    // The first load (in English, as the page discovers its reads) never settles; in each
    // other locale the page loads three times: to discover its reads, then the relation
    // targets it reads, then to render.
    expect(loads).toBe(1 + 3 * (config.locales.available.length - 1))
    expect(report?.error).toBeUndefined()
    // That step was abandoned and marked; every other one ran as usual.
    expect(report?.steps).toEqual(
      normal?.steps.map((step) =>
        step.path === '/projects/warm-up-1'
          ? {
              cls: 'page.item',
              method: 'GET',
              path: '/projects/warm-up-1',
              pass: 1,
              status: null,
              timedOut: true,
            }
          : step,
      ),
    )
    expect(globalThis.Response).toBe(realResponse)
  })
})

describe('warnings that log once per isolate still log on real data after the warm-up', () => {
  it('the Turnstile keys of a form', async () => {
    const withForm = defineConfig({
      ...input,
      forms: [
        defineForm('contact', {
          turnstile: true,
          fields: { name: text({ required: true }) },
          statuses: { new: 'New' },
        }),
      ],
    })
    const worker = createWorker(withForm, opts)
    await warmUpOf(worker)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const oneKey = { ...env, TURNSTILE_SECRET_KEY: 'secret' }
    expect((await call(worker, '/', {}, oneKey)).status).toBe(200)
    expect((await call(worker, '/', {}, oneKey)).status).toBe(200)
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining('TURNSTILE_SECRET_KEY is set but TURNSTILE_SITE_KEY is not'),
    ])
  })

  it('a page with more related entries than limits.relationsPerPage', async () => {
    const worker = createWorker({ ...input, limits: { relationsPerPage: 1 } }, opts)
    await warmUpOf(worker)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await call(worker, '/projects/oak-kitchen')).status).toBe(200)
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining('a page has more than 1 related entries'),
    ])
  })

  it('a peppered password without the pepper', async () => {
    resetPepperWarning()
    await warmUpOf(createWorker({ ...input }, opts))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const key = await testKey('correct horse battery', TEST_SALT)
    const peppered = await makeVerifier(key, TEST_SALT, 'pepper')
    expect(await checkVerifier(key, peppered)).toBe('pepper_missing')
    expect(error).toHaveBeenCalledTimes(1)
  })
})
