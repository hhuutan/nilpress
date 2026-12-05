import { Hono } from 'hono'
import type { NilpressAppEnv } from '../app'
import { b64urlDecode, b64urlEncode, timingSafeEqual } from '../auth/encoding'
import { CHALLENGE_TTL_MS, ChallengeStore, PasskeyStore } from '../auth/passkeys'
import { ipKey, LoginThrottle } from '../auth/throttle'
import { UserStore } from '../auth/users'
import {
  clientDataChallenge,
  verifyAuthentication,
  verifyRegistration,
  WebAuthnError,
} from '../auth/webauthn/verify'
import type { ResolvedConfig } from '../content/resolve'
import { requireSession, sessionStarter } from './auth-routes'
import { jsonBody, optionalJsonBody } from './body'
import { ApiError } from './errors'
import { confirmPassword } from './reauth'

export type PasskeyRoutesOptions = { now: () => string }

const NAME_MAX = 100
const DEFAULT_NAME = 'Passkey'
const PUB_KEY_CRED_PARAMS = [-7, -8, -257].map((alg) => ({ type: 'public-key', alg }))
/**
 * User verification is asked for but not required (UP always is): a passkey without UV
 * still proves possession of the authenticator.
 */
const REQUIRE_USER_VERIFICATION = false

const utf8 = new TextEncoder()
const badRequest = (message: string) => new ApiError('bad_request', message)
/** One body for every failed passkey sign-in, so none tells an attacker more than another. */
const invalidPasskey = () => new ApiError('invalid_credentials', 'Invalid passkey')
const unknownChallenge = () => badRequest('Unknown, used or expired challenge')
const tooManyRequests = (retryAfterSeconds: number) =>
  new ApiError('too_many_attempts', 'Too many sign-in requests', { retryAfterSeconds })

/** Anonymous login challenges allowed per IP in the throttle window (15 minutes). */
const LOGIN_OPTIONS_PER_IP = 10
/** The throttle key counting a client's login challenge requests. */
const loginOptionsKey = (ip: string | null) => `passkey:${ipKey(ip)}`

/** `value` as an object whose `keys` are all strings, else a 400. */
function stringFields<K extends string>(
  value: unknown,
  keys: K[],
): Record<K, string> & Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badRequest('response must be an object')
  }
  const record = value as Record<string, unknown>
  for (const key of keys) {
    if (typeof record[key] !== 'string') throw badRequest(`response.${key} must be a string`)
  }
  return record as Record<K, string> & Record<string, unknown>
}

function passkeyName(name: unknown): string {
  if (name === undefined || name === null) return DEFAULT_NAME
  const issue = (code: string) =>
    new ApiError('validation_failed', 'Invalid passkey', { details: [{ path: 'name', code }] })
  if (typeof name !== 'string') throw issue('type')
  const trimmed = name.trim()
  if (trimmed.length > NAME_MAX) throw issue('max_length')
  return trimmed === '' ? DEFAULT_NAME : trimmed
}

/** The canonical base64url spelling of a submitted credential id, or null if malformed. */
function canonicalId(id: string): string | null {
  try {
    const bytes = b64urlDecode(id)
    return bytes.length === 0 ? null : b64urlEncode(bytes)
  } catch {
    return null
  }
}

/** Whether an assertion's optional `userHandle` names `userId`; absent or empty passes. */
function userHandleMatches(userHandle: unknown, userId: string): boolean {
  if (userHandle === undefined || userHandle === null || userHandle === '') return true
  if (typeof userHandle !== 'string') return false
  try {
    return timingSafeEqual(b64urlDecode(userHandle), utf8.encode(userId))
  } catch {
    return false
  }
}

/**
 * Passkey (WebAuthn) registration, sign-in and management. Mount under
 * `/api/v1/auth/passkeys`; expects the `principal`, `authMethod` and `sessionToken` variables.
 */
export function passkeyRoutes(
  config: ResolvedConfig,
  { now }: PasskeyRoutesOptions,
): Hono<NilpressAppEnv> {
  const site = new URL(config.site.url)
  const expectedOrigin = site.origin
  const rpId = site.hostname
  const startSession = sessionStarter(config, now, 'passkey')
  const routes = new Hono<NilpressAppEnv>()

  routes.post('/register/options', async (c) => {
    const { userId } = requireSession(c)
    // A passkey outlives the session, so a stolen session alone must not add one. A user
    // without a password is not asked and may send no body at all.
    const body = await optionalJsonBody(c)
    await confirmPassword(c, userId, body.currentKey, now)
    const user = await new UserStore(c.env.DB, config.auth, now).get(userId)
    if (user === null) throw new ApiError('unauthorized', 'Sign in first')
    const challenge = await new ChallengeStore(c.get('aux'), now).issue('register', userId)
    if (challenge === null) throw new Error('Registration challenges are never capped')
    const existing = await new PasskeyStore(c.env.DB, now).listForUser(userId)
    return c.json({
      challenge,
      rp: { id: rpId, name: config.site.name },
      user: {
        id: b64urlEncode(utf8.encode(userId)),
        name: user.email,
        displayName: user.name ?? user.email,
      },
      pubKeyCredParams: PUB_KEY_CRED_PARAMS,
      attestation: 'none',
      excludeCredentials: existing.map((p) => ({ type: 'public-key', id: p.id })),
      // Discoverable, so that sign-in works without an email (login/options lists no ids).
      authenticatorSelection: {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'preferred',
      },
    })
  })

  routes.post('/register/verify', async (c) => {
    const { userId } = requireSession(c)
    const body = await jsonBody(c)
    const response = stringFields(body.response, ['clientDataJSON', 'attestationObject'])
    const name = passkeyName(body.name)

    let challenge: string
    try {
      challenge = clientDataChallenge(response.clientDataJSON)
    } catch (e) {
      if (e instanceof WebAuthnError) throw badRequest(`Passkey registration failed: ${e.message}`)
      throw e
    }
    // Consumed before verifying, so a failed attempt still uses the challenge up.
    const issued = await new ChallengeStore(c.get('aux'), now).consume(challenge, 'register')
    if (issued === null || issued.userId !== userId) throw unknownChallenge()

    const credential = await verifyRegistration({
      response: {
        clientDataJSON: response.clientDataJSON,
        attestationObject: response.attestationObject,
      },
      expectedChallenge: challenge,
      expectedOrigin,
      rpId,
      requireUserVerification: REQUIRE_USER_VERIFICATION,
    }).catch((e: unknown) => {
      throw e instanceof WebAuthnError ? badRequest(`Passkey registration failed: ${e.message}`) : e
    })
    await new PasskeyStore(c.env.DB, now).add(userId, credential, name)
    c.get('emit')({ type: 'user.changed', id: userId, actor: userId, action: 'passkey.create' })
    return c.json({ id: credential.credentialId, name }, 201)
  })

  routes.post('/login/options', async (c) => {
    const ip = c.req.header('cf-connecting-ip') ?? null
    const throttle = new LoginThrottle(c.get('aux'), now, { lockAt: LOGIN_OPTIONS_PER_IP })
    const state = await throttle.reserve([loginOptionsKey(ip)])
    if (state.locked) throw tooManyRequests(state.retryAfterSeconds)
    const challenge = await new ChallengeStore(c.get('aux'), now).issue('login', null)
    if (challenge === null) throw tooManyRequests(CHALLENGE_TTL_MS / 1000)
    return c.json({ challenge, rpId, userVerification: 'preferred' })
  })

  routes.post('/login/verify', async (c) => {
    const body = await jsonBody(c)
    if (typeof body.id !== 'string') throw badRequest('id must be a string')
    const response = stringFields(body.response, [
      'clientDataJSON',
      'authenticatorData',
      'signature',
    ])

    let challenge: string
    try {
      challenge = clientDataChallenge(response.clientDataJSON)
    } catch (e) {
      if (e instanceof WebAuthnError) throw invalidPasskey()
      throw e
    }
    // Consumed before verifying, so a failed attempt still uses the challenge up.
    const issued = await new ChallengeStore(c.get('aux'), now).consume(challenge, 'login')
    if (issued === null) throw unknownChallenge()

    const passkeys = new PasskeyStore(c.env.DB, now)
    const id = canonicalId(body.id)
    const passkey = id === null ? null : await passkeys.get(id)
    if (passkey === null) throw invalidPasskey()
    const user = await new UserStore(c.env.DB, config.auth, now).get(passkey.userId)
    if (user === null || user.disabled) throw invalidPasskey()
    if (!userHandleMatches(response.userHandle, user.id)) throw invalidPasskey()

    const { newCounter } = await verifyAuthentication({
      response: {
        clientDataJSON: response.clientDataJSON,
        authenticatorData: response.authenticatorData,
        signature: response.signature,
      },
      credential: passkey,
      expectedChallenge: challenge,
      expectedOrigin,
      rpId,
      requireUserVerification: REQUIRE_USER_VERIFICATION,
    }).catch((e: unknown) => {
      throw e instanceof WebAuthnError ? invalidPasskey() : e
    })
    if (!(await passkeys.updateCounter(passkey.id, passkey.counter, newCounter))) {
      throw invalidPasskey()
    }
    const ip = c.req.header('cf-connecting-ip') ?? null
    await new LoginThrottle(c.get('aux'), now).succeeded([], [loginOptionsKey(ip)])
    return startSession(c, user.id)
  })

  routes.get('/', async (c) => {
    const { userId } = requireSession(c)
    return c.json(await new PasskeyStore(c.env.DB, now).listForUser(userId))
  })

  routes.delete('/:id', async (c) => {
    const { userId } = requireSession(c)
    await new PasskeyStore(c.env.DB, now).delete(userId, c.req.param('id'))
    c.get('emit')({ type: 'user.changed', id: userId, actor: userId, action: 'passkey.delete' })
    return c.body(null, 204)
  })

  return routes
}
