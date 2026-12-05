import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import {
  buildCreateUserStatements,
  buildSetPasswordStatements,
  cleanupExpired,
} from '../src/auth/bootstrap'
import type { AuthProvider } from '../src/auth/provider'
import { defineConfig } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import * as core from '../src/index'
import { signIn, testCredential } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const input = defineConfig({ ...testConfig })
const cfg = resolveConfig(input)
const NOW = '2026-11-28T12:00:00.000Z'
const PAST = '2026-11-28T11:00:00.000Z'
const FUTURE = '2026-11-28T13:00:00.000Z'
const now = () => NOW
const OPTS = { now: NOW }
const JSON_POST = { 'content-type': 'application/json', origin: 'https://example.test' }

async function run(stmts: { sql: string; params: unknown[] }[]) {
  await env.DB.batch(stmts.map((s) => env.DB.prepare(s.sql).bind(...s.params)))
}

const PASSWORD = 'a-strong-password'
const OWNER = {
  email: 'owner@example.test',
  credential: await testCredential(PASSWORD),
  roles: ['owner'],
}

beforeEach(async () => {
  await resetContent(env.DB, cfg)
})

describe('buildCreateUserStatements', () => {
  it('creates a user who can log in with full permissions', async () => {
    const stmts = await buildCreateUserStatements(OWNER, OPTS)
    // Stored unpeppered: the pepper is a Worker secret the CLI never has.
    expect(JSON.stringify(stmts)).toMatch(/"pbkdf2c-sha256\$600000\$/)
    expect(JSON.stringify(stmts)).not.toContain(OWNER.credential.key)
    await run(stmts)
    const app = createApp(input, { now })
    const res = await signIn(app, env, { email: OWNER.email, password: PASSWORD })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { permissions: string[] }).permissions).toEqual(['*'])
  })

  it('fails when the email already exists', async () => {
    await run(await buildCreateUserStatements(OWNER, OPTS))
    await expect(run(await buildCreateUserStatements(OWNER, OPTS))).rejects.toThrow(/UNIQUE/)
  })

  it('leaves no role rows behind when the user insert fails outside a transaction', async () => {
    await run(await buildCreateUserStatements({ ...OWNER, roles: ['editor'] }, OPTS))
    // Run one by one, as a client without a transaction would: the user insert fails.
    let failures = 0
    for (const s of await buildCreateUserStatements(OWNER, OPTS)) {
      await env.DB.prepare(s.sql)
        .bind(...s.params)
        .run()
        .catch(() => failures++)
    }
    expect(failures).toBe(1)
    const roles = await env.DB.prepare(
      'SELECT u.email, ur.role_id FROM np_user_roles ur LEFT JOIN np_users u ON u.id = ur.user_id',
    ).all()
    // No dangling row, and the existing account gains nothing.
    expect(roles.results).toEqual([{ email: OWNER.email, role_id: 'editor' }])
  })

  it('does not overwrite an edited built-in role', async () => {
    await run(await buildCreateUserStatements(OWNER, OPTS))
    await env.DB.prepare("UPDATE np_roles SET name = 'Boss' WHERE id = 'admin'").run()
    await run(await buildCreateUserStatements({ ...OWNER, email: 'b@example.test' }, OPTS))
    const row = await env.DB.prepare("SELECT name FROM np_roles WHERE id = 'admin'").first()
    expect(row).toEqual({ name: 'Boss' })
  })

  it.each([
    ['bad email', { ...OWNER, email: 'nope' }],
    ['malformed key', { ...OWNER, credential: { ...OWNER.credential, key: 'short' } }],
    ['unknown role', { ...OWNER, roles: ['custom'] }],
  ])('throws on %s', async (_label, bad) => {
    await expect(buildCreateUserStatements(bad, OPTS)).rejects.toThrow(/Invalid user/)
  })
})

describe('buildSetPasswordStatements', () => {
  const login = (app: ReturnType<typeof createApp>, password: string) =>
    signIn(app, env, { email: OWNER.email, password })

  it('sets the password, ends the sessions and keeps tokens and passkeys', async () => {
    await run(await buildCreateUserStatements(OWNER, OPTS))
    const userId = (await env.DB.prepare('SELECT id FROM np_users').first<{ id: string }>())?.id
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO np_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, absolute_expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).bind('live', userId, PAST, PAST, FUTURE, FUTURE),
      env.DB.prepare(
        'INSERT INTO np_api_tokens (id, user_id, name, secret_hash, permissions, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)',
      ).bind('t1', userId, 'ci', 'h', '[]', PAST),
    ])
    const credential = await testCredential('another-strong-one', 'YW5vdGhlci1zYWx0LTE2Yg')
    await run(await buildSetPasswordStatements({ email: 'Owner@Example.test', credential }, OPTS))
    const after = await env.DB.prepare('SELECT password_hash h FROM np_users').first<{
      h: string
    }>()
    expect(after?.h.split('$').slice(0, 3)).toEqual([
      'pbkdf2c-sha256',
      '600000',
      'YW5vdGhlci1zYWx0LTE2Yg',
    ])
    const app = createApp(input, { now })
    expect((await login(app, 'another-strong-one')).status).toBe(200)
    expect((await login(app, PASSWORD)).status).toBe(401)
    const sessions = await env.DB.prepare(
      "SELECT token_hash FROM np_sessions WHERE token_hash = 'live'",
    ).all()
    expect(sessions.results).toEqual([])
    const tokens = await env.DB.prepare('SELECT id FROM np_api_tokens').all()
    expect(tokens.results).toEqual([{ id: 't1' }])
  })

  it.each([
    ['bad email', { email: 'nope', credential: OWNER.credential }],
    ['malformed salt', { email: OWNER.email, credential: { ...OWNER.credential, salt: '' } }],
  ])('throws on %s', async (_label, bad) => {
    await expect(buildSetPasswordStatements(bad, OPTS)).rejects.toThrow(/Invalid user/)
  })
})

describe('cleanupExpired', () => {
  it('removes only expired rows', async () => {
    await run(await buildCreateUserStatements(OWNER, OPTS))
    const userId = (await env.DB.prepare('SELECT id FROM np_users').first<{ id: string }>())?.id
    const session = (hash: string, exp: string, abs: string) =>
      env.DB.prepare(
        'INSERT INTO np_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, absolute_expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).bind(hash, userId, PAST, PAST, exp, abs)
    const challenge = (id: string, exp: string) =>
      env.DB.prepare(
        'INSERT INTO np_webauthn_challenges (challenge, kind, user_id, expires_at) VALUES (?, ?, NULL, ?)',
      ).bind(id, 'login', exp)
    const attempt = (key: string, start: string, locked: string | null) =>
      env.DB.prepare(
        'INSERT INTO np_login_attempts (key, failures, window_start, locked_until) VALUES (?, 3, ?, ?)',
      ).bind(key, start, locked)
    const old = '2026-11-28T11:30:00.000Z'
    await env.DB.batch([
      session('idle', PAST, FUTURE),
      session('abs', FUTURE, PAST),
      session('live', FUTURE, FUTURE),
      challenge('old', PAST),
      challenge('live', FUTURE),
      attempt('spent', old, null),
      attempt('spent-lock', old, PAST),
      attempt('locked', old, FUTURE),
      attempt('recent', '2026-11-28T11:55:00.000Z', null),
    ])
    expect(await cleanupExpired({ main: env.DB, aux: env.DB }, NOW, 500)).toEqual({
      deleted: 5,
      more: false,
    })
    const keys = await env.DB.prepare('SELECT key FROM np_login_attempts ORDER BY key').all()
    expect(keys.results).toEqual([{ key: 'locked' }, { key: 'recent' }])
    const live = await env.DB.prepare('SELECT token_hash FROM np_sessions').all()
    expect(live.results).toEqual([{ token_hash: 'live' }])
  })
})

describe('auth providers', () => {
  it('lets a provider start a session', async () => {
    await run(await buildCreateUserStatements(OWNER, OPTS))
    const userId = (await env.DB.prepare('SELECT id FROM np_users').first<{ id: string }>())?.id
    const demo: AuthProvider = {
      name: 'demo',
      routes(app, ctx) {
        app.post('/start', (c) => ctx.startSession(c, userId as string))
      },
    }
    const app = createApp(input, { now, authProviders: [demo] })
    const res = await app.request(
      '/api/v1/auth/demo/start',
      { method: 'POST', headers: JSON_POST },
      env,
    )
    expect(res.status).toBe(200)
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] as string
    const me = await app.request('/api/v1/auth/me', { headers: { cookie } }, env)
    expect(me.status).toBe(200)
  })

  it.each(['salt', 'login', 'logout', 'me', 'password', 'tokens', 'passkeys'])(
    'rejects the reserved name %s',
    (name) => {
      expect(() => createApp(input, { authProviders: [{ name, routes() {} }] })).toThrow(
        ConfigError,
      )
    },
  )

  it.each([
    ['foreign', 'https://evil.test'],
    ['missing', null],
  ])('applies the CSRF guard to provider routes: %s Origin', async (_label, origin) => {
    let called = false
    const demo: AuthProvider = {
      name: 'demo',
      routes(app) {
        app.post('/start', (c) => {
          called = true
          return c.body(null, 204)
        })
      },
    }
    const app = createApp(input, { now, authProviders: [demo] })
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (origin !== null) headers.origin = origin
    const res = await app.request('/api/v1/auth/demo/start', { method: 'POST', headers }, env)
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('csrf_failed')
    expect(called).toBe(false)
  })

  it.each([
    ['an invalid name', ['Bad_Name']],
    ['a duplicate name', ['demo', 'demo']],
  ])('rejects %s', (_label, names) => {
    const authProviders = names.map((name) => ({ name, routes() {} }))
    expect(() => createApp(input, { authProviders })).toThrow(ConfigError)
  })
})

describe('index exports', () => {
  it.each([
    'UserStore',
    'RoleStore',
    'SessionStore',
    'TokenStore',
    'PasskeyStore',
    'ChallengeStore',
    'LoginThrottle',
    'BUILTIN_ROLES',
    'deriveClientKey',
    'CLIENT_KDF',
    'checkPasswordPolicy',
    'makeVerifier',
    'checkVerifier',
    'createPrincipalResolver',
    'csrfGuard',
    'systemSchema',
    'allTablesFor',
    'buildCreateUserStatements',
    'cleanupExpired',
    'SESSION_COOKIE',
    'WebAuthnError',
  ])('exports %s', (name) => {
    expect((core as Record<string, unknown>)[name]).toBeDefined()
  })
})
