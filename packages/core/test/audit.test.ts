import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { AuditStore, auditRowFor, pruneAuditLog } from '../src/audit/audit'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE } from '../src/auth/sessions'
import { UserStore } from '../src/auth/users'
import { defineConfig } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { definePlugin } from '../src/plugins/define'
import { testCredential } from './helpers/credentials'
import { applySchema, resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'
const AUTH = '/api/v1/auth'
const PASSWORD = 'correct-horse-battery'
/** Users here have `PASSWORD`, stored with `TEST_SALT`; `KEY` is what a client derives. */
const CREDENTIAL = await testCredential(PASSWORD)
const KEY = CREDENTIAL.key
const MARKER = 'zz-secret-marker-9137'

const emitter = definePlugin({
  name: 'emitter',
  routes(app) {
    app.post('/form', (c) => {
      c.get('emit')({
        type: 'form.submitted',
        form: 'contact',
        id: 'sub1',
        data: { message: MARKER },
        meta: { path: null, country: null },
        attachments: [],
      })
      return c.json({ ok: true })
    })
    app.post('/media', (c) => {
      c.get('emit')({ type: 'media.uploaded', id: 'm1', actor: 'u1' })
      c.get('emit')({ type: 'media.deleted', id: 'm2', actor: 'u1', force: true })
      return c.json({ ok: true })
    })
  },
})

const input = defineConfig({
  ...testConfig,
  plugins: [emitter],
})
const cfg = resolveConfig(input)
const now = () => new Date().toISOString()
const app = createApp(input, { now })

// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any; headers: Headers }
type Req = { method?: string; cookie?: string; body?: unknown }

async function send(path: string, req: Req = {}): Promise<Res> {
  const method = req.method ?? 'GET'
  const headers: Record<string, string> = {}
  if (method !== 'GET') headers.origin = SITE
  if (req.cookie !== undefined) headers.cookie = `${SESSION_COOKIE}=${req.cookie}`
  let body: string | null = null
  if (req.body !== undefined) {
    body = JSON.stringify(req.body)
    headers['content-type'] = 'application/json'
  }
  const ctx = createExecutionContext()
  const res = await app.request(path, { method, headers, body }, env, ctx)
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  return { status: res.status, body: text === '' ? null : JSON.parse(text), headers: res.headers }
}
const post = (path: string, req: Req = {}) => send(path, { method: 'POST', ...req })
const cookieOf = (res: Res) =>
  new RegExp(`^${SESSION_COOKIE}=([^;]+);`).exec(res.headers.get('set-cookie') ?? '')?.[1] as string

type Row = {
  id: string
  at: string
  actor: string | null
  action: string
  target_type: string
  target_id: string | null
  summary: string
}
async function rows(): Promise<Row[]> {
  const { results } = await env.DB.prepare('SELECT * FROM np_audit_log ORDER BY at, id').all<Row>()
  return results
}

let ownerId: string
let cookie: string
const users = () => new UserStore(env.DB, cfg.auth, now)

async function login(email: string): Promise<string> {
  return cookieOf(await post(`${AUTH}/login`, { body: { email, key: KEY } }))
}

beforeEach(async () => {
  await resetContent(env.DB, cfg)
  await new RoleStore(env.DB, now).seedBuiltins()
  ownerId = (
    await users().create({ email: 'owner@example.test', credential: CREDENTIAL, roles: ['owner'] })
  ).id
  cookie = await login('owner@example.test')
  await env.DB.exec('DELETE FROM np_audit_log')
})

afterEach(() => vi.restoreAllMocks())

describe('content writes', () => {
  const create = () =>
    post('/api/v1/collections/projects', {
      cookie,
      body: { data: {}, locales: { en: { title: 'Hello' } } },
    })

  it('writes one row for a publish, in the same batch', async () => {
    const created = await create()
    expect(created.status).toBe(201)
    const id = created.body.id
    await env.DB.exec('DELETE FROM np_audit_log')
    expect(
      (
        await post(`/api/v1/collections/projects/${id}/publish`, {
          cookie,
          body: { locales: ['en'] },
        })
      ).status,
    ).toBe(200)
    const list = await rows()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      action: 'entry.afterPublish',
      target_type: 'entry:projects',
      target_id: id,
      actor: ownerId,
    })
  })

  it('answers an error and leaves the entry unpublished when the audit insert fails', async () => {
    const id = (await create()).body.id
    await env.DB.exec('DROP TABLE np_audit_log')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await post(`/api/v1/collections/projects/${id}/publish`, {
        cookie,
        body: { locales: ['en'] },
      })
      // A missing table reads as a database behind the config.
      expect(res.status).toBe(503)
      expect(logged).toHaveBeenCalledTimes(1)
    } finally {
      logged.mockRestore()
      await applySchema(env.DB, cfg)
    }
    const live = await env.DB.prepare('SELECT count(*) AS n FROM c_projects WHERE id = ?')
      .bind(id)
      .first<{ n: number }>()
    expect(live?.n).toBe(0)
  })

  it('records the touched fields of a draft save', async () => {
    const made = (await create()).body
    const id = made.id
    await env.DB.exec('DELETE FROM np_audit_log')
    const res = await send(`/api/v1/collections/projects/${id}`, {
      method: 'PATCH',
      cookie,
      body: { data: { featured: true }, expectedUpdatedAt: made.updatedAt },
    })
    expect(res.status).toBe(200)
    const list = await rows()
    expect(list).toHaveLength(1)
    expect(list[0]?.action).toBe('entry.afterSave')
    expect(JSON.parse(list[0]?.summary ?? '{}').fields).toEqual(['featured'])
  })
})

describe('flushed events', () => {
  it('records a login with its method', async () => {
    await env.DB.exec('DELETE FROM np_audit_log')
    await login('owner@example.test')
    const list = await rows()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ action: 'auth.login', target_type: 'auth', actor: ownerId })
    expect(JSON.parse(list[0]?.summary ?? '')).toEqual({ method: 'password' })
  })

  it('never stores any part of a token secret', async () => {
    const res = await post(`${AUTH}/tokens`, {
      cookie,
      body: { name: 'ci', permissions: ['projects.read'], currentKey: KEY },
    })
    expect(res.status).toBe(201)
    // The token is `np_<id>_<secret>`; the secret may itself contain `_`.
    const secret = String(res.body.token).slice(`np_${res.body.record.id}_`.length)
    expect(secret.length).toBeGreaterThan(16)
    const list = await rows()
    expect(list.map((r) => r.action)).toEqual(['token.changed'])
    const dump = JSON.stringify(list)
    for (let i = 0; i + 8 <= secret.length; i += 4)
      expect(dump).not.toContain(secret.slice(i, i + 8))
  })

  it('records media, user and redirect events', async () => {
    await post('/api/v1/plugins/emitter/media', { cookie })
    await post('/api/v1/users', {
      cookie,
      body: {
        email: 'new@example.test',
        credential: CREDENTIAL,
        currentKey: KEY,
        roles: ['editor'],
      },
    })
    await send('/api/v1/redirects/%2Fold', {
      method: 'PUT',
      cookie,
      body: { to: '/new', code: 301 },
    })
    const list = await rows()
    const by = (a: string) => list.find((r) => r.action === a)
    expect(by('media.uploaded')).toMatchObject({ target_type: 'media', target_id: 'm1' })
    expect(JSON.parse(by('media.deleted')?.summary ?? '')).toEqual({ force: true })
    expect(by('user.changed')).toMatchObject({ target_type: 'user', actor: ownerId })
    expect(by('redirect.changed')).toMatchObject({ target_type: 'redirect', target_id: '/old' })
  })

  it('stores form.submitted with an empty summary and no field values', async () => {
    expect(
      (await post('/api/v1/plugins/emitter/form', { cookie, body: { locales: ['en'] } })).status,
    ).toBe(200)
    const list = await rows()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      action: 'form.submitted',
      target_type: 'form:contact',
      target_id: 'sub1',
      actor: null,
      summary: '{}',
    })
    expect(JSON.stringify(list)).not.toContain(MARKER)
  })

  it('logs one error and still answers when the audit insert fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await env.DB.exec('DROP TABLE np_audit_log')
    try {
      const res = await post(`${AUTH}/login`, {
        body: { email: 'owner@example.test', key: KEY },
      })
      expect(res.status).toBe(200)
      expect(error).toHaveBeenCalledTimes(1)
    } finally {
      await resetContent(env.DB, cfg)
    }
  })

  it('does not audit site.pathsChanged', () => {
    expect(
      auditRowFor(
        {
          type: 'site.pathsChanged',
          collection: 'projects',
          id: 'x',
          added: [],
          updated: [],
          removed: [],
        },
        'now',
      ),
    ).toBeNull()
  })
})

describe('paging', () => {
  it('walks 120 rows with identical timestamps in 3 pages without overlap', async () => {
    const stmts = Array.from({ length: 120 }, (_, i) =>
      env.DB.prepare(
        "INSERT INTO np_audit_log (id, at, action, target_type, summary) VALUES (?, '2026-01-01T00:00:00.000Z', 'x', 'media', '{}')",
      ).bind(`id${String(i).padStart(3, '0')}`),
    )
    await env.DB.batch(stmts)
    const store = new AuditStore(env.DB)
    const seen: string[] = []
    let before: string | undefined
    let pages = 0
    do {
      const page = await store.list({ limit: 50, before })
      pages++
      seen.push(...page.items.map((i) => i.id))
      before = page.next ?? undefined
    } while (before !== undefined)
    expect(pages).toBe(3)
    expect(new Set(seen).size).toBe(120)
  })

  it('filters and validates through the API', async () => {
    await post('/api/v1/plugins/emitter/media', { cookie })
    const res = await send('/api/v1/audit?target_type=media&limit=1', { cookie })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.body.items).toHaveLength(1)
    expect(res.body.next).not.toBeNull()
    expect((await send('/api/v1/audit?limit=500', { cookie })).status).toBe(400)
  })
})

describe('GET /api/v1/audit permissions', () => {
  it('allows admin, refuses viewer and editor, 401 for anonymous', async () => {
    const mk = async (role: string) => {
      await users().create({ email: `${role}@example.test`, credential: CREDENTIAL, roles: [role] })
      return login(`${role}@example.test`)
    }
    expect((await send('/api/v1/audit', { cookie: await mk('admin') })).status).toBe(200)
    expect((await send('/api/v1/audit', { cookie: await mk('viewer') })).status).toBe(403)
    expect((await send('/api/v1/audit', { cookie: await mk('editor') })).status).toBe(403)
    expect((await send('/api/v1/audit')).status).toBe(401)
  })

  it('lists audit.view in config.permissions and defaults retention to 180 days', () => {
    expect(cfg.permissions).toContain('audit.view')
    expect(cfg.audit.retentionDays).toBe(180)
  })

  it('validates audit.retentionDays', () => {
    const bad = (n: number) => () => resolveConfig({ ...testConfig, audit: { retentionDays: n } })
    expect(bad(0)).toThrow(ConfigError)
    expect(bad(3651)).toThrow(ConfigError)
    expect(bad(1.5)).toThrow(ConfigError)
    expect(resolveConfig({ ...testConfig, audit: { retentionDays: 30 } }).audit.retentionDays).toBe(
      30,
    )
  })
})

describe('pruneAuditLog', () => {
  const at = (daysAgo: number) =>
    new Date(Date.parse('2026-06-01T00:00:00.000Z') - daysAgo * 86_400_000).toISOString()

  it('removes only rows older than the retention', async () => {
    const insert = (id: string, daysAgo: number) =>
      env.DB.prepare(
        "INSERT INTO np_audit_log (id, at, action, target_type) VALUES (?, ?, 'x', 'media')",
      ).bind(id, at(daysAgo))
    await env.DB.batch([
      insert('old1', 200),
      insert('old2', 181),
      insert('new1', 179),
      insert('new2', 1),
    ])
    expect(await pruneAuditLog(env.DB, '2026-06-01T00:00:00.000Z', 180, 500)).toEqual({
      deleted: 2,
      more: false,
    })
    expect((await rows()).map((r) => r.id).sort()).toEqual(['new1', 'new2'])
  })

  it('prunes at most the limit', async () => {
    await env.DB.prepare(
      'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200) ' +
        "INSERT INTO np_audit_log (id, at, action, target_type) SELECT 'bulk' || i, ?, 'x', 'media' FROM n",
    )
      .bind(at(400))
      .run()
    const prune = () => pruneAuditLog(env.DB, '2026-06-01T00:00:00.000Z', 180, 500)
    expect(await prune()).toEqual({ deleted: 500, more: true })
    expect(await prune()).toEqual({ deleted: 500, more: true })
    expect(await prune()).toEqual({ deleted: 200, more: false })
    expect(await prune()).toEqual({ deleted: 0, more: false })
  })

  it('rejects a retention under one day', async () => {
    await expect(pruneAuditLog(env.DB, now(), 0, 500)).rejects.toThrow(ConfigError)
  })
})
