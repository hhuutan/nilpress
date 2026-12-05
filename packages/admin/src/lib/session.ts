import type { AdminBootstrap, AdminSchema } from '@nilpress/core/shared'
import { signal } from '@preact/signals'
import { type ApiFailure, get } from './api'

/** Who is signed in and what they may use; null while signed out or not loaded. */
export const me = signal<AdminSchema['me'] | null>(null)
export const schema = signal<AdminSchema | null>(null)
export const bootstrap = signal<AdminBootstrap | null>(null)
/**
 * The salt of the signed-in user's password (null for a passkey-only user, or before it is
 * loaded from `/auth/me`): what a re-authentication derives its `currentKey` with.
 */
export const passwordSalt = signal<string | null>(null)
/** True while a call got a 401 and waits for the sign-in dialog. */
export const expired = signal(false)

type Waiter = { resolve: () => void; reject: (failure: ApiFailure) => void; failure: ApiFailure }
let waiters: Waiter[] = []

/** Keeps a call that got a 401 pending until `resume()` or `abandon()`. Used by the API client. */
export function hold(failure: ApiFailure): Promise<void> {
  expired.value = true
  return new Promise((resolve, reject) => {
    waiters.push({ resolve, reject, failure })
  })
}

/** The sign-in dialog succeeded: every pending call is retried once. */
export function resume(): void {
  const pending = waiters
  waiters = []
  expired.value = false
  for (const w of pending) w.resolve()
}

/** The user gave up signing in: every pending call fails with its 401. */
export function abandon(): void {
  const pending = waiters
  waiters = []
  expired.value = false
  for (const w of pending) w.reject(w.failure)
}

/** The salt of the caller's password: the loaded one, else from `GET /auth/me`; null without one. */
export async function loadPasswordSalt(): Promise<string | null> {
  if (passwordSalt.value !== null) return passwordSalt.value
  const own = await get<{ passwordSalt: string | null }>('/auth/me')
  passwordSalt.value = own.passwordSalt
  return own.passwordSalt
}

/**
 * Loads the bootstrap (anyone) and then the schema (signed in). A signed-out caller ends with
 * `me` and `schema` null; the 401 never opens the sign-in dialog here.
 */
export async function loadSession(): Promise<void> {
  bootstrap.value = await get<AdminBootstrap>('/admin/bootstrap')
  try {
    const loaded = await get<AdminSchema>('/admin/schema', undefined, { holdOn401: false })
    schema.value = loaded
    me.value = loaded.me
  } catch (error) {
    if ((error as ApiFailure).status !== 401) throw error
    schema.value = null
    me.value = null
    passwordSalt.value = null
  }
}

/** The `session` namespace as the brief names it. */
export const session = {
  me,
  schema,
  bootstrap,
  expired,
  passwordSalt,
  loadSession,
  loadPasswordSalt,
  resume,
  abandon,
}
