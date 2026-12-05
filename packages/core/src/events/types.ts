import type { NilpressEnv } from '../app'
import type { ResolvedConfig } from '../content/resolve'
import type { ContentEvent, EntryInput } from '../content/types'

export type { ContentEvent }

/**
 * Everything Nilpress reports to plugins after a request, as plain JSON (so delivery can move
 * onto a queue later). Every `actor` is a user id, or `null` for the system.
 */
export type DomainEvent =
  | ContentEvent
  | { type: 'media.uploaded'; id: string; actor: string | null }
  | { type: 'media.updated'; id: string; actor: string | null }
  | { type: 'media.deleted'; id: string; actor: string | null; force?: boolean }
  | {
      type: 'form.submitted'
      form: string
      id: string
      data: Record<string, unknown>
      meta: { path: string | null; country: string | null }
      attachments: { field: string; count: number }[]
    }
  | { type: 'form.updated'; form: string; id: string; actor: string | null }
  | { type: 'form.deleted'; form: string; id: string; actor: string | null }
  | { type: 'auth.login'; userId: string; method: string }
  | { type: 'auth.logout'; userId: string }
  | {
      type: 'user.changed'
      id: string
      actor: string | null
      action: 'create' | 'update' | 'delete' | 'password' | 'passkey.create' | 'passkey.delete'
    }
  | {
      type: 'role.changed'
      id: string
      actor: string | null
      action: 'create' | 'update' | 'delete'
    }
  | { type: 'token.changed'; id: string; actor: string | null; action: 'create' | 'revoke' }
  | { type: 'redirect.changed'; from: string; actor: string | null; action: 'put' | 'delete' }
  | {
      /** Produced by a content write whose batch changed the path index, never by routes. */
      type: 'site.pathsChanged'
      collection: string
      id: string
      /** Absolute URLs. */
      added: string[]
      updated: string[]
      removed: string[]
    }

/** The event of one type. */
export type EventOf<K extends DomainEvent['type']> = Extract<DomainEvent, { type: K }>

/** What a hook gets besides its event. */
export interface HookContext {
  env: NilpressEnv & Record<string, unknown>
  config: ResolvedConfig
  /** The request whose events are delivered. */
  request: { host: string; url: string }
  waitUntil(p: Promise<unknown>): void
  /**
   * Outbound requests, counted per invocation (a request, or a cron tick): all hooks of the
   * invocation share one total, and call 41 rejects (Workers Free allows 50 subrequests per
   * invocation). Hooks should use it instead of the global.
   */
  fetch: typeof fetch
  /**
   * Log a line, prefixed with the plugin name. Keys named `password`, `token`, `secret`,
   * `authorization` or `cookie` (any case) are dropped from `extra`.
   */
  log(msg: string, extra?: Record<string, unknown>): void
}

/** A save about to be validated. `id` is `null` when creating; `input` is the request's input. */
export interface BeforeSaveEvent {
  collection: string
  id: string | null
  input: EntryInput
  actor: string | null
}
