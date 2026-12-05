import type { AuthConfigInput } from '../auth/config'
import type { FieldDef } from '../fields/types'
import type { FormDef } from '../forms/define'
import type { Plugin } from '../plugins/define'
import type { CacheConfigInput, SiteConfigInput } from '../site/config'
import type { Theme } from '../site/theme'
import type { PlatformLimits } from '../system/limits'

export type RoutePath = string | Record<string, string>
export type AccessAction = 'read' | 'create' | 'update' | 'delete' | 'publish'

/** How `jsonLd.fromSchema` describes an entry: a schema.org type and property → field name. */
export interface SchemaMapping {
  type: string
  map: Record<string, string>
}

export interface CollectionInput {
  label?: string | Record<string, string>
  fields: Record<string, FieldDef>
  drafts?: boolean
  fallback?: 'hide' | 'default'
  routes?: { list?: RoutePath; item?: RoutePath }
  access?: Partial<Record<AccessAction, string>>
  schema?: SchemaMapping
}

export type CollectionDef = CollectionInput & { name: string; singleton: boolean }

export function defineCollection(
  name: string,
  def: CollectionInput,
): CollectionInput & { name: string; singleton: false } {
  return { ...def, name, singleton: false }
}

export function defineSingleton(
  name: string,
  def: Omit<CollectionInput, 'routes'>,
): Omit<CollectionInput, 'routes'> & { name: string; singleton: true } {
  return { ...def, name, singleton: true }
}

export interface AuditConfigInput {
  /** How long audit rows are kept, in days (1 to 3650). Defaults to 180. */
  retentionDays?: number
}

export interface MediaConfigInput {
  /**
   * The origin of an R2 custom domain serving the `MEDIA` bucket (`https:`, no path). Without
   * it, media URLs are root-relative and served by the Worker.
   */
  publicBaseUrl?: string
  /** Content types accepted for non-image uploads. Defaults to `['application/pdf']`. */
  fileTypes?: string[]
}

export interface PerformanceConfigInput {
  /**
   * Run the site's hot code paths at Worker startup, against in-memory stand-ins of the
   * bindings, so that the first requests on a fresh isolate do not pay for compiling them.
   * `passes` (an integer from 1 to 20) is how many times each request is sent. Default `true`:
   * `DEFAULT_WARM_UP_PASSES` passes; `false` skips it (to debug startup).
   */
  warmUp?: boolean | { passes?: number }
}

export interface NilpressConfigInput {
  /** The Workers plan the site runs on; selects the default `limits`. Default `'free'`. */
  platform?: 'free' | 'paid'
  /** Overrides of the platform's limits, each an integer from 1 up to the paid value. */
  limits?: Partial<PlatformLimits>
  /**
   * Keep the anonymous, high-churn tables (form submissions `f_*`, `np_login_attempts`,
   * `np_webauthn_challenges`, `np_purge_queue`) in a second D1 database bound as `DB_AUX`, so
   * form spam and login floods never compete with editors for the content database. Default
   * `false`: every table lives in `DB`. A site cannot switch an existing database over in v1.
   */
  auxDatabase?: boolean
  site: SiteConfigInput
  locales: { default: string; available: string[] }
  collections?: CollectionDef[]
  singletons?: CollectionDef[]
  auth?: AuthConfigInput
  cache?: CacheConfigInput
  theme?: Theme | undefined
  plugins?: Plugin[]
  audit?: AuditConfigInput
  media?: MediaConfigInput
  /** Public forms, posted to `/forms/<name>`. */
  forms?: FormDef[]
  performance?: PerformanceConfigInput
}

export function defineConfig(input: NilpressConfigInput): NilpressConfigInput {
  return input
}
