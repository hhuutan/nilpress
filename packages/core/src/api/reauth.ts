import type { Context } from 'hono'
import type { NilpressAppEnv } from '../app'
import { checkVerifier, DUMMY_VERIFIER, pepperOf } from '../auth/password'
import { LoginThrottle } from '../auth/throttle'
import { passwordHashOf } from '../auth/users'
import { ApiError } from './errors'

export type ConfirmPasswordOptions = {
  /**
   * Refuse a user without a password (401 after the same check) instead of letting them
   * through. For changing the password, which a passkey-only user cannot do.
   */
  required?: boolean
}

/** 401 `password_reset_required`: the stored password is a pre-release PBKDF2 hash. */
export const passwordResetRequired = () =>
  new ApiError(
    'password_reset_required',
    "This account's password was set by a pre-release version of Nilpress. Reset it with: nilpress user set-password --email <email>",
  )

/**
 * Asks the caller for the client-derived key of their current password before a sensitive
 * change (a new API token or passkey, a password change, creating a user or resetting one's
 * password), so that a stolen session or token alone cannot add a lasting credential. A user
 * without a password is not asked (see `required`).
 *
 * Every check is counted on `reauth:<userId>` before it is verified: 10 wrong keys in 15
 * minutes lock it for 15 minutes (429 `too_many_attempts`). A wrong key is 401
 * `invalid_credentials`; a missing or non-string one is 400 `bad_request`; a pre-release
 * password is 401 `password_reset_required` and is not counted. A match clears the key with the
 * request's deferred writes. A checked key costs one HMAC, against a dummy verifier when there
 * is no real one, so a password change by a passkey-only user is not told apart by timing.
 */
export async function confirmPassword(
  c: Context<NilpressAppEnv>,
  userId: string,
  currentKey: unknown,
  now: () => string,
  { required = false }: ConfirmPasswordOptions = {},
): Promise<void> {
  // The principal resolver read the session user's password with the session.
  const principal = c.get('principal')
  const fromSession =
    c.get('authMethod') === 'session' && principal.kind === 'user' && principal.id === userId
      ? c.get('sessionPasswordHash')
      : undefined
  const real = fromSession === undefined ? await passwordHashOf(c.env.DB, userId) : fromSession
  if (real === null && !required) return
  if (typeof currentKey !== 'string') {
    throw new ApiError('bad_request', 'currentKey must be a string')
  }
  // One key for every check of this user, so the routes cannot be played against each other.
  const key = `reauth:${userId}`
  const throttle = new LoginThrottle(c.get('aux'), now)
  const state = await throttle.reserve([key])
  if (state.locked) {
    throw new ApiError('too_many_attempts', 'Too many wrong passwords', {
      retryAfterSeconds: state.retryAfterSeconds,
    })
  }
  // Same cost with or without a password; a match against the dummy is never accepted.
  const result = await checkVerifier(currentKey, real ?? DUMMY_VERIFIER, pepperOf(c.env))
  if (result === 'legacy') {
    await throttle.succeeded([], [key])
    throw passwordResetRequired()
  }
  if (result !== 'ok' || real === null) {
    throw new ApiError('invalid_credentials', 'The current password is incorrect')
  }
  for (const stmt of throttle.succeededStatements([key], [])) c.get('defer').add('aux', stmt)
}
