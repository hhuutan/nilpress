import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import type { AuthConfigInput } from '../src/auth/config'
import { b64urlEncode, randomBytes } from '../src/auth/encoding'
import { resetPepperWarning } from '../src/auth/password'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE, SessionStore } from '../src/auth/sessions'
import { resetSiteSecretCache } from '../src/auth/site-secret'
import { UserStore } from '../src/auth/users'
import { defineConfig } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { testCredential, testKey } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const input = defineConfig(testConfig)
const cfg = resolveConfig(input)
const now = () => '2026-11-29T00:00:00.000Z'
const app = createApp(input, { now })
const SITE = 'https://example.test'
const OWNER = 'owner@example.test'
const PASSWORD = 'correct horse battery'
const PEPPER = 'a-pepper-for-the-tests'

let users: UserStore
let ownerId: string
let ownerSalt: string

/** A fresh random salt, as a client makes one. */
const newSalt = () => b64urlEncode(randomBytes(16))

type Req = { body?: unknown; cookie?: string; bindings?: typeof env; method?: string }

async function send(path: string, req: Req = {}): Promise<Response> {
  const headers: Record<string, string> = { origin: SITE }
  if (req.cookie !== undefined) headers.cookie = `${SESSION_COOKIE}=${req.cookie}`
  if (req.body !== undefined) headers['content-type'] = 'application/json'
  return app.request(
    `${SITE}${path}`,
    {
      method: req.method ?? (req.body === undefined ? 'GET' : 'POST'),
      headers,
      body: req.body === undefined ? null : JSON.stringify(req.body),
    },
    req.bindings ?? env,
  )
}

const saltFor = async (email: string): Promise<string> => {
  const res = await send('/api/v1/auth/salt', { body: { email } })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { salt: string; iterations: number; algorithm: string }
  expect(body).toMatchObject({ iterations: 600000, algorithm: 'PBKDF2-SHA256' })
  return body.salt
}

const login = (email: string, key: string, bindings?: typeof env) =>
  send('/api/v1/auth/login', { body: { email, key }, ...(bindings ? { bindings } : {}) })

async function storedHash(email: string): Promise<string> {
  const row = await env.DB.prepare('SELECT password_hash FROM np_users WHERE email = ?')
    .bind(email)
    .first<{ password_hash: string }>()
  return row?.password_hash ?? ''
}

const cookieOf = (res: Response): string => {
  const match = new RegExp(`^${SESSION_COOKIE}=([^;]+);`).exec(res.headers.get('set-cookie') ?? '')
  if (!match) throw new Error('no session cookie')
  return match[1] as string
}

const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string } }).error

beforeEach(async () => {
  resetSiteSecretCache()
  resetPepperWarning()
  await resetContent(env.DB, cfg)
  await new RoleStore(env.DB, now).seedBuiltins()
  users = new UserStore(env.DB, cfg.auth, now)
  ownerSalt = newSalt()
  ownerId = (
    await users.create({
      email: OWNER,
      roles: ['owner'],
      credential: await testCredential(PASSWORD, ownerSalt),
    })
  ).id
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('client-derived password keys', () => {
  it('the salt is stable and an unknown email gets a fake one', async () => {
    const first = await saltFor('nobody@example.test')
    expect(first).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(await saltFor(' Nobody@Example.test ')).toBe(first)
    expect(await saltFor('someone-else@example.test')).not.toBe(first)
    expect(await saltFor('not an email')).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(await saltFor(OWNER)).toBe(ownerSalt)
    expect((await storedHash(OWNER)).split('$')[2]).toBe(ownerSalt)
  })

  it('signs in with the derived key', async () => {
    const salt = await saltFor(OWNER)
    const ok = await login(OWNER, await testKey(PASSWORD, salt))
    expect(ok.status).toBe(200)
    expect(cookieOf(ok)).not.toBe('')
    const wrong = await login(OWNER, await testKey('wrong horse battery', salt))
    expect(wrong.status).toBe(401)
    expect((await errorOf(wrong)).code).toBe('invalid_credentials')
    const malformed = await login(OWNER, 'not-a-key')
    expect(malformed.status).toBe(401)
    expect((await errorOf(malformed)).code).toBe('invalid_credentials')
  })

  it('answers an oversized key with one fixed-size HMAC', async () => {
    const sign = vi.spyOn(crypto.subtle, 'sign')
    const res = await login(OWNER, 'A'.repeat(1 << 13))
    expect(res.status).toBe(401)
    expect((await errorOf(res)).code).toBe('invalid_credentials')
    expect(sign).toHaveBeenCalledTimes(1)
    // The HMAC of a stand-in key: the oversized value was never decoded into it.
    expect((sign.mock.calls[0]?.[2] as Uint8Array | undefined)?.byteLength).toBe(32)
  })

  it('gives an oversized or malformed email a stable fake salt', async () => {
    const sign = vi.spyOn(crypto.subtle, 'sign')
    const huge = `${'a'.repeat(1 << 13)}@example.test`
    const first = await saltFor(huge)
    expect(first).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(await saltFor(huge)).toBe(first)
    expect(await saltFor('not an email')).toBe(first)
    // Each fake salt is one HMAC of a fixed-size message, whatever the email's size.
    expect(sign).toHaveBeenCalledTimes(3)
    for (const call of sign.mock.calls) {
      expect((call[2] as Uint8Array).byteLength).toBeLessThan(16)
    }
  })

  it('a legacy hash must be reset', async () => {
    const legacySalt = newSalt()
    await env.DB.prepare('UPDATE np_users SET password_hash = ? WHERE id = ?')
      .bind(`pbkdf2-sha256$100000$${legacySalt}$${b64urlEncode(randomBytes(32))}`, ownerId)
      .run()
    expect(await saltFor(OWNER)).toBe(legacySalt)
    const res = await login(OWNER, await testKey(PASSWORD, legacySalt))
    expect(res.status).toBe(401)
    const error = (await res.json()) as { error: { code: string; message: string } }
    expect(error.error.code).toBe('password_reset_required')
    expect(error.error.message).toContain('nilpress user set-password --email')
    // Not counted as a failed attempt.
    const counts = await env.DB.prepare('SELECT key, failures FROM np_login_attempts').all()
    expect(counts.results.every((r) => r.failures === 0)).toBe(true)
  })

  it('no PBKDF2 on any request path', async () => {
    const editor = await users.create({ email: 'editor@example.test', roles: ['editor'] })
    const deriveBits = vi.spyOn(crypto.subtle, 'deriveBits')
    const salt = await saltFor(OWNER)
    await saltFor('nobody@example.test')
    const key = await testKey(PASSWORD, salt)
    const signedIn = await login(OWNER, key)
    expect(signedIn.status).toBe(200)
    const cookie = cookieOf(signedIn)
    expect((await send('/api/v1/auth/me', { cookie })).status).toBe(200)
    const token = await send('/api/v1/auth/tokens', {
      cookie,
      body: { name: 'ci', permissions: [], currentKey: key },
    })
    expect(token.status).toBe(201)
    const options = await send('/api/v1/auth/passkeys/register/options', {
      cookie,
      body: { currentKey: key },
    })
    expect(options.status).toBe(200)
    const created = await send('/api/v1/users', {
      cookie,
      body: {
        email: 'new@example.test',
        roles: ['viewer'],
        credential: await testCredential('another password', newSalt()),
        currentKey: key,
      },
    })
    expect(created.status).toBe(201)
    const reset = await send(`/api/v1/users/${editor.id}`, {
      cookie,
      method: 'PATCH',
      body: { credential: await testCredential('a reset password', newSalt()), currentKey: key },
    })
    expect(reset.status).toBe(200)
    const changed = await send('/api/v1/auth/password', {
      cookie,
      body: {
        currentKey: key,
        newSalt: salt,
        newKey: await testKey('a brand new password', salt),
      },
    })
    expect(changed.status).toBe(204)
    expect(deriveBits).not.toHaveBeenCalled()
  })

  it('users.manage needs the current key', async () => {
    const salt = await saltFor(OWNER)
    const key = await testKey(PASSWORD, salt)
    const cookie = cookieOf(await login(OWNER, key))
    const credential = await testCredential('a new user password', newSalt())
    const create = (extra: Record<string, unknown>, email = 'new@example.test') =>
      send('/api/v1/users', { cookie, body: { email, roles: ['viewer'], credential, ...extra } })
    expect((await create({})).status).toBe(400)
    const wrong = await create({ currentKey: await testKey('not my password', salt) })
    expect(wrong.status).toBe(401)
    expect((await errorOf(wrong)).code).toBe('invalid_credentials')
    const created = await create({ currentKey: key })
    expect(created.status).toBe(201)
    const id = ((await created.json()) as { id: string }).id

    const reset = (extra: Record<string, unknown>) =>
      send(`/api/v1/users/${id}`, { cookie, method: 'PATCH', body: { credential, ...extra } })
    expect((await reset({})).status).toBe(400)
    const wrongReset = await reset({ currentKey: await testKey('not my password', salt) })
    expect(wrongReset.status).toBe(401)
    expect((await errorOf(wrongReset)).code).toBe('invalid_credentials')
    expect((await reset({ currentKey: key })).status).toBe(200)
    // Other changes do not ask.
    const renamed = await send(`/api/v1/users/${id}`, {
      cookie,
      method: 'PATCH',
      body: { name: 'Renamed' },
    })
    expect(renamed.status).toBe(200)

    // A passkey-only owner is not asked.
    const passkeyOnly = await users.create({ email: 'keys@example.test', roles: ['owner'] })
    const session = (await new SessionStore(env.DB, cfg.auth, now).create(passkeyOnly.id)).token
    const byPasskeyOwner = await send('/api/v1/users', {
      cookie: session,
      body: { email: 'third@example.test', roles: ['viewer'], credential },
    })
    expect(byPasskeyOwner.status).toBe(201)
    const resetByPasskeyOwner = await send(`/api/v1/users/${id}`, {
      cookie: session,
      method: 'PATCH',
      body: { credential },
    })
    expect(resetByPasskeyOwner.status).toBe(200)
  })

  it('a peppered hash fails closed without the pepper', async () => {
    const salt = newSalt()
    const credential = await testCredential(PASSWORD, salt)
    await users.create(
      { email: 'peppered@example.test', roles: ['viewer'], credential },
      { pepper: PEPPER },
    )
    expect(await storedHash('peppered@example.test')).toMatch(/^pbkdf2c-sha256-p\$600000\$/)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (let i = 0; i < 2; i++) {
      const res = await login('peppered@example.test', credential.key)
      expect(res.status).toBe(401)
      expect((await errorOf(res)).code).toBe('invalid_credentials')
    }
    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith(
      'Nilpress: NILPRESS_PASSWORD_PEPPER is not set but the password of a user needs it',
    )
    const withPepper = { ...env, NILPRESS_PASSWORD_PEPPER: PEPPER }
    expect((await login('peppered@example.test', credential.key, withPepper)).status).toBe(200)
  })

  it('upgrades an unpeppered verifier', async () => {
    const withPepper = { ...env, NILPRESS_PASSWORD_PEPPER: PEPPER }
    const before = await storedHash(OWNER)
    expect(before).toMatch(/^pbkdf2c-sha256\$600000\$/)
    const key = await testKey(PASSWORD, ownerSalt)
    expect((await login(OWNER, key, withPepper)).status).toBe(200)
    const after = await storedHash(OWNER)
    expect(after).toMatch(/^pbkdf2c-sha256-p\$600000\$/)
    expect(after.split('$')[2]).toBe(ownerSalt)
    // The rewritten verifier still signs in, with the pepper only.
    expect((await login(OWNER, key, withPepper)).status).toBe(200)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await login(OWNER, key)).status).toBe(401)
    expect(error).toHaveBeenCalledTimes(1)
  })

  it('refuses auth.passwordIterations', () => {
    const auth = { passwordIterations: 100000 } as AuthConfigInput
    expect(() => resolveConfig(defineConfig({ ...testConfig, auth }))).toThrow(ConfigError)
    expect(() => resolveConfig(defineConfig({ ...testConfig, auth }))).toThrow(
      'auth.passwordIterations was removed',
    )
  })
})
