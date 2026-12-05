import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AuthConfig } from '../src/auth/config'
import { sha256Hex } from '../src/auth/encoding'
import { RoleStore } from '../src/auth/roles'
import {
  clearSessionCookie,
  readSessionCookie,
  SessionStore,
  sessionCookie,
} from '../src/auth/sessions'
import { ipKey, LoginThrottle } from '../src/auth/throttle'
import { UserStore } from '../src/auth/users'
import { resolveConfig } from '../src/content/resolve'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const cfg = resolveConfig(testConfig)
const auth: AuthConfig = { sessionIdleDays: 7, sessionMaxDays: 30 }
const T0 = Date.parse('2026-11-28T00:00:00.000Z')
const MIN = 60_000
const DAY = 86_400_000

let clock = T0
const now = () => new Date(clock).toISOString()

let users: UserStore
let sessions: SessionStore
let throttle: LoginThrottle
let userId: string

beforeEach(async () => {
  clock = T0
  await resetContent(env.DB, cfg)
  await new RoleStore(env.DB, now).seedBuiltins()
  users = new UserStore(env.DB, auth, now)
  sessions = new SessionStore(env.DB, auth, now)
  throttle = new LoginThrottle(env.DB, now)
  userId = (await users.create({ email: 'a@b.c', roles: ['viewer'] })).id
})

async function lastSeen(token: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT last_seen_at FROM np_sessions WHERE token_hash = ?')
    .bind(await sha256Hex(token))
    .first<{ last_seen_at: string }>()
  return row?.last_seen_at ?? null
}

describe('SessionStore', () => {
  it('creates a session and resolves it, storing only the hash', async () => {
    const { token, expiresAt, absoluteExpiresAt } = await sessions.create(userId)
    expect(expiresAt).toBe(new Date(T0 + 7 * DAY).toISOString())
    expect(absoluteExpiresAt).toBe(new Date(T0 + 30 * DAY).toISOString())
    expect(await sessions.resolve(token)).toEqual({ userId })
    const rows = await env.DB.prepare('SELECT token_hash FROM np_sessions').all<{
      token_hash: string
    }>()
    expect(rows.results).toEqual([{ token_hash: await sha256Hex(token) }])
  })

  it('returns null for an unknown token', async () => {
    expect(await sessions.resolve('nope')).toBeNull()
  })

  it('refreshes after an hour and does not write again within the hour', async () => {
    const { token } = await sessions.create(userId)
    clock = T0 + 6 * DAY
    expect(await sessions.resolve(token)).toEqual({ userId })
    expect(await lastSeen(token)).toBe(now())
    const seen = now()
    clock += 10 * MIN
    expect(await sessions.resolve(token)).toEqual({ userId })
    expect(await lastSeen(token)).toBe(seen)
  })

  it('does not refresh within the first hour', async () => {
    const { token } = await sessions.create(userId)
    clock = T0 + 30 * MIN
    await sessions.resolve(token)
    expect(await lastSeen(token)).toBe(new Date(T0).toISOString())
  })

  it('expires after 7 idle days', async () => {
    const { token } = await sessions.create(userId)
    clock = T0 + 7 * DAY + MIN
    expect(await sessions.resolve(token)).toBeNull()
  })

  it('expires at the absolute limit even when used daily', async () => {
    const { token } = await sessions.create(userId)
    for (let d = 1; d <= 29; d++) {
      clock = T0 + d * DAY
      expect(await sessions.resolve(token)).toEqual({ userId })
    }
    clock = T0 + 30 * DAY + MIN
    expect(await sessions.resolve(token)).toBeNull()
  })

  it('never extends expiry past the absolute limit', async () => {
    const { token } = await sessions.create(userId)
    for (let d = 1; d <= 27; d++) {
      clock = T0 + d * DAY
      await sessions.resolve(token)
    }
    const row = await env.DB.prepare(
      'SELECT expires_at, absolute_expires_at FROM np_sessions',
    ).first<{
      expires_at: string
      absolute_expires_at: string
    }>()
    expect(row?.expires_at).toBe(row?.absolute_expires_at)
  })

  it('resolves to null for a disabled or deleted user', async () => {
    const { token } = await sessions.create(userId)
    await users.update(userId, { disabled: true })
    expect(await sessions.resolve(token)).toBeNull()
    await users.update(userId, { disabled: false })
    expect(await sessions.resolve(token)).toEqual({ userId })
    await env.DB.prepare('DELETE FROM np_users WHERE id = ?').bind(userId).run()
    expect(await sessions.resolve(token)).toBeNull()
  })

  it('delete removes one session', async () => {
    const { token } = await sessions.create(userId)
    await sessions.delete(token)
    expect(await sessions.resolve(token)).toBeNull()
  })

  it('deleteForUser keeps only the excepted token', async () => {
    const a = await sessions.create(userId)
    const b = await sessions.create(userId)
    await sessions.deleteForUser(userId, b.token)
    expect(await sessions.resolve(a.token)).toBeNull()
    expect(await sessions.resolve(b.token)).toEqual({ userId })
    await sessions.deleteForUser(userId)
    expect(await sessions.resolve(b.token)).toBeNull()
  })
})

describe('session cookies', () => {
  it('builds the Set-Cookie value', () => {
    expect(sessionCookie('abc', '2026-12-01T00:00:00.000Z')).toBe(
      '__Host-np_session=abc; HttpOnly; Secure; SameSite=Lax; Path=/; Expires=Tue, 01 Dec 2026 00:00:00 GMT',
    )
  })

  it('builds the clearing cookie', () => {
    expect(clearSessionCookie()).toBe(
      '__Host-np_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0',
    )
  })

  it('reads the cookie from a header', () => {
    expect(readSessionCookie('a=1; __Host-np_session=xyz; b=2')).toBe('xyz')
    // The old cookie name is not read: a cookie without the __Host- prefix can be set by a
    // sibling subdomain.
    expect(readSessionCookie('np_session=old; __Host-np_session=xyz')).toBe('xyz')
    expect(readSessionCookie('np_session=old')).toBeNull()
    expect(readSessionCookie('a=1')).toBeNull()
    expect(readSessionCookie(undefined)).toBeNull()
  })
})

describe('LoginThrottle', () => {
  const pair = 'pair:a@b.c|1.2.3.4'
  const ip = 'ip:1.2.3.4'
  const email = 'email:a@b.c'
  const open = { locked: false, retryAfterSeconds: 0, turnstileRequired: false }

  async function row(key: string) {
    return env.DB.prepare(
      'SELECT failures, window_start, locked_until FROM np_login_attempts WHERE key = ?',
    )
      .bind(key)
      .first<{ failures: number; window_start: string; locked_until: string | null }>()
  }

  it('counts every attempt and refuses the one past lockAt, locking for 15 minutes', async () => {
    for (let i = 1; i <= 10; i++) expect(await throttle.reserve([pair, ip]), `#${i}`).toEqual(open)
    expect(await throttle.reserve([pair, ip])).toEqual({
      locked: true,
      retryAfterSeconds: 900,
      turnstileRequired: false,
    })
    expect(await row(pair)).toEqual({
      failures: 11,
      window_start: now(),
      locked_until: new Date(T0 + 15 * MIN).toISOString(),
    })
  })

  it('neither counts nor extends the lock during it, and starts over once it has passed', async () => {
    for (let i = 0; i < 11; i++) await throttle.reserve([pair])
    clock = T0 + 10 * MIN
    expect(await throttle.reserve([pair])).toEqual({
      locked: true,
      retryAfterSeconds: 300,
      turnstileRequired: false,
    })
    expect((await row(pair))?.failures).toBe(11)
    clock = T0 + 15 * MIN
    expect(await throttle.reserve([pair])).toEqual(open)
    expect(await row(pair)).toEqual({ failures: 1, window_start: now(), locked_until: null })
  })

  it('restarts a count whose window has expired', async () => {
    for (let i = 0; i < 9; i++) await throttle.reserve([pair])
    clock = T0 + 16 * MIN
    expect(await throttle.reserve([pair])).toEqual(open)
    expect(await row(pair)).toEqual({ failures: 1, window_start: now(), locked_until: null })
  })

  it('asks for Turnstile on a soft key after turnstileAt attempts, and never locks it', async () => {
    for (let i = 1; i <= 5; i++) expect(await throttle.reserve([], [email]), `#${i}`).toEqual(open)
    for (let i = 6; i <= 30; i++) {
      expect(await throttle.reserve([], [email]), `#${i}`).toEqual({
        locked: false,
        retryAfterSeconds: 0,
        turnstileRequired: true,
      })
    }
    expect((await row(email))?.locked_until).toBeNull()
  })

  it('refuses when any lock key is locked, with the longest lock', async () => {
    for (let i = 0; i < 11; i++) await throttle.reserve([pair])
    clock = T0 + 5 * MIN
    for (let i = 0; i < 11; i++) await throttle.reserve([ip])
    expect(await throttle.reserve([pair, ip], [email])).toEqual({
      locked: true,
      retryAfterSeconds: 900,
      turnstileRequired: false,
    })
    expect(await throttle.reserve(['ip:5.6.7.8'])).toEqual(open)
  })

  it('takes its window, limits and lock time from the options', async () => {
    const forms = new LoginThrottle(env.DB, now, {
      windowMinutes: 10,
      turnstileAt: 1,
      lockAt: 3,
      lockMinutes: 5,
    })
    const key = 'form:contact|ip:1.2.3.4'
    for (let i = 1; i <= 3; i++) expect((await forms.reserve([key])).locked, `#${i}`).toBe(false)
    expect(await forms.reserve([key])).toEqual({
      locked: true,
      retryAfterSeconds: 300,
      turnstileRequired: false,
    })
    clock = T0 + 5 * MIN
    expect((await forms.reserve([key])).locked).toBe(false)
    expect((await forms.reserve([], ['soft'])).turnstileRequired).toBe(false)
    expect((await forms.reserve([], ['soft'])).turnstileRequired).toBe(true)
    clock = T0 + 15 * MIN
    expect((await forms.reserve([], ['soft'])).turnstileRequired).toBe(false)
  })

  it('succeeded deletes the cleared keys and gives one attempt back on the released ones', async () => {
    for (let i = 0; i < 3; i++) await throttle.reserve([pair, ip], [email])
    await throttle.succeeded([pair, email], [ip])
    expect(await row(pair)).toBeNull()
    expect(await row(email)).toBeNull()
    expect((await row(ip))?.failures).toBe(2)
    await throttle.succeeded([], [ip, ip, ip, 'ip:absent'])
    expect((await row(ip))?.failures).toBe(0)
    expect(await row('ip:absent')).toBeNull()
  })

  describe('backoff keys', () => {
    /** One attempt on the backoff key `email` only. */
    const attempt = () => throttle.reserve([], [], [email])
    const refused = (retryAfterSeconds: number) => ({
      locked: true,
      retryAfterSeconds,
      turnstileRequired: true,
    })

    it('allow 10 attempts, then let each one through but back off 30, 60, 120 s after it', async () => {
      for (let i = 1; i <= 5; i++) expect(await attempt(), `#${i}`).toEqual(open)
      for (let i = 6; i <= 11; i++) {
        expect((await attempt()).locked, `#${i}`).toBe(false)
      }
      expect(await row(email)).toEqual({
        failures: 11,
        window_start: now(),
        locked_until: new Date(clock + 30_000).toISOString(),
      })
      // During the backoff an attempt is refused and changes nothing.
      expect(await attempt()).toEqual(refused(30))
      clock += 29_000
      expect(await attempt()).toEqual(refused(1))
      expect((await row(email))?.failures).toBe(11)

      clock = T0 + 30_000
      expect((await attempt()).locked).toBe(false)
      expect(await row(email)).toEqual({
        failures: 12,
        window_start: new Date(T0).toISOString(),
        locked_until: new Date(clock + 60_000).toISOString(),
      })
      expect(await attempt()).toEqual(refused(60))
      clock += 60_000
      expect((await attempt()).locked).toBe(false)
      expect(await attempt()).toEqual(refused(120))
    })

    it('cap the backoff at 900 s', async () => {
      for (const failures of [14, 15, 16, 40]) {
        await env.DB.prepare(
          'INSERT OR REPLACE INTO np_login_attempts (key, failures, window_start, locked_until) VALUES (?, ?, ?, NULL)',
        )
          .bind(email, failures, now())
          .run()
        expect((await attempt()).locked, `#${failures + 1}`).toBe(false)
        const seconds = Math.min(900, 30 * 2 ** (failures - 10))
        expect((await row(email))?.locked_until, `#${failures + 1}`).toBe(
          new Date(clock + seconds * 1000).toISOString(),
        )
      }
    })

    it('restart only when the window has expired, never when the backoff passes', async () => {
      for (let i = 0; i < 11; i++) await attempt()
      clock = T0 + 31_000
      await attempt()
      expect((await row(email))?.failures).toBe(12)
      clock = T0 + 15 * MIN
      expect(await attempt()).toEqual(open)
      expect(await row(email)).toEqual({ failures: 1, window_start: now(), locked_until: null })
    })

    it('refuse with the longest wait across lock and backoff keys, and count like soft keys', async () => {
      for (let i = 0; i < 11; i++) await attempt()
      expect(await throttle.reserve([pair], [], [email])).toEqual(refused(30))
      expect((await row(pair))?.failures).toBe(1)
      expect((await throttle.reserve([], [], ['email:other'])).turnstileRequired).toBe(false)
    })

    it('are cleared by succeeded', async () => {
      for (let i = 0; i < 11; i++) await attempt()
      await throttle.succeeded([email], [])
      expect(await attempt()).toEqual(open)
    })
  })

  it('counts 30 concurrent attempts exactly', async () => {
    const states = await Promise.all(
      Array.from({ length: 30 }, () => throttle.reserve([pair, ip], [email])),
    )
    expect(states.filter((s) => !s.locked)).toHaveLength(10)
    // The 11th locked the pair; the attempts refused during the lock left it as it was.
    expect((await row(pair))?.failures).toBe(11)
  })
})

describe('ipKey', () => {
  it('keeps an IPv4 address and names a missing one', () => {
    expect(ipKey('203.0.113.7')).toBe('ip:203.0.113.7')
    expect(ipKey(null)).toBe('ip:unknown')
    expect(ipKey('')).toBe('ip:unknown')
  })

  it('reduces an IPv6 address to its /64 prefix', () => {
    const a = ipKey('2001:db8:0:1::1')
    expect(a).toBe('ip:2001:db8:0:1::/64')
    expect(ipKey('2001:0DB8:0000:0001:ffff:eeee:dddd:cccc')).toBe(a)
    expect(ipKey('2001:db8:0:1:1:2:3.4.5.6')).toBe(a)
    expect(ipKey('2001:db8::')).toBe('ip:2001:db8:0:0::/64')
    expect(ipKey('::1')).toBe('ip:0:0:0:0::/64')
    expect(ipKey('2001:db8:0:2::1')).not.toBe(a)
  })

  it('treats an IPv4-mapped IPv6 address as IPv4, and anything malformed as unknown', () => {
    expect(ipKey('::ffff:203.0.113.7')).toBe('ip:203.0.113.7')
    for (const bad of ['nope', '1:2:3', '2001:db8::1::2', '1.2.3.999', 'g::1', '1.2.3.4::']) {
      expect(ipKey(bad), bad).toBe('ip:unknown')
    }
  })
})
