import { CLIENT_KDF, deriveClientKey, type User } from '@nilpress/core/shared'
import { ApiFailure, post } from './api'
import { t } from './i18n'
import { bootstrap, loadPasswordSalt, passwordSalt } from './session'
import { credentialToJson, type GetOptionsJson, toGetOptions } from './webauthn'

export type SignedIn = { user: User; permissions: string[] }

/**
 * Signs in with email and password. The password never leaves the browser: it asks for the
 * account's salt, derives the key (PBKDF2, a few hundred ms) and sends only that. Throws
 * `ApiFailure` (`invalid_credentials`, `too_many_attempts`, `turnstile_required`,
 * `password_reset_required`).
 */
export async function signInWithPassword(
  email: string,
  password: string,
  turnstileToken?: string,
): Promise<SignedIn> {
  const { salt } = await post<{ salt: string }>('/auth/salt', { email })
  const key = await deriveClientKey(password, salt)
  const signedIn = await post<SignedIn>('/auth/login', {
    email,
    key,
    ...(turnstileToken === undefined ? {} : { turnstileToken }),
  })
  passwordSalt.value = salt
  return signedIn
}

/** A new credential for `password`: a random salt and the key derived from it. */
export async function newCredential(password: string): Promise<{ salt: string; key: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(CLIENT_KDF.saltBytes))
  const salt = btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
  return { salt, key: await deriveClientKey(password, salt) }
}

/**
 * The `currentKey` a re-authentication sends for the caller's current password, derived with
 * the caller's own salt. A pre-release password hash has a salt too: the key is derived and the
 * server answers `password_reset_required`. No salt means the server holds no password it can
 * read for the caller, so there is no key to derive: this throws `password_reset_required`
 * itself, without a request.
 */
export async function currentKey(password: string): Promise<string> {
  const salt = await loadPasswordSalt()
  if (salt === null) {
    throw new ApiFailure(401, 'password_reset_required', 'The password must be reset')
  }
  return deriveClientKey(password, salt)
}

/** Whether this browser can sign in with a passkey and the site allows it. */
export function passkeysAvailable(): boolean {
  return bootstrap.value?.auth.passkeys === true && typeof PublicKeyCredential !== 'undefined'
}

/** Signs in with a passkey. Throws `DOMException` when the user cancels the browser prompt. */
export async function signInWithPasskey(): Promise<SignedIn> {
  const options = await post<GetOptionsJson>('/auth/passkeys/login/options')
  const credential = (await navigator.credentials.get({
    publicKey: toGetOptions(options),
  })) as PublicKeyCredential | null
  if (credential === null) throw new DOMException('Cancelled', 'NotAllowedError')
  passwordSalt.value = null
  return post<SignedIn>('/auth/passkeys/login/verify', credentialToJson(credential))
}

/** True when the user dismissed the browser's passkey prompt: nothing to report. */
export function isCancelled(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'NotAllowedError' || error.name === 'AbortError')
  )
}

/**
 * The text for a failed sign-in, shared by the login page and the session dialog. A 429 turns
 * `Retry-After` into whole minutes.
 */
export function signInError(error: unknown): string {
  if (error instanceof ApiFailure) {
    if (error.code === 'invalid_credentials') return t('login.invalid')
    if (error.code === 'too_many_attempts') {
      if (error.retryAfter === null) return t('login.locked_unknown')
      const minutes = Math.max(1, Math.ceil(error.retryAfter / 60))
      return t(minutes === 1 ? 'login.locked_one' : 'login.locked', { minutes })
    }
    if (error.code === 'turnstile_required') return t('login.turnstile_failed')
    if (error.code === 'password_reset_required') return t('account.password.legacy')
    if (error.status === 0) return t('error.network')
  }
  return t('error.generic')
}

/** Ends the session on the server. */
export function signOut(): Promise<void> {
  passwordSalt.value = null
  return post<void>('/auth/logout')
}
