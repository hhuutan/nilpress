import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import { createApp, type NilpressEnv } from '../src/app'
import { cleanupExpired } from '../src/auth/bootstrap'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE } from '../src/auth/sessions'
import { TokenStore } from '../src/auth/tokens'
import { UserStore } from '../src/auth/users'
import { counterTablesOf, rebuildCountersSql } from '../src/content/counters'
import { defineCollection, defineConfig, type NilpressConfigInput } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { type ResolvedCollection, resolveConfig } from '../src/content/resolve'
import { richText, slug, text } from '../src/fields/builders'
import { createWorker } from '../src/index'
import { PathIndex } from '../src/site/paths'
import { type PurgeClient, type PurgeResult, PurgeService } from '../src/site/purge'
import { buildRouteTable } from '../src/site/router'
import { defineTheme, type ThemeRoute } from '../src/site/theme'
import { ENDPOINT_CLASSES, type EndpointClass } from '../src/system/contract'
import { type JobName, pickJob, RECOUNT_BATCH, type TickState } from '../src/system/jobs'
import { createScheduledHandler } from '../src/system/scheduled'
import { countDb } from './helpers/count-db'
import { countedEnv } from './helpers/count-env'
import { testCredential } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const SITE = 'https://example.test'
const TICK = ENDPOINT_CLASSES.find((c) => c.id === 'cron.tick') as EndpointClass
const PASSWORD = 'correct-horse-battery'
/** Users here have `PASSWORD`, stored with `TEST_SALT`; `KEY` is what a client derives. */
const CREDENTIAL = await testCredential(PASSWORD)
const KEY = CREDENTIAL.key
const ALL = 'example.test:all'
const FREE_CALLS = 20
const PAID_CALLS = 200

/** The fixture plus `notes` (searchable, routed, no drafts), with the test theme. */
const theme = defineTheme({
  ...testTheme,
  routes: { ...testTheme.routes, 'notes:item': testTheme.routes['projects:item'] as ThemeRoute },
})
const input = defineConfig({
  ...testConfig,
  theme,
  collections: [
    ...(testConfig.collections ?? []),
    defineCollection('notes', {
      access: { read: 'public' },
      routes: { item: { en: '/notes/:slug', vi: '/ghi-chu/:slug' } },
      fields: {
        title: text({ required: true, localized: true, searchable: true }),
        slug: slug({ localized: true, from: 'title' }),
        body: richText({ localized: true, searchable: true }),
      },
    }),
  ],
})
const config = resolveConfig(input)

/** The same site with the English item route of `projects` moved to `/work/:slug`. */
const movedInput = defineConfig({
  ...input,
  collections: (input.collections ?? []).map((c) =>
    c.name === 'projects'
      ? { ...c, routes: { list: '/projects', item: { en: '/work/:slug', vi: '/du-an/:slug' } } }
      : c,
  ),
})
const movedConfig = resolveConfig(movedInput)

const db = env.DB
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

const doc = (s: string) => ({
  doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] },
})

/**
 * `n` projects in English and Vietnamese: every third stays a draft, the others are published,
 * and every third of those has a draft over its live version.
 */
async function makeProjects(n: number, prefix = 'p'): Promise<string[]> {
  const ids: string[] = []
  for (let i = 0; i < n; i++) {
    const created = await repo.create(
      'projects',
      {
        locales: {
          en: { title: `Gamma ${prefix} ${i}`, body: doc(`Body ${i} lorem`) },
          vi: { title: `Gamma vi ${prefix} ${i}`, body: doc(`Noi dung ${i}`) },
        },
      },
      null,
    )
    ids.push(created.id)
    if (i % 3 === 0) continue
    const published = await repo.publish('projects', created.id, 'all', null)
    if (i % 3 === 1) {
      await repo.update(
        'projects',
        created.id,
        {
          locales: { en: { title: `Gamma changed ${prefix} ${i}` } },
          expectedUpdatedAt: published.updatedAt,
        },
        null,
      )
    }
  }
  return ids
}

type Row = Record<string, unknown>

async function rowsOf(sql: string): Promise<Row[]> {
  return (await db.prepare(sql).all<Row>()).results
}

const ftsRows = () =>
  rowsOf('SELECT entry_id, locale, v, title, body FROM c_projects_fts ORDER BY entry_id, v, locale')

beforeEach(async () => {
  await resetContent(db, config)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ContentRepo.reindexBatch', () => {
  /** Not a multiple of the batch: the last batch is short, and ends the walk. */
  const TOTAL = 12 * config.limits.maintenanceBatch + Math.ceil(config.limits.maintenanceBatch / 2)

  it('reindexes in batches', async () => {
    await makeProjects(TOTAL)
    const saved = await ftsRows()
    expect(saved.length).toBeGreaterThan(2 * TOTAL)
    await db.exec('DELETE FROM c_projects_fts')

    const results: { processed: number; cursor: string | null }[] = []
    let cursor: string | null = null
    do {
      const r = await repo.reindexBatch('projects', cursor)
      results.push(r)
      cursor = r.cursor
    } while (cursor !== null)
    const batch = config.limits.maintenanceBatch
    const sizes = Array.from({ length: Math.ceil(TOTAL / batch) }, (_, i) =>
      Math.min(batch, TOTAL - i * batch),
    )
    expect(results.map((r) => r.processed)).toEqual(sizes)
    expect(results.map((r) => r.cursor === null)).toEqual(
      sizes.map((_, i) => i === sizes.length - 1),
    )

    expect(await ftsRows()).toEqual(saved)
    const found = await repo.list('projects', {
      locale: 'en',
      version: 'draft',
      q: 'gamma',
      limit: 100,
    })
    expect(found.total).toBe(TOTAL)
  })

  it('reindex batch stays within 20 D1 calls', async () => {
    await makeProjects(config.limits.maintenanceBatch)
    const counted = countDb(db)
    const r = await new ContentRepo(counted.db, config, { now }).reindexBatch('projects', null)
    expect(r.processed).toBe(config.limits.maintenanceBatch)
    expect(counted.calls()).toBeLessThanOrEqual(FREE_CALLS)
  })

  it('a paid platform reindexes 500 of 600 entries in one call within 200 D1 calls', async () => {
    const paid = resolveConfig({ ...input, platform: 'paid' })
    await makeProjects(600)
    const counted = countDb(db)
    const r = await new ContentRepo(counted.db, paid, { now }).reindexBatch('projects', null)
    expect(r.processed).toBe(500)
    expect(r.cursor).not.toBeNull()
    expect(counted.calls()).toBeLessThanOrEqual(PAID_CALLS)
  }, 120_000)

  it('reindex batch is bounded by bytes', async () => {
    // Bodies of 60 KB: past what a free site stores in one language, so on a paid platform.
    const paid = resolveConfig({
      ...input,
      platform: 'paid',
      limits: { maintenanceBytes: 200_000 },
    })
    const paidRepo = new ContentRepo(db, paid, { now })
    const big = 'word '.repeat(12_000)
    for (let i = 0; i < 10; i++) {
      await paidRepo.create(
        'projects',
        { locales: { en: { title: `Big ${i}`, body: doc(big) } } },
        null,
      )
    }
    const r = await paidRepo.reindexBatch('projects', null)
    expect(r.processed).toBe(4)
    expect(r.cursor).not.toBeNull()
  })

  it('reads only what its index rows are made of: no rendered HTML, no other field', async () => {
    await makeProjects(config.limits.maintenanceBatch)
    const batch = vi.spyOn(db, 'batch')
    await repo.reindexBatch('projects', null)
    // The first batch is the read of the entries' rows, the second the write.
    const reads = (await batch.mock.results[0]?.value) as D1Result<Row>[]
    const rows = reads.flatMap((r) => r.results)
    expect(rows.length).toBeGreaterThan(config.limits.maintenanceBatch)
    const columns = new Set(rows.flatMap((r) => Object.keys(r)))
    expect([...columns].sort()).toEqual(
      [
        'body',
        'body__html',
        'created_at',
        'entry_id',
        'id',
        'locale',
        'title',
        'updated_at',
      ].sort(),
    )
    // A rich text field's HTML is not read: only whether it has any, which decides how its
    // document is decoded.
    expect(new Set(rows.map((r) => r.body__html).filter((h) => h !== undefined))).toEqual(
      new Set(['']),
    )
  })

  it('reindexes shared and localized searchable fields, drafts over live, as saves wrote them', async () => {
    const shared = resolveConfig(
      defineConfig({
        ...input,
        collections: [
          defineCollection('pages', {
            drafts: true,
            fields: {
              code: text({ searchable: true }),
              title: text({ required: true, localized: true, searchable: true }),
              body: richText({ localized: true, searchable: true }),
              note: text(),
            },
          }),
        ],
      }),
    )
    await resetContent(db, shared)
    const pages = new ContentRepo(db, shared, { now })
    const saved = (i: number, s: string) => ({
      data: { code: `Code ${s} ${i}`, note: `Note ${i}` },
      locales: {
        en: { title: `Title ${s} ${i}`, body: doc(`Body ${s} ${i}`) },
        vi: { title: `Tiêu đề ${s} ${i}`, body: doc(`Nội dung ${s} ${i}`) },
      },
    })
    for (let i = 0; i < 2 * shared.limits.maintenanceBatch + 1; i++) {
      const created = await pages.create('pages', saved(i, 'first'), null)
      if (i % 3 === 0) continue
      const published = await pages.publish('pages', created.id, 'all', null)
      if (i % 3 === 1) {
        await pages.update(
          'pages',
          created.id,
          {
            data: { code: `Code changed ${i}` },
            locales: { en: { body: doc(`Body changed ${i}`) } },
            expectedUpdatedAt: published.updatedAt,
          },
          null,
        )
      }
    }
    const index = () =>
      rowsOf('SELECT entry_id, locale, v, code, title, body FROM c_pages_fts ORDER BY rowid')
    const before = await index()
    expect(before.some((r) => r.v === 'draft' && String(r.code).includes('changed'))).toBe(true)
    await db.exec('DELETE FROM c_pages_fts')
    let cursor: string | null = null
    do cursor = (await pages.reindexBatch('pages', cursor)).cursor
    while (cursor !== null)
    expect(await index()).toEqual(before)
  })

  it('refuses a collection without searchable fields', async () => {
    await expect(repo.reindexBatch('categories', null)).rejects.toMatchObject({
      code: 'bad_request',
    })
  })
})

const snapshotPaths = async () => ({
  paths: await rowsOf(
    'SELECT collection, entry_id, locale, path, noindex, updated_at FROM np_entry_paths ' +
      'ORDER BY collection, entry_id, locale',
  ),
  redirects: await rowsOf(
    'SELECT from_path, to_path, code, created_at, source FROM np_redirects ORDER BY from_path',
  ),
})

async function restorePaths(s: Awaited<ReturnType<typeof snapshotPaths>>): Promise<void> {
  const stmts = [db.prepare('DELETE FROM np_entry_paths'), db.prepare('DELETE FROM np_redirects')]
  for (const r of s.paths) {
    stmts.push(
      db
        .prepare(
          'INSERT INTO np_entry_paths (collection, entry_id, locale, path, noindex, updated_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(r.collection, r.entry_id, r.locale, r.path, r.noindex, r.updated_at),
    )
  }
  for (const r of s.redirects) {
    stmts.push(
      db
        .prepare(
          'INSERT INTO np_redirects (from_path, to_path, code, created_at, source) ' +
            'VALUES (?, ?, ?, ?, ?)',
        )
        .bind(r.from_path, r.to_path, r.code, r.created_at, r.source),
    )
  }
  await db.batch(stmts)
}

describe('PathIndex.reconcileBatch', () => {
  it('reconcile matches sync', async () => {
    // 53 of them are live: the first batch is full.
    const ids = await makeProjects(80)
    const before = new PathIndex(db, config, buildRouteTable(config, []), now)
    for (const id of ids) await before.sync('projects', id)

    // Changes the index has not seen: two published entries swap their Vietnamese slugs (so
    // each takes the other's indexed path), and a third takes its Vietnamese version offline.
    const published = ids.filter((_, i) => i % 3 === 2)
    const [a, b, c] = published as [string, string, string]
    const setSlug = async (id: string, s: string) => {
      const cur = (await repo.getDocument('projects', id)) ?? { updatedAt: '' }
      await repo.update(
        'projects',
        id,
        { locales: { vi: { slug: s } }, expectedUpdatedAt: cur.updatedAt },
        null,
      )
      await repo.publish('projects', id, ['vi'], null)
    }
    const slugA = (await repo.getView('projects', { id: a }, 'vi', 'live'))?.fields.slug as string
    const slugB = (await repo.getView('projects', { id: b }, 'vi', 'live'))?.fields.slug as string
    await setSlug(a, 'swap-tmp')
    await setSlug(b, slugA)
    await setSlug(a, slugB)
    await repo.unpublish('projects', c, ['vi'], null)

    const initial = await snapshotPaths()
    const fixed = () => '2026-11-28T12:00:00.000Z'
    const routes = buildRouteTable(movedConfig, [])

    const counted = countDb(db)
    const index = new PathIndex(counted.db, movedConfig, routes, fixed)
    const first = await index.reconcileBatch('projects', null)
    expect(first.processed).toBe(config.limits.maintenanceBatch)
    expect(counted.calls()).toBeLessThanOrEqual(FREE_CALLS)
    let cursor = first.cursor
    while (cursor !== null) cursor = (await index.reconcileBatch('projects', cursor)).cursor
    const reconciled = await snapshotPaths()

    await restorePaths(initial)
    const one = new PathIndex(db, movedConfig, routes, fixed)
    const live = await rowsOf('SELECT id FROM c_projects ORDER BY id')
    for (const row of live) await one.sync('projects', String(row.id))
    expect(reconciled).toEqual(await snapshotPaths())

    const moved = await repo.getView('projects', { id: ids[1] as string }, 'en', 'live')
    const s = moved?.fields.slug as string
    expect(reconciled.redirects).toContainEqual(
      expect.objectContaining({ from_path: `/projects/${s}`, to_path: `/work/${s}`, code: 301 }),
    )
    const app = createApp(movedInput, { now, cache: await caches.open('system-reconcile') })
    const ctx = createExecutionContext()
    const res = await app.request(`${SITE}/projects/${s}`, {}, env, ctx)
    await waitOnExecutionContext(ctx)
    expect(res.status).toBe(301)
    expect(res.headers.get('location')).toBe(`/work/${s}`)
  })
})

let cacheCount = 0

async function appWith(purgeClient?: PurgeClient | null, appInput: NilpressConfigInput = input) {
  cacheCount += 1
  return createApp(appInput, {
    now,
    cache: await caches.open(`system-test-${cacheCount}`),
    ...(purgeClient === undefined ? {} : { purgeClient }),
  })
}

type App = Awaited<ReturnType<typeof appWith>>
// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any }

async function post(
  app: App,
  path: string,
  opts: { body?: unknown; token?: string; cookie?: string } = {},
): Promise<Res> {
  const headers: Record<string, string> = { origin: SITE, 'content-type': 'application/json' }
  if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`
  if (opts.cookie !== undefined) headers.cookie = `${SESSION_COOKIE}=${opts.cookie}`
  const ctx = createExecutionContext()
  const res = await app.request(
    `${SITE}${path}`,
    { method: 'POST', headers, body: JSON.stringify(opts.body ?? {}) },
    env,
    ctx,
  )
  const textBody = await res.text()
  await waitOnExecutionContext(ctx)
  return { status: res.status, body: textBody === '' ? null : JSON.parse(textBody) }
}

describe('system routes', () => {
  let ownerToken: string
  let editorCookie: string

  beforeEach(async () => {
    await new RoleStore(db, now).seedBuiltins()
    const users = new UserStore(db, config.auth, now)
    const owner = await users.create({
      email: 'owner@example.test',
      credential: CREDENTIAL,
      roles: ['owner'],
    })
    await users.create({ email: 'editor@example.test', credential: CREDENTIAL, roles: ['editor'] })
    ownerToken = (
      await new TokenStore(db, now).create(owner.id, { name: 'CLI', permissions: ['*'] })
    ).token
    const app = await appWith(null)
    const ctx = createExecutionContext()
    const login = await app.request(
      `${SITE}/api/v1/auth/login`,
      {
        method: 'POST',
        headers: { origin: SITE, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'editor@example.test', key: KEY }),
      },
      env,
      ctx,
    )
    await waitOnExecutionContext(ctx)
    editorCookie =
      new RegExp(`^${SESSION_COOKIE}=([^;]+);`).exec(login.headers.get('set-cookie') ?? '')?.[1] ??
      ''
    expect(editorCookie).not.toBe('')
  })

  it('system routes need settings.manage', async () => {
    const app = await appWith(new FakeClient())
    for (const path of [
      '/api/v1/system/reindex',
      '/api/v1/system/paths/reconcile',
      '/api/v1/system/counters/recount',
      '/api/v1/system/cache/purge',
    ]) {
      const anonymous = await post(app, path)
      expect(anonymous.status).toBe(401)
      expect(anonymous.body.error.code).toBe('unauthorized')
      const editor = await post(app, path, { cookie: editorCookie })
      expect(editor.status).toBe(403)
      expect(editor.body.error.code).toBe('forbidden')
      expect((await post(app, path, { token: ownerToken })).status).toBe(200)
    }
  })

  it('the maintenance routes batch by config.limits', async () => {
    const app = await appWith(null, { ...input, limits: { maintenanceBatch: 2 } })
    await makeProjects(5)
    const reindex = await post(app, '/api/v1/system/reindex', {
      token: ownerToken,
      body: { collection: 'projects' },
    })
    expect(reindex.body.processed).toBe(2)
    expect(reindex.body.cursor).not.toBeNull()
    const reconcile = await post(app, '/api/v1/system/paths/reconcile', {
      token: ownerToken,
      body: { collection: 'projects' },
    })
    expect(reconcile.body.processed).toBe(2)
  })

  it('walks every eligible collection in name order', async () => {
    const app = await appWith(null)
    await repo.create('notes', { locales: { en: { title: 'Gamma note' } } }, null)
    await makeProjects(2)
    await db.exec('DELETE FROM c_projects_fts')
    await db.exec('DELETE FROM c_notes_fts')

    const reindex = (body: unknown) =>
      post(app, '/api/v1/system/reindex', { token: ownerToken, body })
    const first = await reindex({})
    expect(first.body).toEqual({ processed: 1, cursor: 'projects:' })
    const second = await reindex({ cursor: first.body.cursor })
    expect(second.body).toEqual({ processed: 2, cursor: null })
    expect((await rowsOf('SELECT entry_id FROM c_projects_fts')).length).toBeGreaterThan(0)
    expect((await rowsOf('SELECT entry_id FROM c_notes_fts')).length).toBe(1)

    const one = await reindex({ collection: 'notes' })
    expect(one.body).toEqual({ processed: 1, cursor: null })

    const reconcile = await post(app, '/api/v1/system/paths/reconcile', {
      token: ownerToken,
      body: {},
    })
    expect(reconcile.body).toEqual({ processed: 1, cursor: 'projects:' })
  })

  it('recounts the counters of every collection, but no singleton', async () => {
    const app = await appWith(null, { ...input, limits: { maintenanceBatch: 3 } })
    await repo.create('notes', { locales: { en: { title: 'A note' } } }, null)
    const ids = (await makeProjects(4)).sort()
    const read = () => rowsOf('SELECT * FROM np_counters WHERE n <> 0 ORDER BY collection, key')
    const exact = await read()
    await db.exec('UPDATE np_counters SET n = n + 5')
    const recount = async (body: unknown) =>
      (await post(app, '/api/v1/system/counters/recount', { token: ownerToken, body })).body
    expect(await recount({})).toEqual({ processed: 0, cursor: 'notes:' })
    expect(await recount({ cursor: 'notes:' })).toEqual({ processed: 1, cursor: 'projects:' })
    const cursor = `projects:${ids[2]}`
    expect(await recount({ cursor: 'projects:' })).toEqual({ processed: 3, cursor })
    expect(await recount({ cursor })).toEqual({ processed: 1, cursor: null })
    expect(await read()).toEqual(exact)
    expect(await recount({ collection: 'notes' })).toEqual({ processed: 1, cursor: null })
  })

  it('refuses an unknown or ineligible collection and a malformed cursor', async () => {
    const app = await appWith(null)
    const bad = async (path: string, body: unknown) => {
      const res = await post(app, path, { token: ownerToken, body })
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('bad_request')
    }
    await bad('/api/v1/system/reindex', { collection: 'nope' })
    await bad('/api/v1/system/reindex', { collection: 'categories' })
    await bad('/api/v1/system/paths/reconcile', { collection: 'contact-info' })
    await bad('/api/v1/system/counters/recount', { collection: 'contact-info' })
    await bad('/api/v1/system/reindex', { cursor: 'no-colon' })
    await bad('/api/v1/system/reindex', { cursor: 'categories:abc' })
    await bad('/api/v1/system/reindex', { collection: 'notes', cursor: 'projects:abc' })
    await bad('/api/v1/system/reindex', { cursor: 42 })
    await bad('/api/v1/system/reindex', { collection: 7 })
  })

  it('purge-all', async () => {
    const fake = new FakeClient()
    const withClient = await post(await appWith(fake), '/api/v1/system/cache/purge', {
      token: ownerToken,
    })
    expect(fake.calls).toEqual([[ALL]])
    expect(withClient.body).toEqual({ mode: 'purge', purged: true, queued: 0 })

    const short = await post(await appWith(null), '/api/v1/system/cache/purge', {
      token: ownerToken,
    })
    expect(short.body).toEqual({ mode: 'short-ttl', purged: false, queued: 0 })

    const failing = new FakeClient()
    failing.script.push({ ok: false, retryable: true, status: 503 })
    const queued = await post(await appWith(failing), '/api/v1/system/cache/purge', {
      token: ownerToken,
    })
    expect(queued.body).toEqual({ mode: 'purge', purged: false, queued: 1 })
  })
})

async function queueTags(n: number): Promise<void> {
  const tags = Array.from({ length: n }, (_, i) => `example.test:e:projects:${i}`)
  await db
    .prepare(
      'INSERT INTO np_purge_queue (tag, enqueued_at, attempts) SELECT value, ?, 1 FROM json_each(?)',
    )
    .bind(now(), JSON.stringify(tags))
    .run()
}

const queueSize = async () => (await rowsOf('SELECT tag FROM np_purge_queue')).length

describe('PurgeService.flushPurgeQueue', () => {
  it('queueing past 500 rows collapses the queue into one <host>:all row', async () => {
    await queueTags(499)
    const refused = new FakeClient()
    refused.script.push({ ok: false, retryable: true, status: 429, rateLimited: true })
    const service = new PurgeService(db, refused, now, db, { allTag: ALL })
    // 500 rows: no collapse yet.
    await service.purge(['example.test:s:site'])
    expect(await queueSize()).toBe(500)
    // Behind the backlog, two more tags take it past 500.
    await service.purge(['example.test:c:projects', 'example.test:s:contact-info'])
    expect(await rowsOf('SELECT tag, attempts FROM np_purge_queue')).toEqual([
      { tag: ALL, attempts: 1 },
    ])

    const fake = new FakeClient()
    expect(await new PurgeService(db, fake, now).flushPurgeQueue()).toEqual({
      sent: 1,
      remaining: 0,
    })
    expect(fake.calls).toEqual([[ALL]])
    expect(await queueSize()).toBe(0)
  })

  it('flushes at most 100 rows of a long queue', async () => {
    await queueTags(300)
    const fake = new FakeClient()
    const r = await new PurgeService(db, fake, now).flushPurgeQueue()
    expect(fake.calls.map((c) => c.length)).toEqual([100])
    expect(r).toEqual({ sent: 100, remaining: 200 })
  })

  it('a collapse while a flush is in flight keeps the <host>:all row', async () => {
    await queueTags(100)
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
    // A request queues 401 tags behind a backlog: the queue collapses under the flush.
    await db.exec("INSERT INTO np_purge_state (id, next_at, backlog) VALUES ('zone', NULL, 1)")
    const tags = Array.from({ length: 401 }, (_, i) => `example.test:e:notes:${i}`)
    await new PurgeService(db, new FakeClient(), now, db, { allTag: ALL }).purge(tags)
    release()
    await flushing
    expect(await rowsOf('SELECT tag FROM np_purge_queue')).toEqual([{ tag: ALL }])
  })

  it('a refused flush keeps a collapsed queue', async () => {
    await queueTags(499)
    await db.exec("INSERT INTO np_purge_state (id, next_at, backlog) VALUES ('zone', NULL, 1)")
    await new PurgeService(db, new FakeClient(), now, db, { allTag: ALL }).purge([
      'example.test:s:a',
      'example.test:s:b',
    ])
    const fake = new FakeClient()
    fake.script.push({ ok: false, retryable: true, status: 429 })
    const r = await new PurgeService(db, fake, now).flushPurgeQueue()
    expect(r.sent).toBe(0)
    expect(fake.calls).toEqual([[ALL]])
    expect(await rowsOf('SELECT tag, attempts FROM np_purge_queue')).toEqual([
      { tag: ALL, attempts: 1 },
    ])
  })

  it('flush clears the queue in short-TTL mode', async () => {
    await queueTags(3)
    const r = await new PurgeService(db, null, now).flushPurgeQueue()
    expect(r).toEqual({ sent: 0, remaining: 0 })
    expect(await queueSize()).toBe(0)
  })
})

describe('createScheduledHandler', () => {
  const OLD = '2020-01-01T00:00:00.000Z'

  async function seed(opts: { tags?: number } = {}): Promise<void> {
    await queueTags(opts.tags ?? 1)
    await db
      .prepare(
        'INSERT INTO np_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, ' +
          "absolute_expires_at) VALUES ('h1', 'u1', ?1, ?1, ?1, ?1)",
      )
      .bind(OLD)
      .run()
    await db
      .prepare(
        'INSERT INTO np_audit_log (id, at, actor, action, target_type, target_id, summary) ' +
          `VALUES ('a1', '${OLD}', NULL, 'entry.save', 'entry', 'x', 's')`,
      )
      .run()
  }

  /** The `nilpress-cron` lines logged since the spy was set, by job. */
  function cronLog(): string[] {
    return log.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('nilpress-cron '))
      .map((l) => (JSON.parse(l.slice('nilpress-cron '.length)) as { job: string }).job)
  }

  async function tick(
    at: string,
    e: NilpressEnv = env,
    fake: PurgeClient = new FakeClient(),
    cfg: NilpressConfigInput = input,
  ) {
    const handler = createScheduledHandler(cfg, { now: () => at, purgeClient: fake })
    const ctx = createExecutionContext()
    const waitUntil = vi.spyOn(ctx, 'waitUntil')
    await handler(createScheduledController({ scheduledTime: Date.parse(at) }), e, ctx)
    await waitOnExecutionContext(ctx)
    return { waitUntil }
  }

  const sessions = async () => (await rowsOf('SELECT token_hash FROM np_sessions')).length
  const audit = async () => (await rowsOf('SELECT id FROM np_audit_log')).length

  let log: MockInstance<typeof console.log>
  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  it('runs exactly one job per tick under a full backlog', async () => {
    // The longest queue: past 500 rows it collapses as tags are queued.
    await seed({ tags: 500 })
    await db.exec(
      "INSERT OR REPLACE INTO np_deliveries (id, event, enqueued_at, attempts) VALUES ('d1', '{}', 'x', 0), " +
        "('d2', '{}', 'x', 0), ('d3', '{}', 'x', 0)",
    )
    // 2,000 old audit rows on top of the one from `seed`.
    await db
      .prepare(
        'INSERT INTO np_audit_log (id, at, actor, action, target_type, target_id, summary) ' +
          "SELECT 'bulk-' || value, ?, NULL, 'entry.save', 'entry', 'x', 's' " +
          'FROM generate_series(1, 2000)',
      )
      .bind(OLD)
      .run()
      .catch(async () => {
        const values = Array.from({ length: 2000 }, (_, i) => i)
        await db
          .prepare(
            'INSERT INTO np_audit_log (id, at, actor, action, target_type, target_id, summary) ' +
              "SELECT 'bulk-' || value, ?, NULL, 'entry.save', 'entry', 'x', 's' " +
              'FROM json_each(?)',
          )
          .bind(OLD, JSON.stringify(values))
          .run()
      })
    const counted = countedEnv(env)
    counted.reset()
    const fake = new FakeClient()
    await tick('2026-11-28T03:05:00.000Z', counted.env, fake)
    expect(cronLog()).toEqual(['purge.flush'])
    expect(fake.calls.map((c) => c.length)).toEqual([100])
    expect(await audit()).toBe(2001)
    expect(await sessions()).toBe(1)
    expect(counted.d1(), JSON.stringify(counted.log())).toBeLessThanOrEqual(TICK.d1Max)
    await db.exec('DELETE FROM np_deliveries')
  })

  it('a purge flush with split databases stays within the tick caps', async () => {
    const aux = env.DB_AUX as D1Database
    await resetContent(aux, config)
    const split = defineConfig({ ...input, auxDatabase: true })
    const at = '2026-11-28T03:05:00.000Z'
    const counted = countedEnv(env)
    // 120 tags, the longest queue (500 rows: one request of 100 each), and a refused request.
    for (const [tags, refused] of [
      [120, false],
      [500, false],
      [3, true],
    ] as const) {
      await aux.batch([
        aux.prepare('DELETE FROM np_purge_queue'),
        aux.prepare('DELETE FROM np_jobs'),
        aux
          .prepare(
            'INSERT INTO np_purge_queue (tag, enqueued_at, attempts) ' +
              "SELECT 'example.test:e:projects:' || value, ?, 1 FROM json_each(?)",
          )
          .bind(OLD, JSON.stringify(Array.from({ length: tags }, (_, i) => i))),
        aux
          .prepare(
            'INSERT INTO np_jobs (name, last_run_at, more) VALUES ' +
              "('auth.cleanup', ?1, 0), ('uploads.sweep', ?1, 0), ('audit.prune', ?1, 0), ('counters.recount', ?1, 0)",
          )
          .bind(at),
      ])
      await db.exec('DELETE FROM np_purge_state')
      const fake = new FakeClient()
      if (refused) fake.script.push({ ok: false, retryable: true, status: 429, rateLimited: true })
      counted.reset()
      await tick(at, counted.env, fake, split)
      expect(cronLog().at(-1)).toBe('purge.flush')
      expect(fake.calls).toHaveLength(1)
      // The aux read, the purge state's read in DB, then a write to each database.
      const calls = JSON.stringify(counted.log())
      expect(counted.d1(), calls).toBe(4)
      expect(counted.d1(), calls).toBeLessThanOrEqual(TICK.d1Max)
      expect(counted.fetch()).toBeLessThanOrEqual(TICK.fetchMax)
      const left = await aux.prepare('SELECT COUNT(*) AS n FROM np_purge_queue').first()
      expect(left?.n).toBe(refused ? 3 : tags - 100)
    }
    expect(await queueSize()).toBe(0)
  })

  // 5 a tick: a backlog of exactly one tick leaves nothing (`more` false after it), one more
  // row needs a second tick, and 12 need three.
  it.each([
    [5, [0]],
    [6, [1, 0]],
    [12, [1, 1, 0]],
  ])(
    'the deliveries job keeps "more" true while the backlog exceeds one tick (%i queued)',
    async (backlog, expected) => {
      const ids = JSON.stringify(Array.from({ length: backlog }, (_, i) => i))
      await db.exec('DELETE FROM np_deliveries')
      await db
        .prepare(
          'INSERT INTO np_deliveries (id, event, enqueued_at, attempts) ' +
            "SELECT 'd' || value, '{}', 'x', 0 FROM json_each(?)",
        )
        .bind(ids)
        .run()
      const cfg: NilpressConfigInput = {
        ...input,
        limits: { ...input.limits, deliveriesPerTick: 5 },
      }
      const at = '2026-11-28T03:05:00.000Z'
      // The timer jobs ran just now, so only the deliveries are due.
      await db.exec('DELETE FROM np_jobs')
      await db
        .prepare(
          'INSERT INTO np_jobs (name, last_run_at, more) VALUES ' +
            "('auth.cleanup', ?1, 0), ('audit.prune', ?1, 0), ('uploads.sweep', ?1, 0)",
        )
        .bind(at)
        .run()
      const more: unknown[] = []
      for (let i = 0; i < expected.length; i++) {
        await tick(at, env, new FakeClient(), cfg)
        more.push((await rowsOf("SELECT more FROM np_jobs WHERE name = 'deliveries'"))[0]?.more)
      }
      expect(more).toEqual(expected)
      expect(await rowsOf('SELECT id FROM np_deliveries')).toEqual([])
      await db.exec('DELETE FROM np_jobs')
    },
  )

  it('rotates the maintenance jobs', async () => {
    await seed({ tags: 0 })
    const at = '2026-11-28T03:05:00.000Z'
    // The counter recount never ran: it has a tick per collection, once nothing else is due.
    for (let i = 0; i < 7; i++) await tick(at)
    expect(cronLog()).toEqual([
      'auth.cleanup',
      'uploads.sweep',
      'audit.prune',
      'counters.recount',
      'counters.recount',
      'counters.recount',
      'idle',
    ])
    expect(await sessions()).toBe(0)
    expect(await audit()).toBe(0)
    // Nothing is due again until the jobs' timers pass.
    await tick('2026-11-28T03:10:00.000Z')
    expect(cronLog().at(-1)).toBe('idle')
    await tick('2026-11-28T04:06:00.000Z')
    expect(cronLog().at(-1)).toBe('auth.cleanup')
    await tick('2026-11-28T04:07:00.000Z')
    expect(cronLog().at(-1)).toBe('uploads.sweep')
    await tick('2026-11-28T04:08:00.000Z')
    expect(cronLog().at(-1)).toBe('idle')
    // The audit log is pruned once a day, from 03:00 UTC.
    await tick('2026-11-29T02:59:00.000Z')
    await tick('2026-11-29T03:00:00.000Z')
    await tick('2026-11-29T03:01:00.000Z')
    await tick('2026-11-29T03:02:00.000Z')
    expect(cronLog().slice(-4)).toEqual(['auth.cleanup', 'uploads.sweep', 'audit.prune', 'idle'])
  })

  it('continues a job that has more', async () => {
    const limit = resolveConfig(input).limits.auditPruneBatch
    const values = JSON.stringify(Array.from({ length: limit + 5 }, (_, i) => i))
    await db
      .prepare(
        'INSERT INTO np_audit_log (id, at, actor, action, target_type, target_id, summary) ' +
          "SELECT 'bulk-' || value, ?, NULL, 'entry.save', 'entry', 'x', 's' FROM json_each(?)",
      )
      .bind(OLD, values)
      .run()
    await db
      .prepare(
        "INSERT INTO np_jobs (name, last_run_at, more) VALUES ('auth.cleanup', ?, 0), " +
          "('uploads.sweep', ?, 0)",
      )
      .bind('2026-11-28T03:00:00.000Z', '2026-11-28T03:00:00.000Z')
      .run()
    const at = '2026-11-28T03:05:00.000Z'
    await tick(at)
    expect(cronLog()).toEqual(['audit.prune'])
    expect(await audit()).toBe(5)
    expect((await rowsOf("SELECT more FROM np_jobs WHERE name = 'audit.prune'"))[0]?.more).toBe(1)
    // Make auth.cleanup due again: the job with `more` still goes first.
    await db.exec(
      "UPDATE np_jobs SET last_run_at = '2026-11-28T01:00:00.000Z' WHERE name <> 'audit.prune'",
    )
    await tick('2026-11-28T03:06:00.000Z')
    expect(cronLog()).toEqual(['audit.prune', 'audit.prune'])
    expect(await audit()).toBe(0)
    await tick('2026-11-28T03:07:00.000Z')
    expect(cronLog().at(-1)).toBe('auth.cleanup')
  })

  it('logs the job', async () => {
    await seed()
    await tick('2026-11-28T03:05:00.000Z')
    await tick('2026-11-28T03:06:00.000Z')
    expect(cronLog()).toEqual(['purge.flush', 'auth.cleanup'])
    expect(await sessions()).toBe(0)
  })

  it('never uses waitUntil', async () => {
    await seed()
    const { waitUntil } = await tick('2026-11-28T03:05:00.000Z')
    expect(waitUntil).not.toHaveBeenCalled()
    // The job had finished when the handler's promise resolved.
    expect(await queueSize()).toBe(0)
  })

  it('a failing job is logged and waits for its next turn', async () => {
    await seed({ tags: 0 })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const boom = (): never => {
      throw new Error('boom')
    }
    const broken = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) =>
            sql.startsWith('DELETE FROM np_sessions') ? boom() : target.prepare(sql)
        }
        const value = Reflect.get(target, prop)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const at = '2026-11-28T03:05:00.000Z'
    await tick(at, { ...env, DB: broken })
    expect(error).toHaveBeenCalled()
    // It is recorded as run, so the next tick moves on to the next job.
    await tick(at)
    expect(cronLog()).toEqual(['auth.cleanup', 'uploads.sweep'])
  })

  /** A time in a 15-minute slot that sweeps media (even) or form uploads (odd). */
  const slotAt = (media: boolean): string => {
    let slot = Math.floor(Date.UTC(2026, 10, 28, 12) / 900_000)
    if (slot % 2 === (media ? 1 : 0)) slot++
    return new Date(slot * 900_000 + 60_000).toISOString()
  }
  const sweepOnly = () =>
    db.exec(
      "INSERT OR REPLACE INTO np_jobs (name, last_run_at, more) VALUES ('auth.cleanup', '2999-01-01T00:00:00.000Z', 0), " +
        "('audit.prune', '2999-01-01T00:00:00.000Z', 0)",
    )

  it('sweeps media uploads only after the grace margin', async () => {
    await sweepOnly()
    const at = slotAt(true)
    const ago = (min: number) => new Date(Date.parse(at) - min * 60_000).toISOString()
    for (const [id, min] of [
      ['stale', 20],
      ['racing', 5],
    ] as const) {
      await env.MEDIA?.put(`k/${id}`, 'x')
      await db
        .prepare(
          "INSERT INTO np_media_pending (id, keys, record, actor, expires_at) VALUES (?, ?, '{}', NULL, ?)",
        )
        .bind(id, JSON.stringify([`k/${id}`]), ago(min))
        .run()
    }
    const counted = countedEnv(env)
    counted.reset()
    await tick(at, counted.env)
    expect(cronLog()).toEqual(['uploads.sweep'])
    expect((await rowsOf('SELECT id FROM np_media_pending')).map((r) => r.id)).toEqual(['racing'])
    expect(await env.MEDIA?.head('k/stale')).toBeNull()
    expect(await env.MEDIA?.head('k/racing')).not.toBeNull()
    // The R2 and D1 calls of the media turn: one delete; read, select, delete rows, job row.
    expect(counted.r2()).toBe(1)
    expect(counted.d1()).toBe(4)
    expect(counted.r2()).toBeLessThanOrEqual(TICK.r2Max)
    expect(counted.d1()).toBeLessThanOrEqual(TICK.d1Max)
    await env.MEDIA?.delete('k/racing')
  })

  it('sweeps form uploads one at a time, after the grace margin', async () => {
    await sweepOnly()
    const at = slotAt(false)
    const ago = (min: number) => new Date(Date.parse(at) - min * 60_000).toISOString()
    for (const [id, min] of [
      ['old-a', 40],
      ['old-b', 30],
      ['racing', 5],
    ] as const) {
      await env.FORM_FILES?.put(`forms/contact/${id}/photo.jpg`, 'x')
      await db
        .prepare(
          "INSERT INTO np_form_uploads_pending (submission_id, form, ticket_hash, expires_at) VALUES (?, 'contact', 'h', ?)",
        )
        .bind(id, ago(min))
        .run()
    }
    const counted = countedEnv(env)
    counted.reset()
    await tick(at, counted.env)
    expect(cronLog()).toEqual(['uploads.sweep'])
    expect(
      (await rowsOf('SELECT submission_id FROM np_form_uploads_pending ORDER BY 1')).length,
    ).toBe(2)
    // One listing and one delete; read, select, and the batch with the job row.
    expect(counted.r2()).toBe(2)
    expect(counted.d1()).toBe(3)
    expect(counted.r2()).toBeLessThanOrEqual(TICK.r2Max)
    expect(counted.d1()).toBeLessThanOrEqual(TICK.d1Max)
    // It left another expired upload, so the next tick continues.
    await tick(new Date(Date.parse(at) + 60_000).toISOString())
    expect(cronLog()).toEqual(['uploads.sweep', 'uploads.sweep'])
    expect(
      (await rowsOf('SELECT submission_id FROM np_form_uploads_pending')).map(
        (r) => r.submission_id,
      ),
    ).toEqual(['racing'])
    await env.FORM_FILES?.delete('forms/contact/racing/photo.jpg')
  })

  it('a purge that cannot progress does not starve the other jobs', async () => {
    await seed({ tags: 500 })
    await db.exec(
      "INSERT INTO np_jobs (name, last_run_at, more) VALUES ('counters.recount', '2026-11-28T03:00:00.000Z', 0)",
    )
    const busy = new FakeClient()
    busy.script.push(...Array(10).fill({ ok: false, retryable: true, status: 429 }))
    // A tick a minute: each refusal's backoff (12-18 s) has passed by the next one.
    const minute = (i: number) => new Date(Date.parse('2026-11-28T03:05:00.000Z') + i * 60_000)
    const at = (i: number) => minute(i).toISOString()
    for (let i = 0; i < 5; i++) await tick(at(i), env, busy)
    expect(cronLog()).toEqual([
      'purge.flush',
      'auth.cleanup',
      'uploads.sweep',
      'audit.prune',
      'purge.flush',
    ])
    expect(await sessions()).toBe(0)
    expect(await audit()).toBe(0)
    // Once the service answers, the flush makes progress.
    await tick(at(5), env, new FakeClient())
    expect(await queueSize()).toBe(400)
  })

  // The read of the flush's backoff, or its write that takes the sent tags off the queue,
  // throws tick after tick.
  for (const failing of ['SELECT (SELECT next_at', 'DELETE FROM np_purge_queue WHERE rowid IN']) {
    it(`a purge that throws persistently does not starve the other jobs (${failing})`, async () => {
      await seed({ tags: 3 })
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const broken = new Proxy(db, {
        get(target, prop) {
          if (prop === 'prepare') {
            return (sql: string) => {
              if (sql.startsWith(failing)) throw new Error('down')
              return target.prepare(sql)
            }
          }
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const at = '2026-11-28T03:05:00.000Z'
      for (let i = 0; i < 4; i++) await tick(at, { ...env, DB: broken, DB_AUX: broken })
      expect(cronLog()).toEqual(['purge.flush', 'auth.cleanup', 'uploads.sweep', 'audit.prune'])
    })
  }

  it('counters.recount runs weekly and walks every collection in RECOUNT_BATCH batches', async () => {
    // The batch of the job is its own, whatever `limits.maintenanceBatch` says.
    const cfg: NilpressConfigInput = { ...input, limits: { ...input.limits, maintenanceBatch: 2 } }
    await makeProjects(5)
    await repo.create('notes', { locales: { en: { title: 'A note' } } }, null)
    // Two full batches of projects and 5 more: rows written in SQL, then counted.
    const ids = Array.from({ length: 2 * RECOUNT_BATCH }, (_, i) => `bulk${i}`)
    await db
      .prepare('INSERT INTO c_projects__draft (id) SELECT value FROM json_each(?)')
      .bind(JSON.stringify(ids))
      .run()
    const projects = config.collections.get('projects') as ResolvedCollection
    await db.batch(rebuildCountersSql(counterTablesOf(projects)).map((sql) => db.prepare(sql)))
    const read = () =>
      rowsOf('SELECT collection, key, n FROM np_counters WHERE n <> 0 ORDER BY collection, key')
    const exact = await read()
    // Wrong counters, and what an earlier recount left of this and of a removed collection.
    const drift = async () => {
      await db.exec('UPDATE np_counters SET n = n + 5')
      await db.exec("INSERT INTO np_counters VALUES ('gone', '~total', 3), ('notes', '~total', 3)")
      await db.exec("INSERT INTO np_counter_recounts VALUES ('gone', 'a')")
    }
    await drift()
    const start = Date.parse('2026-11-28T03:05:00.000Z')
    const others = (at: string) =>
      db
        .prepare(
          'INSERT OR REPLACE INTO np_jobs (name, last_run_at, more) VALUES ' +
            "('auth.cleanup', ?1, 0), ('uploads.sweep', ?1, 0), ('audit.prune', ?1, 0)",
        )
        .bind(at)
        .run()
    const counted = countedEnv(env)
    const one = async (ms: number) => {
      const at = new Date(start + ms).toISOString()
      await others(at)
      counted.reset()
      await tick(at, counted.env, new FakeClient(), cfg)
      expect(counted.d1(), JSON.stringify(counted.log())).toBeLessThanOrEqual(TICK.d1Max)
      const [row] = await rowsOf("SELECT more FROM np_jobs WHERE name = 'counters.recount'")
      const left = await rowsOf('SELECT collection FROM np_counter_recounts ORDER BY collection')
      return { more: row?.more, left: left.map((r) => r.collection) }
    }
    // categories (empty), notes (1 entry), then the projects.
    const seen = []
    for (let i = 0; i < 5; i++) seen.push(await one(i * 60_000))
    expect(seen).toEqual([
      { more: 1, left: ['notes', 'projects'] },
      { more: 1, left: ['projects'] },
      { more: 1, left: ['projects'] },
      { more: 1, left: ['projects'] },
      { more: 0, left: [] },
    ])
    expect(cronLog()).toEqual(Array(5).fill('counters.recount'))
    expect((await read()).filter((r) => r.collection !== 'gone')).toEqual(exact)
    expect(await rowsOf("SELECT key FROM np_counters WHERE key >= '~'")).toEqual([])

    // Nothing for a week after its last tick, then a new run.
    const WEEK = 7 * 24 * 3_600_000
    await one(5 * 60_000)
    await one(4 * 60_000 + WEEK - 1)
    expect(cronLog().slice(-2)).toEqual(['idle', 'idle'])
    await db.exec("DELETE FROM np_counters WHERE collection = 'gone'")
    await drift()
    for (let i = 0; i < 5; i++) await one(4 * 60_000 + WEEK + i * 60_000)
    expect(cronLog().slice(-5)).toEqual(Array(5).fill('counters.recount'))
    expect((await read()).filter((r) => r.collection !== 'gone')).toEqual(exact)
  })

  it('a recount whose step fails goes on at the next tick', async () => {
    await makeProjects(3)
    const at = '2026-11-28T03:05:00.000Z'
    await db
      .prepare(
        'INSERT INTO np_jobs (name, last_run_at, more) VALUES ' +
          "('auth.cleanup', ?1, 0), ('uploads.sweep', ?1, 0), ('audit.prune', ?1, 0)",
      )
      .bind(at)
      .run()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failing = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.startsWith('UPDATE np_counter_recounts')) throw new Error('down')
            return target.prepare(sql)
          }
        }
        const value = Reflect.get(target, prop)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const more = async () =>
      (await rowsOf("SELECT more FROM np_jobs WHERE name = 'counters.recount'"))[0]?.more
    await tick(at, { ...env, DB: failing })
    expect(error).toHaveBeenCalledTimes(1)
    expect(await more()).toBe(1)
    for (let i = 0; i < 3; i++) await tick(at)
    expect(await more()).toBe(0)
    expect(await rowsOf('SELECT * FROM np_counter_recounts')).toEqual([])
  })

  it('writes the job row once and idles without it', async () => {
    await seed({ tags: 0 })
    await tick('2026-11-28T03:05:00.000Z')
    const rows = await rowsOf('SELECT name, last_run_at, more FROM np_jobs')
    expect(rows).toEqual([
      { name: 'auth.cleanup', last_run_at: '2026-11-28T03:05:00.000Z', more: 0 },
    ])
  })
})

describe('cleanupExpired', () => {
  it('cleanup deletes at most the limit per call', async () => {
    const old = '2020-01-01T00:00:00.000Z'
    await db.exec('DELETE FROM np_sessions')
    await db.exec('DELETE FROM np_webauthn_challenges')
    await db.exec('DELETE FROM np_login_attempts')
    const rows = (n: number) =>
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n}) `
    await db.batch([
      db
        .prepare(
          `${rows(7)}INSERT INTO np_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, absolute_expires_at) ` +
            'SELECT "h" || i, "u1", ?1, ?1, ?1, ?1 FROM n',
        )
        .bind(old),
      db
        .prepare(
          `${rows(3)}INSERT INTO np_webauthn_challenges (challenge, user_id, kind, expires_at) SELECT "c" || i, NULL, "login", ? FROM n`,
        )
        .bind(old),
    ])
    const at = '2026-11-28T12:00:00.000Z'
    const dbs = { main: db, aux: db }
    expect(await cleanupExpired(dbs, at, 3)).toEqual({ deleted: 6, more: true })
    expect(await cleanupExpired(dbs, at, 3)).toEqual({ deleted: 3, more: true })
    expect(await cleanupExpired(dbs, at, 3)).toEqual({ deleted: 1, more: false })
    expect(await cleanupExpired(dbs, at, 3)).toEqual({ deleted: 0, more: false })
  })
})

describe('createWorker', () => {
  it('createWorker returns fetch and scheduled', async () => {
    const worker = createWorker(input, { purgeClient: null })
    expect(typeof worker.fetch).toBe('function')
    expect(typeof worker.scheduled).toBe('function')
    const ctx = createExecutionContext()
    const req = new Request(`${SITE}/api/v1/system/cache/purge`, {
      method: 'POST',
      headers: { origin: SITE },
    }) as Request<unknown, IncomingRequestCfProperties>
    const res = await worker.fetch?.(req, env, ctx)
    await waitOnExecutionContext(ctx)
    expect(res?.status).toBe(401)
  })
})

describe('pickJob', () => {
  const at = new Date('2026-11-28T12:00:00.000Z')
  const ago = (ms: number) => new Date(at.getTime() - ms).toISOString()
  const HOUR = 3_600_000
  /** A tick with queued deliveries and the timer jobs last run `lastRun` ago. */
  const state = (lastRun: Partial<Record<JobName, number | null>>): TickState => ({
    jobs: new Map(
      Object.entries(lastRun).map(([name, ms]) => [
        name as JobName,
        { lastRunAt: ms === null || ms === undefined ? null : ago(ms), more: false },
      ]),
    ),
    purgeBacklog: 0,
    purgeQueue: [],
    purgeNextAt: null,
    deliveries: 3,
  })
  const recent = { 'auth.cleanup': HOUR + 1, 'uploads.sweep': 0.5 * HOUR, 'audit.prune': HOUR }

  it('delivers before a timer job that is due but not overdue', () => {
    // auth.cleanup is due (over an hour), uploads.sweep too (over 15 minutes).
    expect(pickJob(state(recent), at)).toBe('deliveries')
    expect(pickJob(state({ ...recent, 'uploads.sweep': HOUR - 1 }), at)).toBe('deliveries')
    expect(pickJob(state({ ...recent, 'auth.cleanup': 2 * HOUR - 1 }), at)).toBe('deliveries')
  })

  it('an overdue timer job goes before queued deliveries', () => {
    expect(pickJob(state({ ...recent, 'auth.cleanup': 2 * HOUR }), at)).toBe('auth.cleanup')
    expect(pickJob(state({ ...recent, 'uploads.sweep': HOUR }), at)).toBe('uploads.sweep')
    expect(pickJob(state({ ...recent, 'audit.prune': 48 * HOUR }), at)).toBe('audit.prune')
    // A job that never ran is overdue; the one that ran longest ago goes first.
    expect(pickJob(state({ ...recent, 'audit.prune': null }), at)).toBe('audit.prune')
    const both = state({ ...recent, 'auth.cleanup': 3 * HOUR, 'uploads.sweep': 4 * HOUR })
    expect(pickJob(both, at)).toBe('uploads.sweep')
  })

  it('a due purge flush still goes first', () => {
    const overdue = state({ ...recent, 'auth.cleanup': 5 * HOUR })
    expect(pickJob({ ...overdue, purgeBacklog: 1 }, at)).toBe('purge.flush')
  })

  it('a recount in progress waits for every other job, and takes turns with a stalled flush', () => {
    const MINUTE = 60_000
    const none = { 'auth.cleanup': 1, 'uploads.sweep': 1, 'audit.prune': 1 }
    const during = (lastRun: Partial<Record<JobName, number>>, over: Partial<TickState> = {}) => {
      const s = { ...state({ ...none, 'counters.recount': MINUTE, ...lastRun }), deliveries: 0 }
      s.jobs.set('counters.recount', { ...s.jobs.get('counters.recount'), more: true } as never)
      return { ...s, ...over }
    }
    expect(pickJob(during({}), at)).toBe('counters.recount')
    expect(pickJob(during({}, { deliveries: 1 }), at)).toBe('deliveries')
    expect(pickJob(during({}, { purgeBacklog: 1 }), at)).toBe('purge.flush')
    // Due on its timer, long before it would be overdue.
    expect(pickJob(during({ 'uploads.sweep': 15 * MINUTE }), at)).toBe('uploads.sweep')
    expect(pickJob(during({ 'auth.cleanup': HOUR }), at)).toBe('auth.cleanup')
    expect(pickJob(during({ 'audit.prune': 24 * HOUR }), at)).toBe('audit.prune')
    const left = during({})
    left.jobs.set('audit.prune', { lastRunAt: ago(1), more: true })
    expect(pickJob(left, at)).toBe('audit.prune')
    const stalled = (ms: number) => {
      const s = during({}, { purgeBacklog: 1 })
      s.jobs.set('purge.flush', { lastRunAt: ago(ms), more: true })
      return pickJob(s, at)
    }
    expect(stalled(2 * MINUTE)).toBe('purge.flush')
    expect(stalled(1)).toBe('counters.recount')
  })
})
