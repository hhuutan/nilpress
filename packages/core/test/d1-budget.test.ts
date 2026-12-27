import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { sha256Hex } from '../src/auth/encoding'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE, SessionStore } from '../src/auth/sessions'
import { resetSiteSecretCache, siteSecret } from '../src/auth/site-secret'
import { TokenStore } from '../src/auth/tokens'
import { UserStore } from '../src/auth/users'
import { defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import { text } from '../src/fields/builders'
import { attachments, defineForm } from '../src/forms/define'
import { usageStatements } from '../src/media/usage'
import { definePlugin } from '../src/plugins/define'
import { extendTheme } from '../src/site/extend-theme'
import { FREE_LIST_MAX_PAGE } from '../src/site/theme'
import { ENDPOINT_CLASSES } from '../src/system/contract'
import { createScheduledHandler } from '../src/system/scheduled'
import { newId } from '../src/util/id'
import { countedEnv, exercisedClasses } from './helpers/count-env'
import { TEST_SALT, testCredential, testKey } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const SITE = 'https://example.test'
const PROJECTS = 30
const HOUR = 3_600_000

const LOCALES = ['en', 'vi', 'fr', 'de', 'es']

/** The test theme with a search page, an Atom feed and a theme option. */
const theme = extendTheme(testTheme, {
  routes: { search: { path: '/search', view: () => 'search' } },
  options: { tagline: text({ localized: true, default: 'Built to last' }) },
  feed: { collection: 'projects' },
})

const input = defineConfig({
  ...testConfig,
  locales: { default: 'en', available: LOCALES },
  theme,
  forms: [
    defineForm('contact', {
      fields: { email: text({ required: true }) },
      statuses: { open: 'Open', done: 'Done' },
    }),
    defineForm('quote', {
      fields: { name: text({ required: true }), photos: attachments({ max: 3 }) },
      turnstile: true,
      statuses: { open: 'Open' },
    }),
  ],
})
const config = resolveConfig(input)
const db = env.DB

const T0 = Date.parse('2026-11-28T00:00:00.000Z')
let clock = T0
/** Each reading is a millisecond later, so every write gets its own `updated_at`. */
const now = () => new Date(++clock).toISOString()

const doc = (s: string) => ({
  doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] },
})

let counted: ReturnType<typeof countedEnv>
let app: ReturnType<typeof createApp>
let ownerId: string
let session: string
let token: string
let projectIds: string[]
let categoryIds: string[]
let cacheCount = 0

/** An image row of the media library; returns its id. */
async function insertImage(): Promise<string> {
  const id = newId()
  const at = now()
  await db
    .prepare(
      'INSERT INTO np_media (id, kind, mime, filename, size, width, height, variants, ' +
        "file_key, alt, search, created_by, created_at, updated_at) VALUES (?, 'image', " +
        "'image/webp', 'x.webp', 10, 800, 600, ?, NULL, '{}', 'x', NULL, ?, ?)",
    )
    .bind(
      id,
      JSON.stringify([
        { width: 800, height: 600, key: `media/${id}/w800.webp`, size: 10, mime: 'image/webp' },
      ]),
      at,
      at,
    )
    .run()
  return id
}

/**
 * 30 published projects in five locales, each with a category, two tags and a cover, saved
 * with their media usage rows as the app saves them; the site settings in every locale.
 */
async function seed(): Promise<void> {
  const repo = new ContentRepo(db, config, {
    now,
    extraStatements: (w) => usageStatements(db, config, w.event, w.live, w.draft),
  })
  categoryIds = []
  for (let i = 0; i < 3; i++) {
    const cat = await repo.create(
      'categories',
      { locales: { en: { name: `Category ${i}`, slug: `category-${i}` } } },
      null,
    )
    categoryIds.push(cat.id)
  }
  projectIds = []
  for (let i = 0; i < PROJECTS; i++) {
    const created = await repo.create(
      'projects',
      {
        data: {
          category: categoryIds[i % 3],
          tags: [categoryIds[(i + 1) % 3], categoryIds[(i + 2) % 3]],
          cover: await insertImage(),
        },
        locales: Object.fromEntries(
          LOCALES.map((l) => [
            l,
            l === 'en'
              ? { title: `Oak project ${i}`, slug: `project-${i}`, body: doc(`Body ${i}`) }
              : { title: `Project ${i} (${l})`, slug: `${l}-project-${i}`, body: doc(`${l} ${i}`) },
          ]),
        ),
      },
      null,
    )
    await repo.publish('projects', created.id, 'all', null)
    projectIds.push(created.id)
  }
  await repo.update(
    'site',
    '_',
    {
      data: { share_image: await insertImage() },
      locales: Object.fromEntries(LOCALES.map((l) => [l, { name: `Example Co. (${l})` }])),
    },
    null,
  )
  await repo.publish('site', '_', 'all', null)
}

type Req = { method?: string; body?: unknown; auth?: 'session' | 'token'; ip?: string }

/**
 * A request through the app with the counted bindings; after-response work has finished and
 * the body is still unread.
 */
async function send(path: string, req: Req = {}): Promise<Response> {
  const method = req.method ?? 'GET'
  const headers: Record<string, string> = {}
  if (method !== 'GET') headers.origin = SITE
  if (req.auth === 'session') headers.cookie = `${SESSION_COOKIE}=${session}`
  if (req.auth === 'token') headers.authorization = `Bearer ${token}`
  if (req.ip !== undefined) headers['cf-connecting-ip'] = req.ip
  let body: string | null = null
  if (req.body !== undefined) {
    body = JSON.stringify(req.body)
    headers['content-type'] = 'application/json'
    headers['content-length'] = String(new TextEncoder().encode(body).length)
  }
  const ctx = createExecutionContext()
  const res = await app.request(`${SITE}${path}`, { method, headers, body }, counted.env, ctx)
  // Read a copy: the caller may still read the body.
  await res.clone().arrayBuffer()
  await waitOnExecutionContext(ctx)
  return res
}

/** The current `updatedAt` of a project, as an editor reads it. */
async function updatedAt(id: string): Promise<string> {
  const read = await new ContentRepo(db, config, { now }).getDocument('projects', id)
  return read?.updatedAt ?? ''
}

async function lastSeen(): Promise<string | null> {
  const row = await db
    .prepare('SELECT last_seen_at FROM np_sessions WHERE token_hash = ?')
    .bind(await sha256Hex(session))
    .first<{ last_seen_at: string }>()
  return row?.last_seen_at ?? null
}

beforeEach(async () => {
  clock = T0
  await resetContent(db, config)
  await new RoleStore(db, now).seedBuiltins()
  const users = new UserStore(db, config.auth, now)
  ownerId = (await users.create({ email: 'owner@example.test', roles: ['owner'] })).id
  await seed()
  session = (await new SessionStore(db, config.auth, now).create(ownerId)).token
  token = (await new TokenStore(db, now).create(ownerId, { name: 'ci', permissions: ['*'] })).token
  counted = countedEnv(env)
  cacheCount += 1
  app = createApp(input, {
    now,
    purgeClient: counted.purgeClient,
    cache: await caches.open(`d1-budget-${cacheCount}`),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

const ADMIN_LIST = '/api/v1/collections/projects?limit=20&version=draft'

describe('admin.read', () => {
  it('admin.read with a session', async () => {
    const { res } = await counted.expectWithin('admin.read', () =>
      send(ADMIN_LIST, { auth: 'session' }),
    )
    expect(res.status).toBe(200)
  })

  it('admin.read with a session due for refresh', async () => {
    const seen = await lastSeen()
    clock += 2 * HOUR
    const { res } = await counted.expectWithin('admin.read', () =>
      send(ADMIN_LIST, { auth: 'session' }),
    )
    expect(res.status).toBe(200)
    expect(counted.d1()).toBeLessThanOrEqual(3)
    const refreshed = await lastSeen()
    expect(refreshed).not.toBe(seen)
    expect(Date.parse(refreshed ?? '')).toBeGreaterThanOrEqual(T0 + 2 * HOUR)
  })

  it('admin.read with a token', async () => {
    const { res } = await counted.expectWithin('admin.read', () =>
      send(ADMIN_LIST, { auth: 'token' }),
    )
    expect(res.status).toBe(200)
  })

  it('admin.read entry', async () => {
    const id = projectIds[0] as string
    const { res } = await counted.expectWithin('admin.read', () =>
      send(`/api/v1/collections/projects/${id}`, { auth: 'session' }),
    )
    expect(res.status).toBe(200)
  })

  it('admin.read people', async () => {
    const { res } = await counted.expectWithin('admin.read', () =>
      send(`/api/v1/admin/people?ids=${ownerId}`, { auth: 'session' }),
    )
    expect(res.status).toBe(200)
  })
})

describe('admin.dashboard', () => {
  it('admin.dashboard for the owner with the blocks filled', async () => {
    await db
      .prepare(
        "INSERT INTO f_contact (id, created_at, status, email) VALUES ('c1', ?, 'open', 'a@example.com')",
      )
      .bind(now())
      .run()
    const repo = new ContentRepo(db, config, { now })
    const id = projectIds[0] as string
    await repo.update(
      'projects',
      id,
      { locales: { en: { title: 'Changed' } }, expectedUpdatedAt: await updatedAt(id) },
      null,
    )
    await repo.requestReview('projects', id, null)
    const { res } = await counted.expectWithin('admin.dashboard', () =>
      send('/api/v1/admin/dashboard', { auth: 'session' }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      submissions: { items: unknown[] }[]
      reviews: { items: unknown[] }
      notLive: { items: unknown[] }
    }
    expect(body.submissions[0]?.items).toHaveLength(1)
    expect(body.reviews.items).toHaveLength(1)
    expect(body.notLive.items).toHaveLength(1)
  })
})

describe('export.page', () => {
  it('export.page reads one page in one call', async () => {
    for (let i = 0; i < 3; i++) {
      await db
        .prepare(
          "INSERT INTO f_contact (id, created_at, status, email) VALUES (?, ?, 'open', 'a@example.com')",
        )
        .bind(`e${i}`, now())
        .run()
    }
    const { res } = await counted.expectWithin('export.page', () =>
      send('/api/v1/forms/contact/export.csv', { auth: 'session' }),
    )
    expect(res.status).toBe(200)
    expect((await res.text()).split('\r\n')).toHaveLength(5)
  })
})

describe('api.read', () => {
  it('api.read list, anonymous', async () => {
    const { res } = await counted.expectWithin('api.read', () =>
      send('/api/v1/collections/projects?locale=vi'),
    )
    expect(res.status).toBe(200)
  })

  it('api.read item, anonymous', async () => {
    const id = projectIds[0] as string
    const { res } = await counted.expectWithin('api.read', () =>
      send(`/api/v1/collections/projects/${id}`),
    )
    expect(res.status).toBe(200)
  })
})

describe('writes', () => {
  it('admin.save worst case', async () => {
    const id = projectIds[0] as string
    const expected = await updatedAt(id)
    const { res } = await counted.expectWithin('admin.save', () =>
      send(`/api/v1/collections/projects/${id}`, {
        method: 'PATCH',
        auth: 'session',
        body: {
          expectedUpdatedAt: expected,
          data: { featured: true, tags: categoryIds, category: categoryIds[1] },
          locales: {
            en: { title: 'Project 0 edited', body: doc('Edited body') },
            vi: { title: 'Du an 0 sua', body: doc('Noi dung sua') },
          },
        },
      }),
    )
    expect(res.status).toBe(200)
  })

  it('admin.publish', async () => {
    const id = projectIds[0] as string
    const repo = new ContentRepo(db, config, { now })
    await repo.update(
      'projects',
      id,
      { locales: { en: { title: 'Project 0 v2' } }, expectedUpdatedAt: await updatedAt(id) },
      null,
    )
    const expected = await updatedAt(id)
    const { res } = await counted.expectWithin('admin.publish', () =>
      send(`/api/v1/collections/projects/${id}/publish`, {
        method: 'POST',
        auth: 'session',
        body: { locales: 'all', expectedUpdatedAt: expected },
      }),
    )
    expect(res.status).toBe(200)
    expect(counted.fetch()).toBe(1)
    // The principal, the read batch (the purge state with it) and the write batch: a purge that
    // succeeds writes nothing more.
    expect(counted.d1()).toBe(3)
  })

  for (const split of [false, true]) {
    it(`admin.publish when the purge is rate limited${split ? ', split databases' : ''}`, async () => {
      if (split) {
        await resetContent(env.DB_AUX as D1Database, config)
        app = createApp(defineConfig({ ...input, auxDatabase: true }), {
          now,
          purgeClient: counted.purgeClient,
          cache: await caches.open(`d1-budget-refused-${cacheCount}`),
        })
      }
      const id = projectIds[0] as string
      const repo = new ContentRepo(db, config, { now })
      await repo.update(
        'projects',
        id,
        { locales: { en: { title: 'Project 0 v2' } }, expectedUpdatedAt: await updatedAt(id) },
        null,
      )
      counted.purgeResults.push({ ok: false, retryable: true, status: 429, rateLimited: true })
      const { res, counts } = await counted.expectWithin('admin.publish', () =>
        send(`/api/v1/collections/projects/${id}/publish`, {
          method: 'POST',
          auth: 'session',
          body: { locales: 'all' },
        }),
      )
      expect(res.status).toBe(200)
      expect(counts.d1).toBeLessThanOrEqual(5)
      expect(counts.fetch).toBeLessThanOrEqual(1)
      const queue = (split ? env.DB_AUX : db) as D1Database
      const queued = await queue.prepare('SELECT COUNT(*) AS n FROM np_purge_queue').first()
      expect(queued?.n).toBe(2)
      const state = await db
        .prepare("SELECT backlog FROM np_purge_state WHERE id = 'zone'")
        .first<{ backlog: number }>()
      expect(state?.backlog).toBe(1)

      // The next publish only queues: no request, and no write to DB after the response.
      await repo.update(
        'projects',
        id,
        { locales: { en: { title: 'Project 0 v3' } }, expectedUpdatedAt: await updatedAt(id) },
        null,
      )
      const next = await counted.expectWithin('admin.publish', () =>
        send(`/api/v1/collections/projects/${id}/publish`, {
          method: 'POST',
          auth: 'session',
          body: { locales: 'all' },
        }),
      )
      expect(next.counts.fetch).toBe(0)
      expect(next.counts.d1).toBe(4)
    })
  }

  it('paths change in the publish batch', async () => {
    const id = projectIds[0] as string
    const repo = new ContentRepo(db, config, { now })
    await repo.update(
      'projects',
      id,
      { locales: { en: { slug: 'renamed' } }, expectedUpdatedAt: await updatedAt(id) },
      null,
    )
    // The index as a publish through the app left it.
    await db.batch([
      db
        .prepare(
          'INSERT INTO np_entry_paths (collection, entry_id, locale, path, noindex, updated_at) ' +
            "VALUES ('projects', ?, 'en', '/projects/project-0', 0, ?)",
        )
        .bind(id, now()),
    ])
    counted.reset()
    const res = await send(`/api/v1/collections/projects/${id}/publish`, {
      method: 'POST',
      auth: 'session',
      body: { locales: ['en'] },
    })
    expect(res.status).toBe(200)

    const path = await db
      .prepare("SELECT path FROM np_entry_paths WHERE entry_id = ? AND locale = 'en'")
      .bind(id)
      .first<{ path: string }>()
    expect(path?.path).toBe('/projects/renamed')
    const redirect = await db
      .prepare('SELECT to_path, code FROM np_redirects WHERE from_path = ?')
      .bind('/projects/project-0')
      .first<{ to_path: string; code: number }>()
    expect(redirect).toEqual({ to_path: '/projects/renamed', code: 301 })

    const log = counted.log()
    const write = log.findIndex(
      (c) => c.binding === 'd1' && c.sql.some((s) => s.startsWith('INSERT INTO np_entry_paths')),
    )
    const purge = log.findIndex((c) => c.binding === 'fetch' && c.target === 'purge')
    expect(write).toBeGreaterThanOrEqual(0)
    expect(purge).toBe(write + 1)
  })

  it('form.submit text', async () => {
    const { res } = await counted.expectWithin('form.submit', () =>
      send('/forms/contact', {
        method: 'POST',
        body: { email: 'pat@example.com' },
        ip: '198.51.100.7',
      }),
    )
    expect(res.status).toBe(201)
  })
})

describe('system.batch', () => {
  it('system.batch reindex', async () => {
    const { res } = await counted.expectWithin('system.batch', () =>
      send('/api/v1/system/reindex', {
        method: 'POST',
        auth: 'session',
        body: { collection: 'projects' },
      }),
    )
    expect(res.status).toBe(200)
  })

  it('system.batch reconcile', async () => {
    const { res } = await counted.expectWithin('system.batch', () =>
      send('/api/v1/system/paths/reconcile', {
        method: 'POST',
        auth: 'session',
        body: { collection: 'projects' },
      }),
    )
    expect(res.status).toBe(200)
  })
})

describe('after the response', () => {
  it('commits the deferred writes before any plugin hook runs', async () => {
    const seen: Record<string, unknown> = {}
    const auditRows = async () =>
      (
        await db
          .prepare("SELECT COUNT(*) AS n FROM np_audit_log WHERE action = 'form.submitted'")
          .first<{ n: number }>()
      )?.n ?? 0
    const observer = definePlugin({
      name: 'observer',
      hooks: {
        // A non-content event: its audit row is a deferred write.
        'form.submitted': async () => {
          seen.auditRows = await auditRows()
        },
        // On a request whose session was due for its sliding refresh.
        'entry.afterPublish': async () => {
          seen.lastSeen = await lastSeen()
        },
      },
    })
    app = createApp(defineConfig({ ...input, platform: 'paid', plugins: [observer] }), {
      now,
      purgeClient: counted.purgeClient,
      cache: await caches.open(`d1-budget-hooks-${cacheCount}`),
    })

    const sent = await send('/forms/contact', {
      method: 'POST',
      body: { email: 'pat@example.com' },
      ip: '198.51.100.8',
    })
    expect(sent.status).toBe(201)
    expect(seen.auditRows).toBe(1)

    const id = projectIds[0] as string
    await new ContentRepo(db, config, { now }).update(
      'projects',
      id,
      { locales: { en: { title: 'Project 0 v2' } }, expectedUpdatedAt: await updatedAt(id) },
      null,
    )
    const before = await lastSeen()
    clock += 2 * HOUR
    const published = await send(`/api/v1/collections/projects/${id}/publish`, {
      method: 'POST',
      auth: 'session',
      body: { locales: ['en'] },
    })
    expect(published.status).toBe(200)
    expect(seen.lastSeen).not.toBe(before)
    expect(seen.lastSeen).toBe(await lastSeen())
  })
})

describe('auth', () => {
  const EDITOR = 'editor@example.test'
  const PASSWORD = 'correct horse battery'

  /** An editor with a password, and a session of theirs (`session` is replaced). */
  async function editorSession(): Promise<string> {
    const users = new UserStore(db, config.auth, now)
    const credential = await testCredential(PASSWORD)
    const id = (await users.create({ email: EDITOR, roles: ['editor'], credential })).id
    session = (await new SessionStore(db, config.auth, now).create(id)).token
    return id
  }

  it('auth.salt on a fresh isolate, then warm, for known and unknown emails', async () => {
    await editorSession()
    resetSiteSecretCache()
    const first = await counted.expectWithin('auth.salt', () =>
      send('/api/v1/auth/salt', { method: 'POST', body: { email: 'nobody@example.test' } }),
    )
    expect(first.res.status).toBe(200)
    expect(first.counts.d1).toBe(1)
    for (const email of [EDITOR, 'nobody@example.test', 'not an email']) {
      const { res, counts } = await counted.expectWithin('auth.salt', () =>
        send('/api/v1/auth/salt', { method: 'POST', body: { email } }),
      )
      expect(res.status).toBe(200)
      expect(counts.d1).toBe(1)
    }
  })

  it('auth.login', async () => {
    await editorSession()
    const key = await testKey(PASSWORD)
    const { res } = await counted.expectWithin('auth.login', () =>
      send('/api/v1/auth/login', { method: 'POST', body: { email: EDITOR, key } }),
    )
    expect(res.status).toBe(200)
  })

  it('auth.login with a pepper upgrade', async () => {
    await editorSession()
    const key = await testKey(PASSWORD)
    counted.env.NILPRESS_PASSWORD_PEPPER = 'a-pepper'
    const { res } = await counted.expectWithin('auth.login', () =>
      send('/api/v1/auth/login', { method: 'POST', body: { email: EDITOR, key } }),
    )
    expect(res.status).toBe(200)
    const row = await db
      .prepare('SELECT password_hash FROM np_users WHERE email = ?')
      .bind(EDITOR)
      .first<{ password_hash: string }>()
    expect(row?.password_hash).toMatch(/^pbkdf2c-sha256-p\$/)
  })

  it('auth.login failing, for a known and an unknown email', async () => {
    await editorSession()
    const key = await testKey('wrong password here')
    for (const email of [EDITOR, 'nobody@example.test']) {
      const { res } = await counted.expectWithin('auth.login', () =>
        send('/api/v1/auth/login', { method: 'POST', body: { email, key } }),
      )
      expect(res.status).toBe(401)
    }
  })

  it('auth.reauth password change', async () => {
    await editorSession()
    const body = {
      currentKey: await testKey(PASSWORD),
      newSalt: TEST_SALT,
      newKey: await testKey('a brand new password'),
    }
    const { res } = await counted.expectWithin('auth.reauth', () =>
      send('/api/v1/auth/password', { method: 'POST', auth: 'session', body }),
    )
    expect(res.status).toBe(204)
  })

  it('auth.reauth token create', async () => {
    await editorSession()
    const currentKey = await testKey(PASSWORD)
    const { res } = await counted.expectWithin('auth.reauth', () =>
      send('/api/v1/auth/tokens', {
        method: 'POST',
        auth: 'session',
        body: { name: 'ci', permissions: [], currentKey },
      }),
    )
    expect(res.status).toBe(201)
  })

  it('auth.login and auth.reauth with a separate aux database', async () => {
    await resetContent(env.DB_AUX as D1Database, config)
    app = createApp(defineConfig({ ...input, auxDatabase: true }), {
      now,
      purgeClient: counted.purgeClient,
      cache: await caches.open(`d1-budget-aux-${cacheCount}`),
    })
    await editorSession()
    const key = await testKey(PASSWORD)
    const signedIn = await counted.expectWithin('auth.login', () =>
      send('/api/v1/auth/login', { method: 'POST', body: { email: EDITOR, key } }),
    )
    expect(signedIn.res.status).toBe(200)
    const token = await counted.expectWithin('auth.reauth', () =>
      send('/api/v1/auth/tokens', {
        method: 'POST',
        auth: 'session',
        body: { name: 'ci', permissions: [], currentKey: key },
      }),
    )
    expect(token.res.status).toBe(201)
    const body = { currentKey: key, newSalt: TEST_SALT, newKey: await testKey('a new password') }
    const changed = await counted.expectWithin('auth.reauth', () =>
      send('/api/v1/auth/password', { method: 'POST', auth: 'session', body }),
    )
    expect(changed.res.status).toBe(204)
    expect(await env.DB_AUX?.prepare('SELECT key FROM np_login_attempts').all()).toMatchObject({
      results: [{ key: 'ip:unknown' }],
    })
  })
})

describe('pages', () => {
  it('page.static', async () => {
    const { res } = await counted.expectWithin('page.static', () => send('/'))
    expect(res.status).toBe(200)
    expect(res.headers.get('x-nilpress-cache')).toBe('MISS')
  })

  it('page.item reads in one D1 batch', async () => {
    const { res, counts } = await counted.expectWithin('page.item', () =>
      send('/fr/projects/fr-project-3'),
    )
    expect(res.status).toBe(200)
    expect(counts.d1).toBe(1)
  })

  it('page.list reads in one D1 batch', async () => {
    const { res, counts } = await counted.expectWithin('page.list', () => send('/projects?page=2'))
    expect(res.status).toBe(200)
    expect(counts.d1).toBe(1)
  })

  it('a list page past the Free page cap is a 404 within page.notFound, its list unread', async () => {
    const { res } = await counted.expectWithin('page.notFound', () =>
      send(`/projects?page=${FREE_LIST_MAX_PAGE + 1}`),
    )
    expect(res.status).toBe(404)
    const sql = counted.log().flatMap((call) => (call.binding === 'd1' ? call.sql : []))
    expect(sql.filter((s) => s.includes('FROM c_projects'))).toEqual([])
  })

  it('page.search', async () => {
    const { res } = await counted.expectWithin('page.search', () => send('/search?q=oak'))
    expect(res.status).toBe(200)
  })

  it('page.notFound with a redirect row', async () => {
    await db
      .prepare(
        "INSERT INTO np_redirects (from_path, to_path, code, created_at, source) VALUES ('/old-page', '/projects/project-1', 301, ?, 'manual')",
      )
      .bind(now())
      .run()
    const { res } = await counted.expectWithin('page.notFound', () => send('/old-page'))
    expect(res.status).toBe(301)
  })

  it('page.notFound without one', async () => {
    const { res } = await counted.expectWithin('page.notFound', () => send('/no-such-page'))
    expect(res.status).toBe(404)
  })

  it('page.hit', async () => {
    expect((await send('/projects/project-3')).headers.get('x-nilpress-cache')).toBe('MISS')
    const { res } = await counted.expectWithin('page.hit', () => send('/projects/project-3'))
    expect(res.headers.get('x-nilpress-cache')).toBe('HIT')
    expect(counted.d1()).toBe(0)
  })
})

describe('crawl and media', () => {
  it('crawl.sitemap', async () => {
    const at = now()
    const rows = Array.from({ length: 1_000 }, (_, i) =>
      db
        .prepare(
          'INSERT INTO np_entry_paths (collection, entry_id, locale, path, noindex, updated_at) ' +
            "VALUES ('projects', ?, 'en', ?, 0, ?)",
        )
        .bind(`bulk${i}`, `/projects/bulk-${i}`, at),
    )
    await db.batch(rows)
    const { res } = await counted.expectWithin('crawl.sitemap', () =>
      send('/sitemap-projects-en-1.xml'),
    )
    expect(res.status).toBe(200)
  })

  it('crawl.feed', async () => {
    const { res } = await counted.expectWithin('crawl.feed', () => send('/feed.xml'))
    expect(res.status).toBe(200)
  })

  it('media.serve', async () => {
    const id = await insertImage()
    await env.MEDIA?.put(`media/${id}/w800.webp`, new Uint8Array(10))
    const { res } = await counted.expectWithin('media.serve', () => send(`/media/${id}/w800.webp`))
    expect(res.status).toBe(200)
  })
})

describe('media uploads', () => {
  const webp = (size: number) => {
    const bytes = new Uint8Array(size)
    bytes.set(new TextEncoder().encode('RIFF'), 0)
    bytes.set(new TextEncoder().encode('WEBPVP8 '), 8)
    return bytes
  }
  const image = {
    kind: 'image',
    width: 960,
    height: 480,
    filename: 'photo.webp',
    alt: { en: 'A kitchen' },
    variants: [
      { width: 480, size: 500 },
      { width: 960, size: 2000 },
    ],
  }
  type Ticket = { id: string; ticket: string; files: { name: string; url: string }[] }

  /** A raw-body PUT of one file, with the session cookie (which the route never reads). */
  async function putFile(url: string, ticket: string, bytes: Uint8Array): Promise<Response> {
    const ctx = createExecutionContext()
    const res = await app.request(
      `${SITE}${url}`,
      {
        method: 'PUT',
        headers: {
          'x-nilpress-ticket': ticket,
          'content-length': String(bytes.byteLength),
          cookie: `${SESSION_COOKIE}=${session}`,
        },
        body: bytes as BodyInit,
      },
      counted.env,
      ctx,
    )
    await res.arrayBuffer()
    await waitOnExecutionContext(ctx)
    return res
  }

  for (const cold of [true, false]) {
    const isolate = cold ? 'on a fresh isolate' : 'warm'
    it(`media.ticket, media.put and media.complete ${isolate}`, async () => {
      if (cold) resetSiteSecretCache()
      const ticket = await counted.expectWithin('media.ticket', () =>
        send('/api/v1/media/uploads', { method: 'POST', auth: 'session', body: image }),
      )
      expect(ticket.res.status).toBe(201)
      const t = (await ticket.res.json()) as Ticket
      for (const [i, size] of [500, 2000].entries()) {
        if (cold) resetSiteSecretCache()
        const put = await counted.expectWithin('media.put', () =>
          putFile(t.files[i]?.url as string, t.ticket, webp(size)),
        )
        expect(put.res.status).toBe(204)
        expect(put.counts).toMatchObject({ d1: 1, r2: 1, fetch: 0 })
      }
      if (cold) resetSiteSecretCache()
      const done = await counted.expectWithin('media.complete', () =>
        send(`/api/v1/media/uploads/${t.id}/complete`, {
          method: 'POST',
          auth: 'session',
          body: { ticket: t.ticket },
        }),
      )
      expect(done.res.status).toBe(201)
      expect(done.counts.r2).toBe(1)
    })
  }
})

describe('form uploads', () => {
  const jpeg = (size: number) => {
    const bytes = new Uint8Array(size)
    bytes.set([0xff, 0xd8, 0xff, 0xe0])
    return bytes
  }
  type FormTicket = { ticket: string; submissionId: string; files: { url: string }[] }

  /** A raw-body PUT of one file, with the session cookie (which the route never reads). */
  async function putFile(url: string, ticket: string, bytes: Uint8Array): Promise<Response> {
    const ctx = createExecutionContext()
    const res = await app.request(
      `${SITE}${url}`,
      {
        method: 'PUT',
        headers: {
          'x-nilpress-ticket': ticket,
          'content-length': String(bytes.byteLength),
          cookie: `${SESSION_COOKIE}=${session}`,
        },
        body: bytes as BodyInit,
      },
      counted.env,
      ctx,
    )
    await res.arrayBuffer()
    await waitOnExecutionContext(ctx)
    return res
  }

  it('form.ticket and form.submit with a session cookie (due for refresh) resolve no principal', async () => {
    resetSiteSecretCache()
    counted = countedEnv({ ...env, TURNSTILE_SECRET_KEY: 'secret', TURNSTILE_SITE_KEY: 'site' })
    clock += 2 * HOUR
    const before = await lastSeen()
    const files = [{ field: 'photos', filename: 'a.jpg', size: 500 }]
    const ticket = await counted.expectWithin('form.ticket', () =>
      send('/forms/quote/uploads', {
        method: 'POST',
        auth: 'session',
        body: { files, turnstileToken: 'token' },
        ip: '198.51.100.10',
      }),
    )
    expect(ticket.res.status).toBe(201)
    expect(ticket.counts.d1).toBe(3)
    const t = (await ticket.res.json()) as FormTicket
    expect((await putFile(t.files[0]?.url as string, t.ticket, jpeg(500))).status).toBe(204)
    resetSiteSecretCache()
    const sent = await counted.expectWithin('form.submit', () =>
      send('/forms/quote', {
        method: 'POST',
        auth: 'session',
        body: { name: 'Pat', _attachments: t.ticket },
        ip: '198.51.100.10',
      }),
    )
    expect(sent.res.status).toBe(201)
    expect(sent.counts.d1).toBe(3)
    const text = await counted.expectWithin('form.submit', () =>
      send('/forms/contact', {
        method: 'POST',
        auth: 'session',
        body: { email: 'pat@example.com' },
        ip: '198.51.100.10',
      }),
    )
    expect(text.res.status).toBe(201)
    // No session read, and so no sliding refresh either.
    expect(
      counted.log().some((c) => c.binding === 'd1' && c.sql.some((q) => q.includes('np_sessions'))),
    ).toBe(false)
    expect(await lastSeen()).toBe(before)
    // The CSRF guard still applies to them.
    const ctx = createExecutionContext()
    const crossSite = await app.request(
      `${SITE}/forms/contact`,
      {
        method: 'POST',
        headers: {
          origin: 'https://evil.example',
          cookie: `${SESSION_COOKIE}=${session}`,
          'content-type': 'application/json',
          'content-length': '2',
        },
        body: '{}',
      },
      counted.env,
      ctx,
    )
    await waitOnExecutionContext(ctx)
    expect(crossSite.status).toBe(403)
  })

  for (const aux of [false, true]) {
    for (const cold of [true, false]) {
      const where = `${aux ? 'with a separate aux database' : 'in one database'}, ${cold ? 'on a fresh isolate' : 'warm'}`
      it(`form.ticket, form.put and form.submit (with attachments) ${where}`, async () => {
        if (aux) await resetContent(env.DB_AUX as D1Database, config)
        app = createApp(defineConfig({ ...input, auxDatabase: aux }), {
          now,
          purgeClient: counted.purgeClient,
          cache: await caches.open(`d1-budget-forms-${cacheCount}`),
        })
        counted = countedEnv({ ...env, TURNSTILE_SECRET_KEY: 'secret', TURNSTILE_SITE_KEY: 'site' })
        if (!cold) await siteSecret(counted.env.DB)
        if (cold) resetSiteSecretCache()
        const files = [500, 2000].map((size, i) => ({
          field: 'photos',
          filename: `${i}.jpg`,
          size,
        }))
        const ticket = await counted.expectWithin('form.ticket', () =>
          send('/forms/quote/uploads', {
            method: 'POST',
            body: { files, turnstileToken: 'token' },
            ip: '198.51.100.9',
          }),
        )
        expect(ticket.res.status).toBe(201)
        expect(ticket.counts.fetch).toBe(1)
        const t = (await ticket.res.json()) as FormTicket
        for (const [i, { size }] of files.entries()) {
          if (cold) resetSiteSecretCache()
          const put = await counted.expectWithin('form.put', () =>
            putFile(t.files[i]?.url as string, t.ticket, jpeg(size)),
          )
          expect(put.res.status).toBe(204)
          expect(put.counts).toMatchObject({ d1: 1, r2: 1, fetch: 0 })
        }
        if (cold) resetSiteSecretCache()
        const sent = await counted.expectWithin('form.submit', () =>
          send('/forms/quote', {
            method: 'POST',
            body: { name: 'Pat', _attachments: t.ticket },
            ip: '198.51.100.9',
          }),
        )
        expect(sent.res.status).toBe(201)
        expect(sent.counts.r2).toBe(1)
        // Turnstile was checked once, for the ticket.
        expect(sent.counts.fetch).toBe(0)
      })
    }
  }
})

describe('cron.tick', () => {
  it('cron.tick purge flush', async () => {
    const tags = Array.from({ length: 20 }, (_, i) => `example.test:e:projects:${i}`)
    await db
      .prepare(
        'INSERT INTO np_purge_queue (tag, enqueued_at, attempts) SELECT value, ?, 1 FROM json_each(?)',
      )
      .bind(now(), JSON.stringify(tags))
      .run()
    const at = '2026-11-28T03:05:00.000Z'
    const handler = createScheduledHandler(input, {
      now: () => at,
      purgeClient: counted.purgeClient,
    })
    const counts = await counted.expectTickWithin(async () => {
      const ctx = createExecutionContext()
      await handler(createScheduledController({ scheduledTime: Date.parse(at) }), counted.env, ctx)
      await waitOnExecutionContext(ctx)
    })
    expect(counts.fetch).toBe(1)
  })
})

// Keep this last: it reads what the tests above have run.
describe('coverage', () => {
  it('covers every endpoint class', () => {
    expect([...exercisedClasses()].sort()).toEqual(ENDPOINT_CLASSES.map((c) => c.id).sort())
  })
})
