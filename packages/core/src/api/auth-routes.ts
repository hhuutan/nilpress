import { type Context, Hono } from 'hono'
import type { NilpressAppEnv } from '../app'
import { CLIENT_KDF } from '../auth/client-kdf'
import {
  checkCredentialParts,
  checkVerifier,
  DUMMY_VERIFIER,
  makeVerifier,
  needsPepper,
  pepperOf,
  saltOf,
} from '../auth/password'
import { covers } from '../auth/principal'
import { permissionIssue } from '../auth/roles'
import { clearSessionCookie, SessionStore, sessionCookie } from '../auth/sessions'
import { batchWithSiteSecret, fakeSalt } from '../auth/site-secret'
import { ipKey, ipPart, LoginThrottle } from '../auth/throttle'
import { TokenStore } from '../auth/tokens'
import type { verifyTurnstile } from '../auth/turnstile'
import { checkEmail, passwordHashOf, permissionSet, UserStore } from '../auth/users'
import type { ResolvedConfig } from '../content/resolve'
import { jsonBody } from './body'
import { ApiError } from './errors'
import { confirmPassword, passwordResetRequired } from './reauth'

type Ctx = Context<NilpressAppEnv>
type Issue = { path: string; code: string }

/** Creates a session for a user, sets its cookie and answers 200 `{ user, permissions }`. */
export type StartSession = (c: Ctx, userId: string) => Promise<Response>

export type AuthRoutesOptions = {
  now: () => string
  verifyTurnstile: typeof verifyTurnstile
}

const TOKEN_NAME_MAX = 100

const invalidCredentials = () => new ApiError('invalid_credentials', 'Invalid email or password')
const badRequest = (message: string) => new ApiError('bad_request', message)

const sorted = (permissions: ReadonlySet<string>): string[] => [...permissions].sort()

/** The session holder's id and session token: 401 when anonymous, 403 for any other method. */
export function requireSession(c: Ctx): { userId: string; sessionToken: string } {
  const principal = c.get('principal')
  if (principal.kind === 'anonymous') throw new ApiError('unauthorized', 'Sign in first')
  const sessionToken = c.get('sessionToken')
  if (c.get('authMethod') !== 'session' || sessionToken === null) {
    throw new ApiError('forbidden', 'This needs a signed-in session, not an API token')
  }
  return { userId: principal.id, sessionToken }
}

/** Validates a `POST /tokens` body; `expiresAt` must lie after `now` and is normalized. */
function tokenInput(
  body: Record<string, unknown>,
  now: string,
): { name: string; permissions: string[]; expiresAt: string | null } {
  const issues: Issue[] = []
  const { name, permissions, expiresAt } = body

  let cleanName = ''
  if (typeof name !== 'string') issues.push({ path: 'name', code: 'type' })
  else if (name.trim() === '') issues.push({ path: 'name', code: 'required' })
  else if (name.trim().length > TOKEN_NAME_MAX) issues.push({ path: 'name', code: 'max_length' })
  else cleanName = name.trim()

  let cleanPermissions: string[] = []
  if (!Array.isArray(permissions)) issues.push({ path: 'permissions', code: 'type' })
  else {
    permissions.forEach((p, i) => {
      const code = typeof p === 'string' ? permissionIssue(p) : 'type'
      if (code !== null) issues.push({ path: `permissions.${i}`, code })
    })
    cleanPermissions = [...new Set(permissions as string[])]
  }

  let cleanExpiresAt: string | null = null
  if (expiresAt !== undefined && expiresAt !== null) {
    const ms = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN
    if (Number.isNaN(ms)) issues.push({ path: 'expiresAt', code: 'type' })
    else if (ms <= Date.parse(now)) issues.push({ path: 'expiresAt', code: 'past' })
    else cleanExpiresAt = new Date(ms).toISOString()
  }

  if (issues.length > 0) {
    throw new ApiError('validation_failed', 'Invalid API token', { details: issues })
  }
  return { name: cleanName, permissions: cleanPermissions, expiresAt: cleanExpiresAt }
}

/**
 * The `StartSession` helper shared by password login and the other sign-in methods. One D1
 * call: the session (inserted only for an enabled user), the user and their permissions.
 */
export function sessionStarter(
  config: ResolvedConfig,
  now: () => string,
  method: string,
): StartSession {
  return async (c, userId) => {
    const db = c.env.DB
    const users = new UserStore(db, config.auth, now)
    const { token, absoluteExpiresAt, statement } = await new SessionStore(
      db,
      config.auth,
      now,
    ).createStatement(userId)
    const [created, userRow, roles, permissions] = await db.batch<Record<string, unknown>>([
      statement,
      ...users.getStatements(userId),
      users.permissionsStatement({ id: userId }),
    ])
    const user = users.readUser([userRow, roles] as D1Result[])
    if ((created?.meta.changes ?? 0) === 0 || user === null || user.disabled) {
      throw new ApiError('unauthorized', 'Unknown user')
    }
    // The server enforces the sliding idle expiry; the cookie lives until the absolute one.
    c.header('set-cookie', sessionCookie(token, absoluteExpiresAt))
    c.get('emit')({ type: 'auth.login', userId, method })
    return c.json({ user, permissions: sorted(permissionSet(permissions?.results ?? [])) })
  }
}

/**
 * Sign-in, session and API token routes. Mount under `/api/v1/auth`; expects the `principal`,
 * `authMethod` and `sessionToken` variables to be set.
 */
export function authRoutes(config: ResolvedConfig, opts: AuthRoutesOptions): Hono<NilpressAppEnv> {
  const { now } = opts
  const startSession = sessionStarter(config, now, 'password')
  const routes = new Hono<NilpressAppEnv>()

  /**
   * The salt to derive a sign-in key with, and how (`CLIENT_KDF`). An email without a password
   * (unknown, malformed, or a passkey-only user) gets a fake salt that is stable, keyed with the
   * site secret, so the answer does not tell whether an account exists. Every email costs the
   * same: one D1 call (the user's password, with the site secret on the isolate's first use)
   * and one HMAC.
   */
  routes.post('/salt', async (c) => {
    const { email } = await jsonBody(c)
    if (typeof email !== 'string') throw badRequest('email must be a string')
    // A malformed email looks up '' (no account has it): the same statement, without binding
    // an arbitrary value.
    const issues: Issue[] = []
    const normalized = checkEmail(email, issues)
    const db = c.env.DB
    const { secret, results } = await batchWithSiteSecret<{ password_hash: string | null }>(db, [
      db
        .prepare('SELECT password_hash FROM np_users WHERE email = ?')
        .bind(issues.length === 0 ? normalized : ''),
    ])
    // A malformed email (of any size) gets the fake salt of '': one HMAC of a fixed size.
    const fake = await fakeSalt(secret, issues.length === 0 ? normalized : '')
    const salt = saltOf(results[0]?.results[0]?.password_hash) ?? fake
    return c.json({ salt, iterations: CLIENT_KDF.iterations, algorithm: CLIENT_KDF.algorithm })
  })

  routes.post('/login', async (c) => {
    const { email, key, turnstileToken } = await jsonBody(c)
    if (typeof email !== 'string' || typeof key !== 'string') {
      throw badRequest('email and key must be strings')
    }
    if (turnstileToken !== undefined && typeof turnstileToken !== 'string') {
      throw badRequest('turnstileToken must be a string')
    }
    const db = c.env.DB
    const ip = c.req.header('cf-connecting-ip') ?? null
    // An email no account can have (too long or malformed) is never used as a throttle key,
    // so an anonymous caller cannot fill np_login_attempts with arbitrary values. The attempt
    // still costs the same lookup and HMAC and counts against the IP.
    const emailIssues: Issue[] = []
    const normalized = checkEmail(email, emailIssues)
    const addressKey = ipKey(ip)
    const accountKeys =
      emailIssues.length === 0
        ? { pair: `pair:${normalized}|${ipPart(ip)}`, email: `email:${normalized}` }
        : null
    const throttle = new LoginThrottle(c.get('aux'), now)
    const secret = c.env.TURNSTILE_SECRET_KEY

    // Counted before anything is verified, so parallel attempts cannot pass the limit. The
    // (email, IP) pair and the IP lock. The email alone never locks, so nobody can lock an
    // account out from elsewhere: it asks for Turnstile when Turnstile is configured, and
    // otherwise backs off (30 s after 10 failures, doubling up to 15 minutes).
    const emailKeys = accountKeys === null ? [] : [accountKeys.email]
    const state = await throttle.reserve(
      accountKeys === null ? [addressKey] : [accountKeys.pair, addressKey],
      secret ? emailKeys : [],
      secret ? [] : emailKeys,
    )
    if (state.locked) {
      throw new ApiError('too_many_attempts', 'Too many failed sign-in attempts', {
        retryAfterSeconds: state.retryAfterSeconds,
      })
    }
    if (state.turnstileRequired && secret) {
      if (!turnstileToken || !(await opts.verifyTurnstile(secret, turnstileToken, ip))) {
        throw new ApiError('turnstile_required', 'Complete the Turnstile challenge')
      }
    }

    // The same lookup and exactly one HMAC whatever the outcome: an unknown or malformed email
    // (a malformed one looks up '', which no account has) or a user without a password is
    // checked against a dummy verifier, and a disabled user is checked before being refused,
    // so neither is told apart by timing or response. A match against the dummy never signs
    // anyone in.
    const users = new UserStore(db, config.auth, now)
    const user = await users.getByEmail(accountKeys === null ? '' : normalized)
    const real = user?.passwordHash ?? null
    const pepper = pepperOf(c.env)
    const result = await checkVerifier(key, real ?? DUMMY_VERIFIER, pepper)
    if (result === 'legacy') {
      // A pre-release hash cannot be checked without PBKDF2. Not a failure: the attempt is
      // given back on every key it was counted on.
      await throttle.succeeded(
        [],
        accountKeys === null ? [addressKey] : [accountKeys.pair, accountKeys.email, addressKey],
      )
      throw passwordResetRequired()
    }
    if (
      result !== 'ok' ||
      real === null ||
      user === null ||
      user.disabled ||
      accountKeys === null
    ) {
      throw invalidCredentials()
    }

    await throttle.succeeded([accountKeys.pair, accountKeys.email], [addressKey])
    // A verifier written without the pepper (by the CLI, or before it was set) is rewritten
    // with it, after the response.
    if (needsPepper(real, pepper)) {
      const peppered = await makeVerifier(key, saltOf(real) as string, pepper)
      c.get('defer').add('main', users.rehashStatement(user.id, real, peppered))
    }
    return startSession(c, user.id)
  })

  routes.post('/logout', async (c) => {
    const sessionToken = c.get('sessionToken')
    if (sessionToken !== null) {
      await new SessionStore(c.env.DB, config.auth, now).delete(sessionToken)
    }
    c.header('set-cookie', clearSessionCookie())
    const principal = c.get('principal')
    if (sessionToken !== null && principal.kind !== 'anonymous') {
      c.get('emit')({ type: 'auth.logout', userId: principal.id })
    }
    return c.body(null, 204)
  })

  routes.get('/me', async (c) => {
    const principal = c.get('principal')
    if (principal.kind === 'anonymous') throw new ApiError('unauthorized', 'Sign in first')
    const user = await new UserStore(c.env.DB, config.auth, now).get(principal.id)
    if (user === null) throw new ApiError('unauthorized', 'Sign in first')
    const hash = await passwordHashOf(c.env.DB, user.id)
    return c.json({
      user,
      permissions: sorted(principal.permissions),
      authMethod: c.get('authMethod'),
      hasPassword: hash !== null,
      // The caller's own salt, to derive the key a re-authentication asks for.
      passwordSalt: saltOf(hash),
    })
  })

  routes.post('/password', async (c) => {
    const { userId, sessionToken } = requireSession(c)
    const { currentKey, newSalt, newKey } = await jsonBody(c)
    if (
      typeof currentKey !== 'string' ||
      typeof newSalt !== 'string' ||
      typeof newKey !== 'string'
    ) {
      throw badRequest('currentKey, newSalt and newKey must be strings')
    }
    // The password policy is the client's to enforce: the server only ever sees the key.
    const issues: Issue[] = []
    const credential = checkCredentialParts(
      newSalt,
      newKey,
      { salt: 'newSalt', key: 'newKey' },
      issues,
    )
    if (credential === null) {
      throw new ApiError('validation_failed', 'Invalid password', { details: issues })
    }
    // A user without a password (passkey-only) cannot set one here: an admin does.
    await confirmPassword(c, userId, currentKey, now, { required: true })

    // Other sessions end in the same batch; this one and the user's API tokens are kept.
    await new UserStore(c.env.DB, config.auth, now).setPassword(userId, credential, {
      pepper: pepperOf(c.env),
      keepSession: sessionToken,
    })
    c.get('emit')({ type: 'user.changed', id: userId, actor: userId, action: 'password' })
    return c.body(null, 204)
  })

  routes.get('/tokens', async (c) => {
    const { userId } = requireSession(c)
    return c.json(await new TokenStore(c.env.DB, now).list(userId))
  })

  routes.post('/tokens', async (c) => {
    const { userId } = requireSession(c)
    const body = await jsonBody(c)
    const input = tokenInput(body, now())
    const principal = c.get('principal')
    // Every permission must be covered, not merely matched: see `covers`.
    for (const permission of input.permissions) {
      if (!covers(principal, permission)) {
        throw new ApiError('forbidden', `Missing permission "${permission}"`)
      }
    }
    // A token outlives the session, so a stolen session alone must not mint one.
    await confirmPassword(c, userId, body.currentKey, now)
    const created = await new TokenStore(c.env.DB, now).create(userId, input)
    c.get('emit')({ type: 'token.changed', id: created.record.id, actor: userId, action: 'create' })
    return c.json(created, 201)
  })

  routes.delete('/tokens/:id', async (c) => {
    const { userId } = requireSession(c)
    const id = c.req.param('id')
    await new TokenStore(c.env.DB, now).revoke(userId, id)
    c.get('emit')({ type: 'token.changed', id, actor: userId, action: 'revoke' })
    return c.body(null, 204)
  })

  return routes
}
