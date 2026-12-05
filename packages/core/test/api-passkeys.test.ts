import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { b64urlDecode, b64urlEncode } from '../src/auth/encoding'
import { PasskeyStore } from '../src/auth/passkeys'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE, SessionStore } from '../src/auth/sessions'
import { TokenStore } from '../src/auth/tokens'
import { UserStore } from '../src/auth/users'
import { defineConfig } from '../src/content/define'
import { resolveConfig } from '../src/content/resolve'
import {
  type Alg,
  type Assertion,
  createAuthenticator,
  type TestAuthenticator,
} from './helpers/authenticator'
import { testCredential, testKey } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const input = defineConfig({ ...testConfig })
const cfg = resolveConfig(input)
const T0 = Date.parse('2026-11-28T00:00:00.000Z')
let clock = T0
const now = () => new Date(clock).toISOString()

const app = createApp(input, { now })
const SITE = 'https://example.test'
const RP_ID = 'example.test'
const AUTH = '/api/v1/auth'
const PK = `${AUTH}/passkeys`
const PASSWORD = 'correct-horse-battery'
/** Users here have `PASSWORD`, stored with `TEST_SALT`; `KEY` is what a client derives. */
const CREDENTIAL = await testCredential(PASSWORD)
const KEY = CREDENTIAL.key
const EMAIL = 'editor@example.test'
const INVALID = { error: { code: 'invalid_credentials', message: 'Invalid passkey' } }

let users: UserStore
let editorId: string
let cookie: string

type Req = {
  method?: string
  cookie?: string
  bearer?: string
  origin?: string | null
  body?: unknown
  /** Sent as `CF-Connecting-IP`. */
  ip?: string
}
// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any; headers: Headers }

async function send(path: string, req: Req = {}): Promise<Res> {
  const method = req.method ?? 'GET'
  const headers: Record<string, string> = {}
  const origin = req.origin === undefined ? (method === 'GET' ? null : SITE) : req.origin
  if (origin !== null) headers.origin = origin
  if (req.cookie !== undefined) headers.cookie = `${SESSION_COOKIE}=${req.cookie}`
  if (req.bearer !== undefined) headers.authorization = `Bearer ${req.bearer}`
  if (req.ip !== undefined) headers['cf-connecting-ip'] = req.ip
  let body: string | null = null
  if (req.body !== undefined) {
    body = JSON.stringify(req.body)
    headers['content-type'] = 'application/json'
  }
  const res = await app.request(path, { method, headers, body }, env)
  const text = await res.text()
  return { status: res.status, body: text === '' ? null : JSON.parse(text), headers: res.headers }
}

const post = (path: string, req: Req = {}) => send(path, { method: 'POST', ...req })

function cookieOf(res: Res): string {
  const match = new RegExp(`^${SESSION_COOKIE}=([^;]+);`).exec(res.headers.get('set-cookie') ?? '')
  if (!match) throw new Error('No session cookie')
  return match[1] as string
}

async function passwordLogin(email = EMAIL): Promise<Res> {
  const res = await post(`${AUTH}/login`, { body: { email, key: KEY } })
  expect(res.status).toBe(200)
  return res
}

const newAuthenticator = (alg: Alg = -7) => createAuthenticator({ alg, rpId: RP_ID, origin: SITE })

/** `POST register/options` for the session holder, confirming the password. */
const registerOptions = (session = cookie) =>
  post(`${PK}/register/options`, { cookie: session, body: { currentKey: KEY } })

/** Registers `auth` for the session holder; returns the verify response. */
async function registerWith(auth: TestAuthenticator, session = cookie, name?: string) {
  const options = await registerOptions(session)
  expect(options.status).toBe(200)
  const { response } = await auth.makeCredential(options.body.challenge)
  return post(`${PK}/register/verify`, {
    cookie: session,
    body: name === undefined ? { response } : { response, name },
  })
}

async function loginChallenge(): Promise<string> {
  const res = await post(`${PK}/login/options`)
  expect(res.status).toBe(200)
  return res.body.challenge
}

const loginVerify = (body: unknown) => post(`${PK}/login/verify`, { body })

beforeEach(async () => {
  clock = T0
  await resetContent(env.DB, cfg)
  await new RoleStore(env.DB, now).seedBuiltins()
  users = new UserStore(env.DB, cfg.auth, now)
  editorId = (await users.create({ email: EMAIL, credential: CREDENTIAL, roles: ['editor'] })).id
  cookie = cookieOf(await passwordLogin())
})

describe('passkey registration and login', () => {
  it('registers a passkey, then signs in with it', async () => {
    const auth = await newAuthenticator()

    const options = await registerOptions()
    expect(options.status).toBe(200)
    expect(options.body).toMatchObject({
      rp: { id: RP_ID, name: 'Test Site' },
      user: { id: b64urlEncode(new TextEncoder().encode(editorId)), name: EMAIL },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -8 },
        { type: 'public-key', alg: -257 },
      ],
      attestation: 'none',
      excludeCredentials: [],
    })
    expect(b64urlDecode(options.body.challenge)).toHaveLength(32)

    const { response } = await auth.makeCredential(options.body.challenge)
    const verified = await post(`${PK}/register/verify`, {
      cookie,
      body: { response, name: ' Laptop ' },
    })
    expect(verified.status).toBe(201)
    expect(verified.body).toEqual({ id: auth.credentialId, name: 'Laptop' })

    const list = await send(PK, { cookie })
    expect(list.status).toBe(200)
    expect(list.body).toEqual([
      { id: auth.credentialId, name: 'Laptop', createdAt: now(), lastUsedAt: null },
    ])

    expect((await post(`${AUTH}/logout`, { cookie })).status).toBe(204)

    const loginOptions = await post(`${PK}/login/options`)
    expect(loginOptions.status).toBe(200)
    expect(loginOptions.body).toEqual({
      challenge: expect.any(String),
      rpId: RP_ID,
      userVerification: 'preferred',
    })

    clock += 60_000
    const assertion = await auth.getAssertion(loginOptions.body.challenge, { counter: 1 })
    const login = await loginVerify(assertion)
    expect(login.status).toBe(200)
    expect(login.headers.get('set-cookie')).toContain('HttpOnly; Secure; SameSite=Lax; Path=/')
    const viaPassword = await passwordLogin()
    expect(login.body).toEqual(viaPassword.body)

    const me = await send(`${AUTH}/me`, { cookie: cookieOf(login) })
    expect(me.status).toBe(200)
    expect(me.body.user.id).toBe(editorId)
    expect(me.body.authMethod).toBe('session')

    const after = await send(PK, { cookie: cookieOf(login) })
    expect(after.body[0].lastUsedAt).toBe(now())
  })

  it('works with Ed25519 and RSA passkeys', async () => {
    for (const alg of [-8, -257] as const) {
      const auth = await newAuthenticator(alg)
      expect((await registerWith(auth)).status).toBe(201)
      const login = await loginVerify(await auth.getAssertion(await loginChallenge()))
      expect(login.status).toBe(200)
    }
  })

  it('names a passkey "Passkey" by default and validates the name', async () => {
    const auth = await newAuthenticator()
    const res = await registerWith(auth)
    expect(res.body).toEqual({ id: auth.credentialId, name: 'Passkey' })
    for (const name of [42, 'x'.repeat(101)]) {
      const bad = await registerWith(await newAuthenticator(), cookie, name as string)
      expect(bad.status).toBe(422)
      expect(bad.body.error.code).toBe('validation_failed')
    }
  })

  it('lists existing credentials in excludeCredentials', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    const options = await registerOptions()
    expect(options.body.excludeCredentials).toEqual([{ type: 'public-key', id: auth.credentialId }])
  })

  it('rejects a credential that is already registered with 409', async () => {
    const auth = await newAuthenticator()
    expect((await registerWith(auth)).status).toBe(201)
    const again = await registerWith(auth)
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('conflict')
  })

  it('updates the stored counter on login and rejects one that does not increase', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    const ok = await loginVerify(await auth.getAssertion(await loginChallenge(), { counter: 5 }))
    expect(ok.status).toBe(200)
    const replay = await loginVerify(
      await auth.getAssertion(await loginChallenge(), { counter: 5 }),
    )
    expect(replay.status).toBe(401)
    expect(replay.body).toEqual(INVALID)
  })
})

describe('passkey signature counter', () => {
  it('keeps signing in a passkey whose counter stays 0', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    for (let i = 0; i < 2; i++) {
      const res = await loginVerify(await auth.getAssertion(await loginChallenge(), { counter: 0 }))
      expect(res.status).toBe(200)
    }
  })

  it('refuses a sign-in when the counter changed between its read and its write', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    // A concurrent sign-in bumps the stored counter right after this one read it.
    const read = PasskeyStore.prototype.get
    const spy = vi.spyOn(PasskeyStore.prototype, 'get').mockImplementation(async function (
      this: PasskeyStore,
      id: string,
    ) {
      const stored = await read.call(this, id)
      await env.DB.prepare('UPDATE np_passkeys SET counter = 7 WHERE id = ?').bind(id).run()
      return stored
    })
    const sessionsBefore = await env.DB.prepare('SELECT count(*) AS n FROM np_sessions').first('n')
    const res = await loginVerify(await auth.getAssertion(await loginChallenge(), { counter: 3 }))
    spy.mockRestore()
    expect(res.status).toBe(401)
    expect(res.body).toEqual(INVALID)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await env.DB.prepare('SELECT count(*) AS n FROM np_sessions').first('n')).toBe(
      sessionsBefore,
    )
    const row = await env.DB.prepare('SELECT counter, last_used_at FROM np_passkeys').first()
    expect(row).toEqual({ counter: 7, last_used_at: null })
  })

  it('updates the counter only from the value that was read', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    const store = new PasskeyStore(env.DB, now)
    expect(await store.updateCounter(auth.credentialId, 1, 2)).toBe(false)
    expect((await store.get(auth.credentialId))?.counter).toBe(0)
    expect(await store.updateCounter(auth.credentialId, 0, 0)).toBe(true)
    expect(await store.updateCounter(auth.credentialId, 0, 4)).toBe(true)
    expect((await store.get(auth.credentialId))?.counter).toBe(4)
  })
})

describe('passkey challenges', () => {
  it('rejects a reused login challenge with 400', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    const challenge = await loginChallenge()
    expect((await loginVerify(await auth.getAssertion(challenge, { counter: 1 }))).status).toBe(200)
    const reused = await loginVerify(await auth.getAssertion(challenge, { counter: 2 }))
    expect(reused.status).toBe(400)
    expect(reused.body.error.code).toBe('bad_request')
  })

  it('burns a login challenge even when verification fails', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    const challenge = await loginChallenge()
    const wrongOrigin = await auth.getAssertion(challenge, { origin: 'https://evil.test' })
    expect((await loginVerify(wrongOrigin)).status).toBe(401)
    expect((await loginVerify(await auth.getAssertion(challenge))).status).toBe(400)
  })

  it('rejects a reused registration challenge with 400', async () => {
    const options = await registerOptions()
    const first = await (await newAuthenticator()).makeCredential(options.body.challenge)
    expect((await post(`${PK}/register/verify`, { cookie, body: first })).status).toBe(201)
    const second = await (await newAuthenticator()).makeCredential(options.body.challenge)
    const reused = await post(`${PK}/register/verify`, { cookie, body: second })
    expect(reused.status).toBe(400)
    expect(reused.body.error.code).toBe('bad_request')
  })

  it('rejects a challenge older than 5 minutes with 400', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    const challenge = await loginChallenge()
    clock += 5 * 60_000
    const res = await loginVerify(await auth.getAssertion(challenge, { counter: 1 }))
    expect(res.status).toBe(400)

    const options = await registerOptions()
    clock += 5 * 60_000 + 1
    const late = await (await newAuthenticator()).makeCredential(options.body.challenge)
    expect((await post(`${PK}/register/verify`, { cookie, body: late })).status).toBe(400)
  })

  it('rejects a challenge of the other kind or issued to another user', async () => {
    const auth = await newAuthenticator()
    const loginOnly = await auth.makeCredential(await loginChallenge())
    expect((await post(`${PK}/register/verify`, { cookie, body: loginOnly })).status).toBe(400)

    await users.create({ email: 'other@example.test', credential: CREDENTIAL, roles: ['viewer'] })
    const other = cookieOf(await passwordLogin('other@example.test'))
    const options = await registerOptions(other)
    const stolen = await auth.makeCredential(options.body.challenge)
    expect((await post(`${PK}/register/verify`, { cookie, body: stolen })).status).toBe(400)
  })
})

describe('POST /passkeys/login/options limits', () => {
  const options = (ip: string) => post(`${PK}/login/options`, { ip })

  it('refuses the 11th request from one IP in 15 minutes, but not another IP', async () => {
    for (let i = 1; i <= 10; i++) expect((await options('198.51.100.1')).status, `#${i}`).toBe(200)
    const refused = await options('198.51.100.1')
    expect(refused.status).toBe(429)
    expect(refused.body.error.code).toBe('too_many_attempts')
    expect(refused.headers.get('retry-after')).toBe('900')
    expect((await options('203.0.113.2')).status).toBe(200)
    clock += 15 * 60_000
    expect((await options('198.51.100.1')).status).toBe(200)
  })

  it('refuses every IP while 200 unexpired login challenges exist', async () => {
    const expiresAt = new Date(clock + 60_000).toISOString()
    await env.DB.batch(
      Array.from({ length: 200 }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO np_webauthn_challenges (challenge, user_id, kind, expires_at) VALUES (?, NULL, 'login', ?)",
        ).bind(`seeded-${i}`, expiresAt),
      ),
    )
    for (const ip of ['198.51.100.1', '203.0.113.2']) {
      const res = await options(ip)
      expect(res.status, ip).toBe(429)
      expect(res.body.error.code, ip).toBe('too_many_attempts')
      expect(res.headers.get('retry-after'), ip).toBe('300')
    }
    // Registration challenges are not capped.
    expect((await registerOptions()).status).toBe(200)
    clock += 60_000
    expect((await options('198.51.100.1')).status).toBe(200)
  })

  it('gives the IP its request back after a successful passkey login', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    const ip = '198.51.100.1'
    const res = await options(ip)
    const assertion = await auth.getAssertion(res.body.challenge, { counter: 1 })
    expect((await post(`${PK}/login/verify`, { body: assertion, ip })).status).toBe(200)
    const row = await env.DB.prepare('SELECT failures FROM np_login_attempts WHERE key = ?')
      .bind(`passkey:ip:${ip}`)
      .first<{ failures: number }>()
    expect(row?.failures).toBe(0)
  })
})

describe('POST /passkeys/login/verify', () => {
  it('answers an unknown credential with 401 invalid_credentials', async () => {
    const auth = await newAuthenticator()
    const res = await loginVerify(await auth.getAssertion(await loginChallenge()))
    expect(res.status).toBe(401)
    expect(res.body).toEqual(INVALID)
  })

  it("answers a disabled or deleted user's passkey with 401 invalid_credentials", async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    await users.update(editorId, { disabled: true })
    const disabled = await loginVerify(
      await auth.getAssertion(await loginChallenge(), { counter: 1 }),
    )
    expect(disabled.status).toBe(401)
    expect(disabled.body).toEqual(INVALID)

    await users.delete(editorId)
    const deleted = await loginVerify(
      await auth.getAssertion(await loginChallenge(), { counter: 2 }),
    )
    expect(deleted.status).toBe(401)
    expect(deleted.body).toEqual(INVALID)
  })

  it("rejects an assertion signed by another credential's key", async () => {
    const victim = await newAuthenticator()
    await registerWith(victim)
    const attacker = await newAuthenticator()
    const assertion = await attacker.getAssertion(await loginChallenge(), { counter: 1 })
    const res = await loginVerify({ ...assertion, id: victim.credentialId })
    expect(res.status).toBe(401)
    expect(res.body).toEqual(INVALID)
  })

  it('rejects a userHandle that is not the owner', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    const wrong = b64urlEncode(new TextEncoder().encode('someone-else'))
    const res = await loginVerify(
      await auth.getAssertion(await loginChallenge(), { userHandle: wrong }),
    )
    expect(res.status).toBe(401)
    const right = b64urlEncode(new TextEncoder().encode(editorId))
    const ok = await loginVerify(
      await auth.getAssertion(await loginChallenge(), { userHandle: right }),
    )
    expect(ok.status).toBe(200)
  })

  it('answers malformed responses with 401 and malformed bodies with 400, never 500', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    // Each case gets a fresh challenge: a used one would answer 400 instead.
    const fresh = async () => auth.getAssertion(await loginChallenge(), { counter: 1 })
    const malformed: ((a: Assertion) => unknown)[] = [
      (a) => ({ ...a, id: '!!' }),
      (a) => ({ ...a, response: { ...a.response, clientDataJSON: '!!' } }),
      (a) => ({ ...a, response: { ...a.response, authenticatorData: '!!' } }),
      (a) => ({ ...a, response: { ...a.response, signature: 'A' } }),
    ]
    for (const mutate of malformed) {
      const res = await loginVerify(mutate(await fresh()))
      expect(res.status).toBe(401)
      expect(res.body).toEqual(INVALID)
    }
    const good = await fresh()
    for (const body of [{}, { id: 1, response: good.response }, { id: good.id, response: 'x' }]) {
      const res = await loginVerify(body)
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('bad_request')
    }
  })

  it('needs a same-site Origin', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    const assertion = await auth.getAssertion(await loginChallenge())
    const res = await post(`${PK}/login/verify`, { body: assertion, origin: 'https://evil.test' })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('csrf_failed')
  })
})

describe('POST /passkeys/register/options', () => {
  it('registration needs the current password', async () => {
    const options = (body?: unknown) => post(`${PK}/register/options`, { cookie, body })
    for (const body of [undefined, {}, { currentKey: 7 }, { currentPassword: PASSWORD }]) {
      const missing = await options(body)
      expect(missing.status, JSON.stringify(body)).toBe(400)
      expect(missing.body.error.code).toBe('bad_request')
    }
    const wrong = await options({ currentKey: await testKey('wrong-password-123') })
    expect(wrong.status).toBe(401)
    expect(wrong.body.error.code).toBe('invalid_credentials')
    const right = await options({ currentKey: KEY })
    expect(right.status).toBe(200)
    expect(typeof right.body.challenge).toBe('string')

    const id = (await users.create({ email: 'nopw@example.test', roles: ['editor'] })).id
    const { token } = await new SessionStore(env.DB, cfg.auth, now).create(id)
    expect((await post(`${PK}/register/options`, { cookie: token })).status).toBe(200)
    expect((await post(`${PK}/register/options`, { cookie: token, body: {} })).status).toBe(200)
  })
})

describe('POST /passkeys/register/verify', () => {
  it('answers a failed check or a malformed response with 400', async () => {
    const options = await registerOptions()
    const auth = await newAuthenticator()
    const wrongRp = await auth.makeCredential(options.body.challenge, { rpId: 'evil.test' })
    const res = await post(`${PK}/register/verify`, { cookie, body: wrongRp })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('bad_request')

    const good = await auth.makeCredential((await registerOptions()).body.challenge)
    for (const body of [
      { response: { ...good.response, attestationObject: '!!' } },
      { response: { ...good.response, clientDataJSON: '!!' } },
      { response: 'x' },
      {},
    ]) {
      const bad = await post(`${PK}/register/verify`, { cookie, body })
      expect(bad.status).toBe(400)
    }
  })
})

describe('session-only passkey routes', () => {
  it('need a session: 401 for anonymous, 403 for an API token', async () => {
    const { token } = await new TokenStore(env.DB, now).create(editorId, {
      name: 't',
      permissions: ['*.read'],
    })
    const calls: [string, Req][] = [
      [`${PK}/register/options`, { method: 'POST' }],
      [`${PK}/register/verify`, { method: 'POST', body: {} }],
      [PK, {}],
      [`${PK}/abc`, { method: 'DELETE' }],
    ]
    for (const [path, req] of calls) {
      expect((await send(path, req)).status).toBe(401)
      expect((await send(path, { ...req, bearer: token })).status).toBe(403)
    }
  })

  it('deletes own passkeys only', async () => {
    const auth = await newAuthenticator()
    await registerWith(auth)
    await users.create({ email: 'other@example.test', credential: CREDENTIAL, roles: ['viewer'] })
    const other = cookieOf(await passwordLogin('other@example.test'))

    const foreign = await send(`${PK}/${auth.credentialId}`, { method: 'DELETE', cookie: other })
    expect(foreign.status).toBe(404)
    const own = await send(`${PK}/${auth.credentialId}`, { method: 'DELETE', cookie })
    expect(own.status).toBe(204)
    expect((await send(PK, { cookie })).body).toEqual([])

    const res = await loginVerify(await auth.getAssertion(await loginChallenge(), { counter: 1 }))
    expect(res.status).toBe(401)
  })
})
