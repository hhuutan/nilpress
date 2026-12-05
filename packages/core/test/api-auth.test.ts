import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { b64urlDecode } from '../src/auth/encoding'
import { DUMMY_VERIFIER } from '../src/auth/password'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE, SessionStore } from '../src/auth/sessions'
import { TokenStore } from '../src/auth/tokens'
import { verifyTurnstile } from '../src/auth/turnstile'
import { UserStore } from '../src/auth/users'
import { defineConfig } from '../src/content/define'
import { resolveConfig } from '../src/content/resolve'
import { TEST_SALT, testCredential, testKey } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const input = defineConfig({ ...testConfig })
const cfg = resolveConfig(input)
const T0 = Date.parse('2026-11-28T00:00:00.000Z')
const DAY = 86_400_000
let clock = T0
const now = () => new Date(clock).toISOString()

const turnstile = vi.fn<typeof verifyTurnstile>()
const app = createApp(input, { now, verifyTurnstile: turnstile })
const SITE = 'https://example.test'
const AUTH = '/api/v1/auth'
const PROJECTS = '/api/v1/collections/projects'
const PASSWORD = 'correct-horse-battery'
/** The users here are stored with `TEST_SALT`: these are the keys a client derives with it. */
const KEY = await testKey(PASSWORD)
const WRONG_KEY = await testKey('wrong-password-123')
const CREDENTIAL = await testCredential(PASSWORD)
const EMAIL = 'editor@example.test'
const WITH_TURNSTILE = { ...env, TURNSTILE_SECRET_KEY: 'test' }
const IP_A = '198.51.100.1'
const IP_B = '203.0.113.2'

let users: UserStore
let editorId: string

beforeEach(async () => {
  clock = T0
  turnstile.mockReset()
  await resetContent(env.DB, cfg)
  await new RoleStore(env.DB, now).seedBuiltins()
  users = new UserStore(env.DB, cfg.auth, now)
  editorId = (await users.create({ email: EMAIL, credential: CREDENTIAL, roles: ['editor'] })).id
})

afterEach(() => {
  vi.restoreAllMocks()
})

type Req = {
  method?: string
  cookie?: string
  bearer?: string
  origin?: string | null
  body?: unknown
  raw?: string
  /** Sent as `CF-Connecting-IP`. */
  ip?: string
  bindings?: typeof env
  target?: typeof app
}
// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any; headers: Headers }

async function send(path: string, req: Req = {}): Promise<Res> {
  const method = req.method ?? 'GET'
  const headers: Record<string, string> = {}
  // A same-site Origin, as a browser sends it, on every mutating call unless told otherwise.
  const origin = req.origin === undefined ? (method === 'GET' ? null : SITE) : req.origin
  if (origin !== null) headers.origin = origin
  if (req.cookie !== undefined) headers.cookie = `${SESSION_COOKIE}=${req.cookie}`
  if (req.bearer !== undefined) headers.authorization = `Bearer ${req.bearer}`
  if (req.ip !== undefined) headers['cf-connecting-ip'] = req.ip
  let body: string | null = null
  if (req.raw !== undefined) body = req.raw
  else if (req.body !== undefined) body = JSON.stringify(req.body)
  if (body !== null) headers['content-type'] = 'application/json'
  const res = await (req.target ?? app).request(
    path,
    { method, headers, body },
    req.bindings ?? env,
  )
  const text = await res.text()
  return { status: res.status, body: text === '' ? null : JSON.parse(text), headers: res.headers }
}

/** `POST /auth/login`. A `password` in the body is sent as its key (`testKey`), as a client does. */
async function login(body: Record<string, unknown>, req: Req = {}): Promise<Res> {
  const { password, ...rest } = body
  const sent = typeof password === 'string' ? { ...rest, key: await testKey(password) } : body
  return send(`${AUTH}/login`, { method: 'POST', body: sent, ...req })
}

/** The session token from a `Set-Cookie: __Host-np_session=…` header. */
function cookieOf(res: Res): string {
  const header = res.headers.get('set-cookie') ?? ''
  const match = new RegExp(`^${SESSION_COOKIE}=([^;]+);`).exec(header)
  if (!match) throw new Error(`No session cookie in ${JSON.stringify(header)}`)
  return match[1] as string
}

async function loginCookie(email = EMAIL, password = PASSWORD): Promise<string> {
  const res = await login({ email, password })
  expect(res.status).toBe(200)
  return cookieOf(res)
}

async function fail(times: number, req: Req = {}): Promise<void> {
  for (let i = 0; i < times; i++) {
    const res = await login({ email: EMAIL, password: 'wrong-password-123' }, req)
    expect(res.status).toBe(401)
  }
}

const INVALID = { error: { code: 'invalid_credentials', message: 'Invalid email or password' } }
const WRONG_CURRENT = {
  error: { code: 'invalid_credentials', message: 'The current password is incorrect' },
}

/**
 * Makes every HMAC return the dummy verifier, so any key "verifies" against the dummy, as it
 * would for whoever knows the dummy's key.
 */
function dummyAlwaysVerifies() {
  const verifier = b64urlDecode(DUMMY_VERIFIER.split('$')[3] as string)
  return vi.spyOn(crypto.subtle, 'sign').mockImplementation(async () => verifier.slice().buffer)
}

describe('POST /auth/login', () => {
  it('starts a session that /me accepts', async () => {
    const res = await login({ email: ' Editor@Example.test ', password: PASSWORD })
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-np_session=/)
    expect(res.headers.get('set-cookie')).toContain('HttpOnly; Secure; SameSite=Lax; Path=/')
    expect(res.body.user).toEqual({
      id: editorId,
      email: EMAIL,
      name: null,
      disabled: false,
      roles: ['editor'],
      createdAt: now(),
      updatedAt: now(),
    })
    expect(res.body.permissions).toEqual(['*.create', '*.publish', '*.read', '*.update', 'media.*'])

    const me = await send(`${AUTH}/me`, { cookie: cookieOf(res) })
    expect(me.status).toBe(200)
    expect(me.body).toEqual({
      user: res.body.user,
      permissions: res.body.permissions,
      authMethod: 'session',
      hasPassword: true,
      passwordSalt: TEST_SALT,
    })
  })

  it('needs a same-site Origin', async () => {
    const res = await login({ email: EMAIL, password: PASSWORD }, { origin: null })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('csrf_failed')
  })

  it('rejects malformed bodies with 400', async () => {
    for (const req of [
      { raw: '{nope' },
      { body: [] },
      { body: { email: EMAIL } },
      { body: { email: EMAIL, password: PASSWORD } },
      { body: { email: 1, key: KEY } },
      { body: { email: EMAIL, key: 7 } },
      { body: { email: EMAIL, key: KEY, turnstileToken: 7 } },
    ]) {
      const res = await send(`${AUTH}/login`, { method: 'POST', ...req })
      expect(res.status, JSON.stringify(req)).toBe(400)
      expect(res.body.error.code).toBe('bad_request')
    }
  })

  it('answers an unknown email, a wrong password and a disabled user alike, with one HMAC each', async () => {
    const disabledId = (
      await users.create({ email: 'off@example.test', credential: CREDENTIAL, roles: ['editor'] })
    ).id
    await users.update(disabledId, { disabled: true })
    const derive = vi.spyOn(crypto.subtle, 'deriveBits')
    const hmac = vi.spyOn(crypto.subtle, 'sign')

    for (const body of [
      { email: EMAIL, password: 'wrong-password-123' },
      { email: 'nobody@example.test', password: 'wrong-password-123' },
      { email: 'off@example.test', password: PASSWORD },
    ]) {
      hmac.mockClear()
      const res = await login(body)
      expect(res.status, body.email).toBe(401)
      expect(res.body, body.email).toEqual(INVALID)
      expect(res.headers.get('set-cookie'), body.email).toBeNull()
      expect(hmac, body.email).toHaveBeenCalledTimes(1)
    }
    expect(derive).not.toHaveBeenCalled()
  })

  it('answers an oversized or malformed email alike, counting it on the IP key only', async () => {
    const hmac = vi.spyOn(crypto.subtle, 'sign')
    for (const email of [
      `${'a'.repeat(288)}@example.test`,
      `${'b'.repeat(1 << 13)}@x.test`,
      'no-at',
    ]) {
      hmac.mockClear()
      const res = await login({ email, password: 'wrong-password-123' })
      expect(res.status, email.slice(0, 20)).toBe(401)
      expect(res.body, email.slice(0, 20)).toEqual(INVALID)
      expect(hmac, email.slice(0, 20)).toHaveBeenCalledTimes(1)
    }
    const rows = await env.DB.prepare('SELECT key, failures FROM np_login_attempts').all()
    expect(rows.results).toEqual([{ key: 'ip:unknown', failures: 3 }])
  })

  it('refuses an account without a password even when the dummy verifier matches', async () => {
    await users.create({ email: 'nopw@example.test', roles: ['editor'] })
    const derive = dummyAlwaysVerifies()
    for (const email of ['nopw@example.test', 'nobody@example.test']) {
      derive.mockClear()
      const res = await login({ email, password: 'anything-at-all' })
      expect(res.status, email).toBe(401)
      expect(res.body, email).toEqual(INVALID)
      expect(res.headers.get('set-cookie'), email).toBeNull()
      expect(derive, email).toHaveBeenCalledTimes(1)
    }
    // Both attempts were counted as failures.
    const row = await env.DB.prepare('SELECT failures FROM np_login_attempts WHERE key = ?')
      .bind('ip:unknown')
      .first<{ failures: number }>()
    expect(row?.failures).toBe(2)
  })

  it('asks for Turnstile after 5 failures when a secret is configured', async () => {
    await fail(5, { bindings: WITH_TURNSTILE })
    const missing = await login({ email: EMAIL, password: PASSWORD }, { bindings: WITH_TURNSTILE })
    expect(missing.status).toBe(403)
    expect(missing.body.error.code).toBe('turnstile_required')
    expect(turnstile).not.toHaveBeenCalled()

    turnstile.mockResolvedValue(true)
    const ok = await login(
      { email: EMAIL, password: PASSWORD, turnstileToken: 'tok' },
      { bindings: WITH_TURNSTILE },
    )
    expect(ok.status).toBe(200)
    expect(turnstile).toHaveBeenCalledWith('test', 'tok', null)
  })

  it('counts a failed Turnstile check as a failure', async () => {
    await fail(5, { bindings: WITH_TURNSTILE })
    turnstile.mockResolvedValue(false)
    for (let i = 0; i < 5; i++) {
      const res = await login(
        { email: EMAIL, password: PASSWORD, turnstileToken: 'bad' },
        { bindings: WITH_TURNSTILE },
      )
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('turnstile_required')
    }
    // 5 + 5 failures lock the key.
    const locked = await login(
      { email: EMAIL, password: PASSWORD, turnstileToken: 'bad' },
      { bindings: WITH_TURNSTILE },
    )
    expect(locked.status).toBe(429)
  })

  it('asks for no Turnstile without a secret', async () => {
    await fail(5)
    expect((await login({ email: EMAIL, password: PASSWORD })).status).toBe(200)
    expect(turnstile).not.toHaveBeenCalled()
  })

  it('locks the key for 15 minutes after 10 failures, even for the right password', async () => {
    await fail(10)
    const res = await login({ email: EMAIL, password: PASSWORD })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('900')
    expect(res.body.error.code).toBe('too_many_attempts')

    // An attempt on a locked key does not extend the lock.
    clock = T0 + 10 * 60_000
    const later = await login({ email: EMAIL, password: 'wrong-password-123' })
    expect(later.status).toBe(429)
    expect(later.headers.get('retry-after')).toBe('300')
    clock = T0 + 15 * 60_000
    expect((await login({ email: EMAIL, password: PASSWORD })).status).toBe(200)
  })

  it('counts 30 concurrent attempts before checking them: at most 10 get through', async () => {
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        login({ email: EMAIL, password: 'wrong-password-123' }, { ip: IP_A }),
      ),
    )
    const statuses = results.map((r) => r.status)
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(10)
    expect(statuses.filter((s) => s !== 401).every((s) => s === 429)).toBe(true)
    for (const r of results.filter((r) => r.status === 401)) expect(r.body).toEqual(INVALID)
  })

  it('never locks the email alone: the owner still signs in from another IP', async () => {
    await fail(10, { ip: IP_A })
    const res = await login({ email: EMAIL, password: PASSWORD }, { ip: IP_B })
    expect(res.status).toBe(200)
    expect((await login({ email: EMAIL, password: PASSWORD }, { ip: IP_A })).status).toBe(429)
    expect(turnstile).not.toHaveBeenCalled()
  })

  it('asks for Turnstile from any IP after 5 failures for the email', async () => {
    await fail(5, { ip: IP_A, bindings: WITH_TURNSTILE })
    const res = await login(
      { email: EMAIL, password: PASSWORD },
      { ip: IP_B, bindings: WITH_TURNSTILE },
    )
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('turnstile_required')
  })

  it('locks the IP after 10 attempts, whatever the emails', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await login({ email: `user${i}@example.test`, password: 'x' }, { ip: IP_A })
      expect(res.status).toBe(401)
    }
    const res = await login({ email: EMAIL, password: PASSWORD }, { ip: IP_A })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('900')
    expect((await login({ email: EMAIL, password: PASSWORD }, { ip: IP_B })).status).toBe(200)
  })

  it('clears the pair and email counters on success and gives the IP its attempt back', async () => {
    await fail(3, { ip: IP_A })
    expect((await login({ email: EMAIL, password: PASSWORD }, { ip: IP_A })).status).toBe(200)
    const rows = await env.DB.prepare(
      'SELECT key, failures FROM np_login_attempts ORDER BY key',
    ).all()
    expect(rows.results).toEqual([{ key: `ip:${IP_A}`, failures: 3 }])
  })

  it('counts IPv6 addresses of one /64 on one IP counter', async () => {
    for (let i = 0; i < 10; i++) {
      const ip = `2001:db8:aa:bb::${(i + 1).toString(16)}`
      const res = await login({ email: `user${i}@example.test`, password: 'x' }, { ip })
      expect(res.status, ip).toBe(401)
    }
    const row = await env.DB.prepare('SELECT failures FROM np_login_attempts WHERE key = ?')
      .bind('ip:2001:db8:aa:bb::/64')
      .first<{ failures: number }>()
    expect(row?.failures).toBe(10)
    const same = await login({ email: EMAIL, password: PASSWORD }, { ip: '2001:db8:aa:bb:1:2:3:4' })
    expect(same.status).toBe(429)
    const other = await login({ email: EMAIL, password: PASSWORD }, { ip: '2001:db8:aa:bc::1' })
    expect(other.status).toBe(200)
  })

  it('sets the cookie to expire at the absolute session limit', async () => {
    const res = await login({ email: EMAIL, password: PASSWORD })
    expect(res.status).toBe(200)
    const expires = new Date(T0 + cfg.auth.sessionMaxDays * DAY).toUTCString()
    expect(res.headers.get('set-cookie')).toContain(`Expires=${expires}`)
  })
})

describe('per-account backoff', () => {
  let n = 0
  /** A new client address for every attempt, so only the email key is shared. */
  const freshIp = () => `10.0.${Math.floor(++n / 250)}.${n % 250}`
  const wrong = (req: Req = {}) =>
    login({ email: EMAIL, password: 'wrong-password-123' }, { ip: freshIp(), ...req })
  const right = (req: Req = {}) =>
    login({ email: EMAIL, password: PASSWORD }, { ip: freshIp(), ...req })

  it('backs off per account without Turnstile', async () => {
    for (let i = 1; i <= 11; i++) expect((await wrong()).status, `#${i}`).toBe(401)
    const early = await right()
    expect(early.status).toBe(429)
    expect(early.body.error.code).toBe('too_many_attempts')
    expect(early.headers.get('retry-after')).toBe('30')
    clock += 31_000
    expect((await right()).status).toBe(200)

    // 25 failures, waiting out every backoff: the waits double, and the 15-minute window
    // restarts the count before the 900 s cap is reached.
    const waits: number[] = []
    for (let failures = 0; failures < 25; ) {
      const res = await wrong()
      if (res.status === 429) {
        const seconds = Number(res.headers.get('retry-after'))
        waits.push(seconds)
        clock += seconds * 1000
      } else {
        expect(res.status).toBe(401)
        failures++
      }
    }
    expect(waits).toEqual([30, 60, 120, 240, 480])
    expect(Math.max(...waits)).toBeLessThanOrEqual(900)
    expect(turnstile).not.toHaveBeenCalled()
  })

  it('asks for Turnstile instead of backing off when it is configured', async () => {
    for (let i = 1; i <= 11; i++) {
      const res = await wrong({ bindings: WITH_TURNSTILE })
      expect(res.status, `#${i}`).toBe(i <= 5 ? 401 : 403)
    }
    const twelfth = await right({ bindings: WITH_TURNSTILE })
    expect(twelfth.status).toBe(403)
    expect(twelfth.body.error.code).toBe('turnstile_required')
    const row = await env.DB.prepare('SELECT locked_until FROM np_login_attempts WHERE key = ?')
      .bind(`email:${EMAIL}`)
      .first<{ locked_until: string | null }>()
    expect(row?.locked_until).toBeNull()
  })

  it('passkeys never back off', async () => {
    for (let i = 0; i < 11; i++) await wrong()
    expect((await right()).status).toBe(429)
    expect((await send(`${AUTH}/passkeys/login/options`, { method: 'POST' })).status).toBe(200)
  })
})

describe('POST /auth/logout', () => {
  it('ends the session', async () => {
    const cookie = await loginCookie()
    const res = await send(`${AUTH}/logout`, { method: 'POST', cookie })
    expect(res.status).toBe(204)
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-np_session=;.*Max-Age=0/)
    const me = await send(`${AUTH}/me`, { cookie })
    expect(me.status).toBe(401)
    expect(me.body.error.code).toBe('unauthorized')
  })

  it('answers 204 without a session', async () => {
    expect((await send(`${AUTH}/logout`, { method: 'POST' })).status).toBe(204)
  })
})

describe('GET /auth/me', () => {
  it('rejects an anonymous caller with 401', async () => {
    const res = await send(`${AUTH}/me`)
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('unauthorized')
  })

  it('reports a token principal with the token permissions', async () => {
    const { token } = await new TokenStore(env.DB, now).create(editorId, {
      name: 'ci',
      permissions: ['projects.read'],
    })
    const res = await send(`${AUTH}/me`, { bearer: token })
    expect(res.status).toBe(200)
    expect(res.body.user.id).toBe(editorId)
    expect(res.body.permissions).toEqual(['projects.read'])
    expect(res.body.authMethod).toBe('token')
  })
})

const NEW = 'a-brand-new-password'
/** A password change body: the current key, then the new password's salt and key. */
const CHANGE = { currentKey: KEY, newSalt: TEST_SALT, newKey: await testKey(NEW) }

describe('POST /auth/password', () => {
  it('changes the password and ends the other sessions only', async () => {
    const current = await loginCookie()
    const other = await loginCookie()
    const { token } = await new TokenStore(env.DB, now).create(editorId, {
      name: 'ci',
      permissions: ['projects.read'],
    })

    const res = await send(`${AUTH}/password`, {
      method: 'POST',
      cookie: current,
      body: CHANGE,
    })
    expect(res.status).toBe(204)
    expect((await send(`${AUTH}/me`, { cookie: current })).status).toBe(200)
    expect((await send(`${AUTH}/me`, { cookie: other })).status).toBe(401)
    expect((await send(`${AUTH}/me`, { bearer: token })).status).toBe(200)

    expect(await login({ email: EMAIL, password: PASSWORD })).toMatchObject({
      status: 401,
      body: INVALID,
    })
    expect((await login({ email: EMAIL, password: NEW })).status).toBe(200)
  })

  it('rejects a wrong current password with 401 and a malformed new key with 422', async () => {
    const cookie = await loginCookie()
    const wrong = await send(`${AUTH}/password`, {
      method: 'POST',
      cookie,
      body: { ...CHANGE, currentKey: WRONG_KEY },
    })
    expect(wrong.status).toBe(401)
    expect(wrong.body).toEqual(WRONG_CURRENT)

    const weak = await send(`${AUTH}/password`, {
      method: 'POST',
      cookie,
      body: { ...CHANGE, newSalt: 'short', newKey: `${KEY}AA` },
    })
    expect(weak.status).toBe(422)
    expect(weak.body.error.code).toBe('validation_failed')
    expect(weak.body.error.details).toEqual([
      { path: 'newSalt', code: 'format' },
      { path: 'newKey', code: 'format' },
    ])

    for (const body of [
      { currentKey: KEY },
      { currentKey: KEY, newPassword: NEW },
      { ...CHANGE, newKey: 7 },
    ]) {
      const malformed = await send(`${AUTH}/password`, { method: 'POST', cookie, body })
      expect(malformed.status, JSON.stringify(body)).toBe(400)
    }
    expect((await login({ email: EMAIL, password: PASSWORD })).status).toBe(200)
  })

  it('refuses to set a password for an account without one, even when the dummy verifies', async () => {
    const id = (await users.create({ email: 'nopw@example.test', roles: ['editor'] })).id
    const { token } = await new SessionStore(env.DB, cfg.auth, now).create(id)
    const derive = dummyAlwaysVerifies()
    const res = await send(`${AUTH}/password`, {
      method: 'POST',
      cookie: token,
      body: { ...CHANGE, currentKey: await testKey('anything-at-all') },
    })
    expect(res.status).toBe(401)
    expect(res.body).toEqual(WRONG_CURRENT)
    expect(derive).toHaveBeenCalledTimes(1)
    const row = await env.DB.prepare('SELECT password_hash FROM np_users WHERE id = ?')
      .bind(id)
      .first<{ password_hash: string | null }>()
    expect(row?.password_hash).toBeNull()
  })

  it('throttles the current-password check', async () => {
    const cookie = await loginCookie()
    const change = (currentKey: string) =>
      send(`${AUTH}/password`, { method: 'POST', cookie, body: { ...CHANGE, currentKey } })
    for (let i = 1; i <= 10; i++) {
      const res = await change(WRONG_KEY)
      expect(res.status, `#${i}`).toBe(401)
      expect(res.body).toEqual(WRONG_CURRENT)
    }
    const locked = await change(KEY)
    expect(locked.status).toBe(429)
    expect(locked.body.error.code).toBe('too_many_attempts')
    expect(locked.headers.get('retry-after')).toBe('900')
    // Token creation shares the key.
    const token = await send(`${AUTH}/tokens`, {
      method: 'POST',
      cookie,
      body: { name: 'ci', permissions: [], currentKey: KEY },
    })
    expect(token.status).toBe(429)

    clock = T0 + 15 * 60_000
    expect((await change(KEY)).status).toBe(204)
  })

  it('needs a session: 403 for a token, 401 for anonymous', async () => {
    const { token } = await new TokenStore(env.DB, now).create(editorId, {
      name: 'ci',
      permissions: ['projects.read'],
    })
    const body = CHANGE
    const byToken = await send(`${AUTH}/password`, { method: 'POST', bearer: token, body })
    expect(byToken.status).toBe(403)
    expect(byToken.body.error.code).toBe('forbidden')
    const anon = await send(`${AUTH}/password`, { method: 'POST', body })
    expect(anon.status).toBe(401)
    expect(anon.body.error.code).toBe('unauthorized')
  })
})

describe('/auth/tokens', () => {
  it('signs in with the __Host- cookie and creates a token with the current password', async () => {
    const res = await login({ email: EMAIL, password: PASSWORD })
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-np_session=/)
    const cookie = cookieOf(res)
    const me = await send(`${AUTH}/me`, { cookie })
    expect(me.status).toBe(200)
    expect(me.body.hasPassword).toBe(true)

    const body = { name: 'ci', permissions: ['projects.read'] }
    const create = (extra: Record<string, unknown>) =>
      send(`${AUTH}/tokens`, { method: 'POST', cookie, body: { ...body, ...extra } })
    for (const extra of [{}, { currentKey: 7 }, { currentPassword: PASSWORD }]) {
      const missing = await create(extra)
      expect(missing.status, JSON.stringify(extra)).toBe(400)
      expect(missing.body.error.code).toBe('bad_request')
    }
    const wrong = await create({ currentKey: WRONG_KEY })
    expect(wrong.status).toBe(401)
    expect(wrong.body).toEqual(WRONG_CURRENT)
    expect(await new TokenStore(env.DB, now).list(editorId)).toEqual([])
    expect((await create({ currentKey: KEY })).status).toBe(201)
  })

  it('does not ask a user without a password for one', async () => {
    const id = (await users.create({ email: 'nopw@example.test', roles: ['editor'] })).id
    const { token: cookie } = await new SessionStore(env.DB, cfg.auth, now).create(id)
    const me = await send(`${AUTH}/me`, { cookie })
    expect(me.body.hasPassword).toBe(false)
    const hmac = vi.spyOn(crypto.subtle, 'sign')
    const res = await send(`${AUTH}/tokens`, {
      method: 'POST',
      cookie,
      body: { name: 'ci', permissions: ['projects.read'] },
    })
    expect(res.status).toBe(201)
    expect(hmac).not.toHaveBeenCalled()
  })

  it('creates a token only within the caller permissions', async () => {
    const cookie = await loginCookie()
    const denied = await send(`${AUTH}/tokens`, {
      method: 'POST',
      cookie,
      body: { name: 'admin', permissions: ['users.manage'] },
    })
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('forbidden')

    const created = await send(`${AUTH}/tokens`, {
      method: 'POST',
      cookie,
      body: { name: 'ci', permissions: ['projects.read'], currentKey: KEY },
    })
    expect(created.status).toBe(201)
    const { token, record } = created.body
    expect(token).toMatch(/^np_/)
    expect(record).toEqual({
      id: record.id,
      name: 'ci',
      permissions: ['projects.read'],
      createdAt: now(),
      expiresAt: null,
      revokedAt: null,
    })
    expect((await send(PROJECTS, { bearer: token })).status).toBe(200)

    const list = await send(`${AUTH}/tokens`, { cookie })
    expect(list.status).toBe(200)
    expect(list.body).toEqual([record])

    const revoked = await send(`${AUTH}/tokens/${record.id}`, { method: 'DELETE', cookie })
    expect(revoked.status).toBe(204)
    const after = await send(PROJECTS, { bearer: token })
    expect(after.status).toBe(401)
    expect(after.body.error.code).toBe('unauthorized')

    const missing = await send(`${AUTH}/tokens/nope`, { method: 'DELETE', cookie })
    expect(missing.status).toBe(404)
  })

  it('does not let a held "*.*" mint a "<prefix>.*" token', async () => {
    await new RoleStore(env.DB, now).create({ id: 'odd', name: 'Odd', permissions: ['*.*'] })
    const oddId = (
      await users.create({ email: 'odd@example.test', credential: CREDENTIAL, roles: ['odd'] })
    ).id
    const cookie = await loginCookie('odd@example.test')
    const mint = (permissions: string[]) =>
      send(`${AUTH}/tokens`, {
        method: 'POST',
        cookie,
        body: { name: 'ci', permissions, currentKey: KEY },
      })
    const wide = await mint(['forms.*'])
    expect(wide.status).toBe(403)
    expect(wide.body.error.code).toBe('forbidden')
    expect(await new TokenStore(env.DB, now).list(oddId)).toEqual([])
  })

  it('normalizes a future expiresAt and rejects a past or invalid one', async () => {
    const cookie = await loginCookie()
    const future = new Date(T0 + DAY)
    const ok = await send(`${AUTH}/tokens`, {
      method: 'POST',
      cookie,
      body: {
        name: 'ci',
        permissions: [],
        expiresAt: '2026-11-29T07:00:00+07:00',
        currentKey: KEY,
      },
    })
    expect(ok.status).toBe(201)
    expect(ok.body.record.expiresAt).toBe(future.toISOString())

    for (const expiresAt of [now(), 'tomorrow', 12, new Date(T0 - DAY).toISOString()]) {
      const res = await send(`${AUTH}/tokens`, {
        method: 'POST',
        cookie,
        body: { name: 'ci', permissions: [], expiresAt, currentKey: KEY },
      })
      expect(res.status, String(expiresAt)).toBe(422)
      expect(res.body.error.code).toBe('validation_failed')
      expect(res.body.error.details).toEqual([{ path: 'expiresAt', code: expect.any(String) }])
    }
  })

  it('rejects a bad name or permissions with 422', async () => {
    const cookie = await loginCookie()
    for (const body of [
      { permissions: [] },
      { name: '  ', permissions: [] },
      { name: 'x'.repeat(101), permissions: [] },
      { name: 'ci' },
      { name: 'ci', permissions: 'projects.read' },
      { name: 'ci', permissions: [1] },
      { name: 'ci', permissions: [''] },
      { name: 'ci', permissions: ['Projects.Read'] },
      { name: 'ci', permissions: ['projects read'] },
    ]) {
      const res = await send(`${AUTH}/tokens`, { method: 'POST', cookie, body })
      expect(res.status, JSON.stringify(body)).toBe(422)
      expect(res.body.error.code).toBe('validation_failed')
    }
    const long = await send(`${AUTH}/tokens`, {
      method: 'POST',
      cookie,
      body: { name: 'ci', permissions: ['projects.read', 'x'.repeat(201)] },
    })
    expect(long.status).toBe(422)
    expect(long.body.error.details).toEqual([{ path: 'permissions.1', code: 'max_length' }])
    const malformed = await send(`${AUTH}/tokens`, { method: 'POST', cookie, raw: '{' })
    expect(malformed.status).toBe(400)
  })

  it('needs a session: 403 for a token, 401 for anonymous', async () => {
    const { token } = await new TokenStore(env.DB, now).create(editorId, {
      name: 'ci',
      permissions: ['projects.read'],
    })
    for (const [method, path] of [
      ['GET', `${AUTH}/tokens`],
      ['POST', `${AUTH}/tokens`],
      ['DELETE', `${AUTH}/tokens/x`],
    ] as const) {
      const body = method === 'POST' ? { name: 'x', permissions: [] } : undefined
      const byToken = await send(path, { method, bearer: token, body })
      expect(byToken.status, `${method} token`).toBe(403)
      expect(byToken.body.error.code).toBe('forbidden')
      const anon = await send(path, { method, body })
      expect(anon.status, `${method} anon`).toBe(401)
      expect(anon.body.error.code).toBe('unauthorized')
    }
  })

  it('lists no tokens for a user who has none', async () => {
    const id = (await users.create({ email: 'v@example.test', roles: ['viewer'] })).id
    const { token } = await new SessionStore(env.DB, cfg.auth, now).create(id)
    const res = await send(`${AUTH}/tokens`, { cookie: token })
    expect(res.status).toBe(200)
    expect(res.body).toEqual([])
  })
})

describe('verifyTurnstile', () => {
  it('posts the secret, token and IP to siteverify and reads success', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(Response.json({ success: false }))
      .mockResolvedValueOnce(new Response('oops', { status: 500 }))
      .mockRejectedValueOnce(new Error('network down'))

    expect(await verifyTurnstile('s3cret', 'tok', '203.0.113.7')).toBe(true)
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify')
    expect(init.method).toBe('POST')
    const form = init.body as FormData
    expect(form.get('secret')).toBe('s3cret')
    expect(form.get('response')).toBe('tok')
    expect(form.get('remoteip')).toBe('203.0.113.7')

    expect(await verifyTurnstile('s3cret', 'tok', null)).toBe(false)
    const [, noIp] = fetchSpy.mock.calls[1] as [string, RequestInit]
    expect((noIp.body as FormData).has('remoteip')).toBe(false)
    expect(await verifyTurnstile('s3cret', 'tok', null)).toBe(false)
    expect(await verifyTurnstile('s3cret', 'tok', null)).toBe(false)
  })
})
