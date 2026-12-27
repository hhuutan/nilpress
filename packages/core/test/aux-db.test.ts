import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { cleanupExpired } from '../src/auth/bootstrap'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineConfig } from '../src/content/define'
import { resolveConfig } from '../src/content/resolve'
import { text } from '../src/fields/builders'
import { defineForm } from '../src/forms/define'
import type { PurgeClient } from '../src/site/purge'
import { databasesFor, isAuxTable } from '../src/system/databases'
import { createScheduledHandler } from '../src/system/scheduled'
import { newId } from '../src/util/id'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'
const MISSING = 'auxDatabase is on but the DB_AUX binding is missing'

const contact = defineForm('contact', {
  fields: { email: text({ required: true, label: 'Email' }) },
  statuses: { open: 'Open', done: 'Done' },
})

const inputFor = (auxDatabase: boolean) =>
  defineConfig({ ...testConfig, forms: [contact], auxDatabase })
const auxInput = inputFor(true)
const mainInput = inputFor(false)
const cfg = resolveConfig(auxInput)

let t = Date.UTC(2026, 10, 28, 12)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

const OWNER: Principal = { kind: 'user', id: 'owner-1', permissions: new Set(['*']) }
/** Every purge is rate limited: the tags are queued for a retry. */
const busy: PurgeClient = { purgeTags: async () => ({ ok: false, retryable: true, status: 503 }) }

let cacheCount = 0
async function appFor(input: ReturnType<typeof inputFor>) {
  const cache = await caches.open(`aux-db-${++cacheCount}`)
  return createApp(input, {
    now,
    cache,
    purgeClient: busy,
    resolvePrincipal: async (c) => (c.req.header('x-owner') === '1' ? OWNER : ANONYMOUS),
  })
}
type App = Awaited<ReturnType<typeof appFor>>

async function call(
  app: App,
  method: string,
  path: string,
  opts: { body?: unknown; owner?: boolean; bindings?: object } = {},
) {
  const headers: Record<string, string> = {
    origin: SITE,
    accept: 'application/json',
    'cf-connecting-ip': '203.0.113.7',
  }
  if (opts.owner === true) headers['x-owner'] = '1'
  const body = opts.body === undefined ? null : JSON.stringify(opts.body)
  if (body !== null) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = String(new TextEncoder().encode(body).byteLength)
  }
  const ctx = createExecutionContext()
  const res = await app.request(
    `${SITE}${path}`,
    { method, headers, body },
    opts.bindings ?? env,
    ctx,
  )
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
  const json: any = res.headers.get('content-type')?.startsWith('application/json')
    ? JSON.parse(text)
    : null
  return { status: res.status, json, text }
}

async function count(db: D1Database, table: string): Promise<number> {
  const row = await db.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>()
  return row?.n ?? 0
}

/** Inserts an image row into the media library of the content database; returns its id. */
async function insertImage(): Promise<string> {
  const id = newId()
  const at = now()
  await env.DB.prepare(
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

/** Submits the contact form, fails a login and publishes a project with a cover image. */
async function traffic(app: App) {
  const sent = await call(app, 'POST', '/forms/contact', { body: { email: 'pat@example.com' } })
  expect(sent.status).toBe(201)
  const login = await call(app, 'POST', '/api/v1/auth/login', {
    body: { email: 'nobody@example.com', key: 'not-a-derived-key' },
  })
  expect(login.status).toBe(401)
  const cover = await insertImage()
  const created = await call(app, 'POST', '/api/v1/collections/projects', {
    owner: true,
    body: { data: { cover }, locales: { en: { title: 'Kitchen', slug: 'kitchen' } } },
  })
  expect(created.status).toBe(201)
  const id = created.json.id as string
  const published = await call(app, 'POST', `/api/v1/collections/projects/${id}/publish`, {
    owner: true,
    body: { locales: ['en'] },
  })
  expect(published.status).toBe(200)
  return id
}

beforeEach(async () => {
  // Every table in both databases, so a row in the wrong one would be seen.
  await resetContent(env.DB, cfg)
  await resetContent(env.DB_AUX, cfg)
})

describe('isAuxTable', () => {
  it('names the anonymous, high-churn tables', () => {
    for (const name of [
      'f_contact',
      'np_login_attempts',
      'np_webauthn_challenges',
      'np_purge_queue',
      'np_form_uploads_pending',
      'np_jobs',
    ]) {
      expect(isAuxTable(name)).toBe(true)
    }
    for (const name of [
      'np_audit_log',
      'np_sessions',
      'np_media_usage',
      'np_purge_failure',
      'np_counters',
      'np_counter_recounts',
      'c_projects',
    ]) {
      expect(isAuxTable(name)).toBe(false)
    }
  })
})

describe('databasesFor', () => {
  it('chooses DB_AUX only with auxDatabase', () => {
    expect(databasesFor(cfg, env)).toEqual({ main: env.DB, aux: env.DB_AUX })
    const off = databasesFor(resolveConfig(mainInput), env)
    expect(off.main).toBe(env.DB)
    expect(off.aux).toBe(env.DB)
    expect(() => databasesFor(cfg, { DB: env.DB })).toThrow(MISSING)
  })
})

describe('auxDatabase: true', () => {
  it('keeps anonymous and high-churn rows in DB_AUX', async () => {
    const app = await appFor(auxInput)
    const id = await traffic(app)

    expect(await count(env.DB_AUX, 'f_contact')).toBe(1)
    expect(await count(env.DB, 'f_contact')).toBe(0)
    expect(await count(env.DB_AUX, 'np_login_attempts')).toBeGreaterThan(0)
    expect(await count(env.DB, 'np_login_attempts')).toBe(0)
    expect(await count(env.DB_AUX, 'np_purge_queue')).toBeGreaterThan(0)
    expect(await count(env.DB, 'np_purge_queue')).toBe(0)

    const live = await env.DB.prepare('SELECT id FROM c_projects WHERE id = ?').bind(id).first()
    expect(live).not.toBeNull()
    expect(await count(env.DB_AUX, 'c_projects')).toBe(0)
    expect(await count(env.DB, 'np_audit_log')).toBeGreaterThan(0)
    expect(await count(env.DB_AUX, 'np_audit_log')).toBe(0)
    expect(await count(env.DB, 'np_media_usage')).toBe(1)
    expect(await count(env.DB_AUX, 'np_media_usage')).toBe(0)
  })

  it('reads submissions and their counts from DB_AUX', async () => {
    const app = await appFor(auxInput)
    await call(app, 'POST', '/forms/contact', { body: { email: 'pat@example.com' } })
    const list = await call(app, 'GET', '/api/v1/forms/contact/submissions', { owner: true })
    expect(list.status).toBe(200)
    expect(list.json.items).toHaveLength(1)
    const dashboard = await call(app, 'GET', '/api/v1/admin/dashboard', { owner: true })
    expect(dashboard.status).toBe(200)
    expect(dashboard.json.submissions).toEqual([
      expect.objectContaining({ form: 'contact', total: 1 }),
    ])
    const cache = await call(app, 'GET', '/api/v1/system/cache', { owner: true })
    expect(cache.json.queued).toBe(await count(env.DB_AUX, 'np_purge_queue'))
  })

  it('fails every request without a DB_AUX binding, and logs it', async () => {
    const app = await appFor(auxInput)
    const { DB_AUX: _aux, ...bindings } = env
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const path of ['/', '/api/v1/collections/projects']) {
        const r = await call(app, 'GET', path, { bindings })
        expect(r.status).toBe(500)
        expect(r.json.error.message).toBe(MISSING)
      }
      expect(errors.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringMatching(/DB_AUX binding is missing.*GET \/ /),
        expect.stringMatching(/DB_AUX binding is missing.*GET \/api\/v1\/collections\/projects /),
      ])
    } finally {
      errors.mockRestore()
    }
  })

  it('cleanupExpired empties expired rows in both databases', async () => {
    await seedExpired()
    const removed = await cleanupExpired(
      { main: env.DB, aux: env.DB_AUX },
      '2026-11-28T12:00:00.000Z',
      500,
    )
    expect(removed).toEqual({ deleted: 3, more: false })
    for (const table of ['np_sessions', 'np_webauthn_challenges', 'np_login_attempts']) {
      expect(await count(env.DB, table)).toBe(0)
      expect(await count(env.DB_AUX, table)).toBe(0)
    }
  })

  it('runs the scheduled jobs against both databases', async () => {
    await seedExpired()
    await env.DB_AUX.prepare(
      "INSERT INTO np_purge_queue (tag, enqueued_at, attempts) VALUES ('example.test:all', '2026-11-28T00:00:00.000Z', 1)",
    ).run()
    const at = '2026-11-28T12:05:00.000Z'
    const handler = createScheduledHandler(auxInput, { now: () => at, purgeClient: null })
    // One job per tick: the purge flush, then the expired auth rows.
    for (let i = 0; i < 2; i++) {
      const ctx = createExecutionContext()
      await handler(createScheduledController({ scheduledTime: Date.parse(at) }), env, ctx)
      await waitOnExecutionContext(ctx)
    }
    expect(await count(env.DB_AUX, 'np_purge_queue')).toBe(0)
    // The job rows live in DB_AUX.
    expect(await count(env.DB_AUX, 'np_jobs')).toBe(2)
    expect(await count(env.DB, 'np_jobs')).toBe(0)
    expect(await count(env.DB, 'np_sessions')).toBe(0)
    expect(await count(env.DB_AUX, 'np_webauthn_challenges')).toBe(0)
    expect(await count(env.DB_AUX, 'np_login_attempts')).toBe(0)
  })
})

/** An expired session in DB, an expired challenge and a spent login attempt in DB_AUX. */
async function seedExpired() {
  const old = '2026-11-01T00:00:00.000Z'
  await env.DB.prepare(
    'INSERT INTO np_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, absolute_expires_at) ' +
      "VALUES ('s1', 'u1', ?1, ?1, ?1, ?1)",
  )
    .bind(old)
    .run()
  await env.DB_AUX.batch([
    env.DB_AUX.prepare(
      "INSERT INTO np_webauthn_challenges (challenge, user_id, kind, expires_at) VALUES ('c1', NULL, 'login', ?)",
    ).bind(old),
    env.DB_AUX.prepare(
      "INSERT INTO np_login_attempts (key, failures, window_start, locked_until) VALUES ('ip:x', 3, ?, NULL)",
    ).bind(old),
  ])
}

describe('auxDatabase: false', () => {
  it('keeps every row in DB', async () => {
    const app = await appFor(mainInput)
    await traffic(app)
    for (const table of ['f_contact', 'np_login_attempts', 'np_purge_queue', 'np_audit_log']) {
      expect(await count(env.DB, table)).toBeGreaterThan(0)
      expect(await count(env.DB_AUX, table)).toBe(0)
    }
    await seedExpired()
    // Without DB_AUX, both halves of the cleanup run in DB.
    await env.DB_AUX.prepare('DELETE FROM np_webauthn_challenges').run()
    await env.DB_AUX.prepare('DELETE FROM np_login_attempts').run()
    await env.DB.prepare(
      "INSERT INTO np_webauthn_challenges (challenge, user_id, kind, expires_at) VALUES ('c2', NULL, 'login', '2026-11-01T00:00:00.000Z')",
    ).run()
    const removed = await cleanupExpired(
      { main: env.DB, aux: env.DB },
      '2026-11-28T12:00:00.000Z',
      500,
    )
    expect(removed.deleted).toBe(2)
    expect(await count(env.DB, 'np_webauthn_challenges')).toBe(0)
  })

  it('works without a DB_AUX binding', async () => {
    const app = await appFor(mainInput)
    const { DB_AUX: _aux, ...bindings } = env
    const r = await call(app, 'GET', '/api/v1/collections/projects', { bindings })
    expect(r.status).toBe(200)
  })
})
