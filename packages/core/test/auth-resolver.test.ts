import { env } from 'cloudflare:test'
import type { Context } from 'hono'
import { beforeEach, describe, expect, it } from 'vitest'
import { ApiError, errorResponse } from '../src/api/errors'
import { confirmPassword } from '../src/api/reauth'
import { createApp, type NilpressAppEnv } from '../src/app'
import { sha256Hex } from '../src/auth/encoding'
import { makeVerifier } from '../src/auth/password'
import { can } from '../src/auth/principal'
import { createPrincipalResolver } from '../src/auth/resolver'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE, SessionStore } from '../src/auth/sessions'
import { TokenStore } from '../src/auth/tokens'
import { UserStore } from '../src/auth/users'
import { resolveConfig } from '../src/content/resolve'
import { TEST_SALT, testKey } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { privateConfig as testConfig } from './helpers/fixture'

const cfg = resolveConfig(testConfig)
const T0 = Date.parse('2026-11-28T00:00:00.000Z')
const DAY = 86_400_000
let clock = T0
const now = () => new Date(clock).toISOString()

const app = createApp(testConfig, { now })
const SITE = 'https://example.test'
const PROJECTS = '/api/v1/collections/projects'
const newProject = { data: {}, locales: { en: { title: 'Hello' } } }

let users: UserStore
let sessions: SessionStore
let tokens: TokenStore
let editorId: string

beforeEach(async () => {
  clock = T0
  await resetContent(env.DB, cfg)
  await new RoleStore(env.DB, now).seedBuiltins()
  users = new UserStore(env.DB, cfg.auth, now)
  sessions = new SessionStore(env.DB, cfg.auth, now)
  tokens = new TokenStore(env.DB, now)
  editorId = (await users.create({ email: 'editor@example.test', roles: ['editor'] })).id
})

type Req = { method?: string; cookie?: string; bearer?: string; origin?: string; body?: unknown }

async function send(path: string, req: Req = {}): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {}
  if (req.cookie !== undefined) headers.cookie = `${SESSION_COOKIE}=${req.cookie}`
  if (req.bearer !== undefined) headers.authorization = `Bearer ${req.bearer}`
  if (req.origin !== undefined) headers.origin = req.origin
  if (req.body !== undefined) headers['content-type'] = 'application/json'
  const body = req.body === undefined ? null : JSON.stringify(req.body)
  const res = await app.request(path, { method: req.method ?? 'GET', headers, body }, env)
  const text = await res.text()
  return { status: res.status, body: text === '' ? null : JSON.parse(text) }
}

const errorCode = (body: unknown) => (body as { error: { code: string } }).error.code

async function sessionFor(roles: string[]): Promise<string> {
  const id = (await users.create({ email: `u${roles.join('-')}@example.test`, roles })).id
  return (await sessions.create(id)).token
}

describe('TokenStore', () => {
  it('creates a token in the np_<id>_<secret> format, storing only the secret hash', async () => {
    const { token, record } = await tokens.create(editorId, {
      name: 'CI',
      permissions: ['projects.read'],
    })
    expect(token).toMatch(/^np_[0-9a-z]{12}_[A-Za-z0-9_-]{43}$/)
    expect(token.slice(3, 15)).toBe(record.id)
    expect(record).toEqual({
      id: record.id,
      name: 'CI',
      permissions: ['projects.read'],
      createdAt: now(),
      expiresAt: null,
      revokedAt: null,
    })
    const row = await env.DB.prepare('SELECT secret_hash FROM np_api_tokens').first<{
      secret_hash: string
    }>()
    expect(row?.secret_hash).toBe(await sha256Hex(token.slice(16)))
    expect(await tokens.resolve(token)).toEqual({
      userId: editorId,
      tokenId: record.id,
      permissions: ['projects.read'],
    })
    expect(await tokens.list(editorId)).toEqual([record])
  })

  it('rejects malformed, unknown and tampered tokens', async () => {
    const { token, record } = await tokens.create(editorId, { name: 'a', permissions: [] })
    const secret = token.slice(16)
    const flipped = `${secret[0] === 'A' ? 'B' : 'A'}${secret.slice(1)}`
    for (const bad of [
      'x',
      '',
      `np_${record.id}`,
      `np_${record.id}_`,
      `xx_${record.id}_${secret}`,
      `np_${record.id.toUpperCase()}_${secret}`,
      `np_${record.id}x_${secret}`,
      `np_${record.id}_${secret}A`,
      `np_${record.id}_${secret.slice(1)}`,
      `np_${record.id}_${secret}!`,
      `np_000000000000_${secret}`,
      `np_${record.id}_${flipped}`,
    ]) {
      expect(await tokens.resolve(bad), bad).toBeNull()
    }
  })

  it('rejects revoked and expired tokens', async () => {
    const revoked = await tokens.create(editorId, { name: 'a', permissions: [] })
    await tokens.revoke(editorId, revoked.record.id)
    expect(await tokens.resolve(revoked.token)).toBeNull()
    expect((await tokens.list(editorId))[0]?.revokedAt).toBe(now())

    const expiring = await tokens.create(editorId, {
      name: 'b',
      permissions: [],
      expiresAt: new Date(T0 + DAY).toISOString(),
    })
    expect(await tokens.resolve(expiring.token)).not.toBeNull()
    clock = T0 + DAY
    expect(await tokens.resolve(expiring.token)).toBeNull()
  })

  it('revokes only tokens of the given user', async () => {
    const other = (await users.create({ email: 'other@example.test', roles: [] })).id
    const { token, record } = await tokens.create(editorId, { name: 'a', permissions: [] })
    await expect(tokens.revoke(other, record.id)).rejects.toMatchObject({ code: 'not_found' })
    await expect(tokens.revoke(editorId, 'nope')).rejects.toMatchObject({ code: 'not_found' })
    expect(await tokens.resolve(token)).not.toBeNull()
    expect(await tokens.list(other)).toEqual([])
  })
})

describe('principal resolution', () => {
  it('reads a non-public collection with a session cookie whose role permits it', async () => {
    const token = await sessionFor(['viewer'])
    expect((await send(PROJECTS, { cookie: token })).status).toBe(200)
    const anon = await send(PROJECTS)
    expect(anon.status).toBe(401)
    expect(errorCode(anon.body)).toBe('unauthorized')
  })

  it('treats an unknown, expired or disabled-user session cookie as anonymous', async () => {
    const stale = await send(PROJECTS, { cookie: 'not-a-session' })
    expect(stale.status).toBe(401)
    expect(errorCode(stale.body)).toBe('unauthorized')

    const viewerId = (await users.create({ email: 'v@example.test', roles: ['viewer'] })).id
    const { token } = await sessions.create(viewerId)
    await users.update(viewerId, { disabled: true })
    expect((await send(PROJECTS, { cookie: token })).status).toBe(401)
  })

  it('limits a token to its own permissions', async () => {
    const { token } = await tokens.create(editorId, { name: 'ro', permissions: ['projects.read'] })
    expect((await send(PROJECTS, { bearer: token })).status).toBe(200)
    const create = await send(PROJECTS, { method: 'POST', bearer: token, body: newProject })
    expect(create.status).toBe(403)
    expect(errorCode(create.body)).toBe('forbidden')
  })

  it('limits a token to the current permissions of its owner', async () => {
    const { token } = await tokens.create(editorId, {
      name: 'rw',
      permissions: ['projects.read', 'projects.create', 'projects.delete'],
    })
    const create = await send(PROJECTS, { method: 'POST', bearer: token, body: newProject })
    expect(create.status).toBe(201)
    const id = (create.body as { id: string }).id
    // An editor cannot delete, so the token cannot either.
    expect((await send(`${PROJECTS}/${id}`, { method: 'DELETE', bearer: token })).status).toBe(403)

    await users.update(editorId, { roles: [] })
    const read = await send(PROJECTS, { bearer: token })
    expect(read.status).toBe(403)
    expect(errorCode(read.body)).toBe('forbidden')
  })

  it('drops a stored "<prefix>.*" token permission that a held "*.*" does not cover', async () => {
    // The owner holds '*.*' and 'forms.read' only, so 'forms.quote.read' is beyond them.
    await new RoleStore(env.DB, now).create({
      id: 'odd',
      name: 'Odd',
      permissions: ['*.*', 'forms.read'],
    })
    const id = (await users.create({ email: 'odd@example.test', roles: ['odd'] })).id
    const { token } = await tokens.create(id, {
      name: 'wide',
      permissions: ['forms.*', 'forms.read'],
    })
    const me = await send('/api/v1/auth/me', { bearer: token })
    expect(me.status).toBe(200)
    const permissions = (me.body as { permissions: string[] }).permissions
    expect(permissions).toEqual(['forms.read'])
    const principal = { kind: 'token', id, permissions: new Set(permissions) } as const
    expect(can(principal, 'forms.quote.read')).toBe(false)
  })

  it('rejects a revoked, garbage or disabled-owner Bearer token with 401', async () => {
    const { token, record } = await tokens.create(editorId, {
      name: 'a',
      permissions: ['projects.read'],
    })
    const session = await sessionFor(['viewer'])
    for (const bearer of ['x', '']) {
      const res = await send(PROJECTS, { bearer, cookie: session })
      expect(res.status).toBe(401)
      expect(errorCode(res.body)).toBe('unauthorized')
    }

    await users.update(editorId, { disabled: true })
    expect((await send(PROJECTS, { bearer: token })).status).toBe(401)
    await users.update(editorId, { disabled: false })
    expect((await send(PROJECTS, { bearer: token })).status).toBe(200)

    await tokens.revoke(editorId, record.id)
    const revoked = await send(PROJECTS, { bearer: token })
    expect(revoked.status).toBe(401)
    expect(errorCode(revoked.body)).toBe('unauthorized')
  })

  it('rejects a token of a deleted user with 401', async () => {
    const { token } = await tokens.create(editorId, { name: 'a', permissions: ['projects.read'] })
    await env.DB.prepare('DELETE FROM np_users WHERE id = ?').bind(editorId).run()
    expect((await send(PROJECTS, { bearer: token })).status).toBe(401)
  })
})

describe('CSRF guard', () => {
  it('requires a same-site Origin on a cookie-authenticated POST', async () => {
    const cookie = await sessionFor(['editor'])
    const post = (origin?: string) =>
      send(PROJECTS, {
        method: 'POST',
        cookie,
        body: newProject,
        ...(origin === undefined ? {} : { origin }),
      })
    for (const origin of ['https://evil.test', 'null', undefined]) {
      const res = await post(origin)
      expect(res.status).toBe(403)
      expect(errorCode(res.body)).toBe('csrf_failed')
    }
    expect((await post(SITE)).status).toBe(201)
    // The origin of the request URL is accepted too.
    expect((await post('http://localhost')).status).toBe(201)
  })

  it('applies to PUT, PATCH and DELETE', async () => {
    const cookie = await sessionFor(['editor'])
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const res = await send(`${PROJECTS}/x`, { method, cookie })
      expect(errorCode(res.body), method).toBe('csrf_failed')
    }
  })

  it('lets a Bearer-authenticated POST through without an Origin', async () => {
    const { token } = await tokens.create(editorId, { name: 'a', permissions: ['projects.create'] })
    const res = await send(PROJECTS, { method: 'POST', bearer: token, body: newProject })
    expect(res.status).toBe(201)
  })

  it('rejects an anonymous POST without an Origin', async () => {
    const res = await send(PROJECTS, { method: 'POST', body: newProject })
    expect(res.status).toBe(403)
    expect(errorCode(res.body)).toBe('csrf_failed')
  })

  it('never checks the Origin of a GET', async () => {
    const cookie = await sessionFor(['viewer'])
    expect((await send(PROJECTS, { cookie, origin: 'https://evil.test' })).status).toBe(200)
  })
})

describe('ApiError', () => {
  it('renders Retry-After for too_many_attempts', async () => {
    const res = errorResponse(new ApiError('too_many_attempts', 'x', { retryAfterSeconds: 900 }))
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('900')
    expect(await res.json()).toEqual({ error: { code: 'too_many_attempts', message: 'x' } })
  })

  it('maps the new auth codes to their statuses', () => {
    expect(new ApiError('invalid_credentials', 'x').status).toBe(401)
    expect(new ApiError('turnstile_required', 'x').status).toBe(403)
    expect(new ApiError('csrf_failed', 'x').status).toBe(403)
  })
})

describe('the session password a re-authentication reads', () => {
  /** A context for `token`'s session cookie on `db`, its variables in `vars`. */
  function contextFor(token: string, db: D1Database, vars: Map<string, unknown>) {
    return {
      env: { ...env, DB: db },
      req: { header: (n: string) => (n === 'cookie' ? `${SESSION_COOKIE}=${token}` : undefined) },
      get: (k: string) => (k === 'defer' ? { add: () => {} } : vars.get(k)),
      set: (k: string, v: unknown) => vars.set(k, v),
    } as unknown as Context<NilpressAppEnv>
  }

  /** `env.DB` whose session read (the batch's first result) has no `password_hash` column. */
  const withoutColumn = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          const [first, ...rest] = await target.batch<Record<string, unknown>>(stmts)
          const results = (first?.results ?? []).map(({ password_hash: _, ...row }) => row)
          return [{ ...first, results }, ...rest]
        }
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  it('is the stored password, or null without one', async () => {
    const token = await sessionFor(['editor'])
    const vars = new Map<string, unknown>()
    const principal = await createPrincipalResolver(cfg, now)(contextFor(token, env.DB, vars))
    expect(principal.kind).toBe('user')
    expect(vars.get('authMethod')).toBe('session')
    expect(vars.has('sessionPasswordHash')).toBe(true)
    expect(vars.get('sessionPasswordHash')).toBeNull()
  })

  it('stays unset when the row lacks the column, so the password is read and checked', async () => {
    const token = await sessionFor(['editor'])
    const id = (await sessions.resolve(token))?.userId as string
    const verifier = await makeVerifier(await testKey('correct horse battery'), TEST_SALT)
    await env.DB.prepare('UPDATE np_users SET password_hash = ? WHERE id = ?')
      .bind(verifier, id)
      .run()
    const vars = new Map<string, unknown>()
    const c = contextFor(token, withoutColumn, vars)
    const principal = await createPrincipalResolver(cfg, now)(c)
    vars.set('principal', principal)
    expect(vars.has('sessionPasswordHash')).toBe(false)
    // Not taken for "no password": the stored one is read, and a request without a key fails.
    await expect(confirmPassword(c, id, undefined, now)).rejects.toMatchObject({
      code: 'bad_request',
    })
  })
})
