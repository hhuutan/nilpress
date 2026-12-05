/**
 * The admin bootstrap and schema API shapes. Types only, shared with the admin app through
 * `@nilpress/core/shared`: keep this file free of imports that reach `hono` or the site code.
 */
import type { User } from '../auth/user'
import type { FieldKind } from '../fields/types'

/** A label: one string, or locale → string. */
export type Labels = string | Record<string, string>

/** `GET /api/v1/admin/bootstrap`: what the sign-in screen needs, for anyone. */
export type AdminBootstrap = {
  site: { name: string; url: string }
  locales: { default: string; available: string[]; homePaths: Record<string, string> }
  auth: {
    /** `ready` with both Turnstile keys, `misconfigured` with the secret alone, else `off`. */
    turnstile: 'ready' | 'misconfigured' | 'off'
    turnstileSiteKey: string | null
    /** Passkeys work only on the site host (their relying party). */
    passkeys: boolean
  }
  adminLocales: ['en', 'vi']
}

/** The kind of an admin field: a field kind, or `attachments` in forms. */
export type AdminFieldKind = FieldKind | 'attachments'

/** A field as the admin renders it, with its defaults resolved. */
export type AdminField = {
  name: string
  kind: AdminFieldKind
  label: Labels
  help: Labels | null
  required: boolean
  localized: boolean
  /** Resolved limits: text 500, textarea 20000 and slug 200 characters, images 100 items. */
  constraints: {
    maxLength?: number
    min?: number
    max?: number
    integer?: boolean
    maxItems?: number
    pattern?: { source: string; flags: string }
  }
  format?: 'phone'
  widget?: 'string-list' | 'hidden'
  /** Theme options only: the value used while none is saved. */
  default?: unknown
  /** Select options; the label is the option's label, else its value. */
  options?: { value: string; label: Labels }[]
  to?: string
  many?: boolean
  from?: string
  accept?: string[]
  fields?: AdminField[]
}

export type AdminCollection = {
  name: string
  label: Labels
  singleton: boolean
  builtin: 'site' | 'theme' | null
  drafts: boolean
  localized: boolean
  fallback: 'hide' | 'default'
  access: Record<'read' | 'create' | 'update' | 'delete' | 'publish', string>
  /** The item route pattern per locale, e.g. `{ en: '/projects/:slug', vi: '/vi/du-an/:slug' }`. */
  itemPaths: Record<string, string> | null
  titleField: string | null
  slugField: string | null
  searchable: boolean
  fields: AdminField[]
}

export type AdminForm = {
  name: string
  label: Labels
  fields: AdminField[]
  statuses: { key: string; label: Labels }[]
  initialStatus: string
  access: Record<'read' | 'update' | 'delete', string>
}

/** `GET /api/v1/admin/schema`: the resolved config as the signed-in caller may use it. */
export type AdminSchema = {
  /** `hasPassword` is false for a passkey-only user, who is not asked to confirm a password. */
  me: { user: User; permissions: string[]; hasPassword: boolean }
  /** Collections and singletons the caller can read, update or publish (non-public access). */
  collections: AdminCollection[]
  /** Forms the caller can read. */
  forms: AdminForm[]
  /** Every known permission, for the role editor. */
  permissions: string[]
  cache: { mode: 'purge' | 'short-ttl'; lastFailure: { at: string; status: number } | null }
  media: { publicBaseUrl: string | null; fileTypes: string[] }
}
