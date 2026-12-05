import type { AdminBootstrap, AdminCollection, AdminForm, AdminSchema } from '@nilpress/core/shared'
import type { vi } from 'vitest'
import { bootstrap, me, passwordSalt, schema } from '../src/lib/session'

/** The salt of every test user's password (16 bytes, base64url). */
export const SALT = 'AAECAwQFBgcICQoLDA0ODw'

const access = (name: string) => ({
  read: `${name}.read`,
  create: `${name}.create`,
  update: `${name}.update`,
  delete: `${name}.delete`,
  publish: `${name}.publish`,
})

export function collection(name: string, extra: Partial<AdminCollection> = {}): AdminCollection {
  return {
    name,
    label: name.charAt(0).toUpperCase() + name.slice(1),
    singleton: false,
    builtin: null,
    drafts: true,
    localized: false,
    fallback: 'hide',
    access: access(name),
    itemPaths: null,
    titleField: 'title',
    slugField: 'slug',
    searchable: true,
    fields: [],
    ...extra,
  }
}

export const quoteForm: AdminForm = {
  name: 'quote',
  label: 'Quote requests',
  fields: [],
  statuses: [
    { key: 'new', label: 'New' },
    { key: 'done', label: 'Done' },
  ],
  initialStatus: 'new',
  access: { read: 'forms.quote.read', update: 'forms.quote.update', delete: 'forms.quote.delete' },
}

/** Signs a user in with the given permissions and schema parts. */
export function signIn(
  permissions: string[],
  parts: Partial<AdminSchema> = {},
  role = 'owner',
): void {
  const user = {
    id: 'u1',
    email: 'linh@example.test',
    name: 'Linh',
    disabled: false,
    roles: [role],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }
  const loaded: AdminSchema = {
    me: { user, permissions, hasPassword: true },
    collections: [
      collection('projects'),
      collection('home', { singleton: true }),
      collection('site', { singleton: true, builtin: 'site' }),
    ],
    forms: [quoteForm],
    permissions: [],
    cache: { mode: 'purge', lastFailure: null },
    media: { publicBaseUrl: null, fileTypes: [] },
    ...parts,
  }
  me.value = loaded.me
  passwordSalt.value = SALT
  schema.value = loaded
  bootstrap.value = {
    site: { name: 'Riverside Renovations', url: 'https://riverside.example' },
    locales: { default: 'en', available: ['en'], homePaths: { en: '/' } },
    auth: { turnstile: 'off', turnstileSiteKey: null, passkeys: false },
    adminLocales: ['en', 'vi'],
  } satisfies AdminBootstrap
}

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** The reply of `POST /auth/salt`. */
export const saltReply = () =>
  json(200, { salt: SALT, iterations: 600000, algorithm: 'pbkdf2-sha256' })

type Fetch = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Wraps a fetch stub (whose implementation a test may still change) and tells when a request
 * arrives: `arrived('POST', '/api/v1/users')` resolves once that request has reached the stub,
 * at once if it already has (`n`: the n-th such request). For a request sent after a key
 * derivation (PBKDF2, 600,000 iterations): how long that takes depends on the machine, and on a
 * loaded runner it outlasts the 1 s of a `waitFor` or `findBy`.
 */
export function watchRequests(stub: Fetch | ReturnType<typeof vi.fn>): {
  fetch: Fetch
  arrived: (method: string, url: string, n?: number) => Promise<void>
} {
  const seen: string[] = []
  let waiting: { key: string; n: number; done: () => void }[] = []
  const count = (key: string) => seen.filter((k) => k === key).length
  return {
    fetch: (url, init) => {
      seen.push(`${init?.method ?? 'GET'} ${url}`)
      const ready = waiting.filter((w) => count(w.key) >= w.n)
      waiting = waiting.filter((w) => !ready.includes(w))
      for (const w of ready) w.done()
      return (stub as Fetch)(url, init)
    },
    arrived: (method, url, n = 1) => {
      const key = `${method} ${url}`
      if (count(key) >= n) return Promise.resolve()
      return new Promise((done) => waiting.push({ key, n, done }))
    },
  }
}
