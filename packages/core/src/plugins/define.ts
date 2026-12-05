import type { Handler, Hono } from 'hono'
import type { NilpressAppEnv } from '../app'
import type { CollectionDef } from '../content/define'
import type { EntryInput } from '../content/types'
import type { BeforeSaveEvent, DomainEvent, EventOf, HookContext } from '../events/types'
import type { FormDef } from '../forms/define'
import type { TableSpec } from '../schema/model'

/**
 * Thrown by an `entry.beforeSave` hook to refuse a save: the API answers 422
 * `validation_failed` with `details` (default: one `rejected` error carrying the message).
 */
export class HookRejection extends Error {
  readonly details?: unknown
  constructor(message: string, details?: unknown) {
    super(message)
    this.name = 'HookRejection'
    if (details !== undefined) this.details = details
  }
}

/**
 * The hooks of a plugin: `entry.beforeSave` inside the save; every other one after the response
 * on `platform: 'paid'`, and on `platform: 'free'` from the cron's `deliveries` job within about
 * a minute (retried up to 5 attempts, so keep hooks safe to run twice).
 */
export type PluginHooks = {
  /** Return a changed input (or nothing to keep it), or throw `HookRejection` to refuse the save. */
  // biome-ignore lint/suspicious/noConfusingVoidType: a hook that returns nothing gives Promise<void>
  'entry.beforeSave'?: (e: BeforeSaveEvent, ctx: HookContext) => Promise<EntryInput | void>
} & {
  [K in DomainEvent['type']]?: (e: EventOf<K>, ctx: HookContext) => Promise<void>
}

/** What a plugin contributes. */
export interface PluginDef {
  /** Matches `^[a-z][a-z0-9-]{0,30}$`; prefixes its permissions, tables and API routes. */
  name: string
  /** Extra permissions, each starting with `<name>.`. */
  permissions?: string[]
  collections?: CollectionDef[]
  singletons?: CollectionDef[]
  /** Public forms; their names share one namespace with the config's forms. */
  forms?: FormDef[]
  /** Tables and indexes named `p_<name with - as _>_<suffix>`. */
  tables?: TableSpec[]
  hooks?: PluginHooks
  /** Mounted at `/api/v1/plugins/<name>`, behind the CSRF guard. */
  routes?: (app: Hono<NilpressAppEnv>) => void
  /** GET routes at the site root; a handler may call `next()` to fall through to the site. */
  publicRoutes?: { path: string; handler: Handler<NilpressAppEnv> }[]
  /** Not rendered in v1. */
  adminPages?: { id: string; label: string | Record<string, string>; module: string }[]
}

/** A plugin as the config lists it. */
export type Plugin = PluginDef

/** Declare a plugin; `resolveConfig` validates and merges it. */
export function definePlugin(def: PluginDef): Plugin {
  return { ...def }
}
