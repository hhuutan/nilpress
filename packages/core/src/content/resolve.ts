import { auditSystemTables } from '../audit/schema'
import { type AuthConfig, resolveAuthConfig } from '../auth/config'
import { systemSchema } from '../auth/schema'
import type { FieldDef } from '../fields/types'
import { type ResolvedForm, resolveForms } from '../forms/define'
import { mediaSystemTables } from '../media/schema'
import type { Plugin } from '../plugins/define'
import { checkPlugins, checkPluginTables, RESERVED_COLLECTIONS } from '../plugins/resolve'
import { type CacheConfig, resolveSiteConfig, type SiteConfig } from '../site/config'
import { siteSystemTables } from '../site/schema'
import { SEO_GROUP, SITE_SINGLETON } from '../site/settings'
import type { Theme } from '../site/theme'
import { checkThemeOptions, themeSingleton } from '../site/theme-options'
import { DEFAULT_WARM_UP_PASSES, FREE_CONTRACT } from '../system/contract'
import { PLATFORM_LIMIT_KEYS, PLATFORM_LIMITS, type PlatformLimits } from '../system/limits'
import type {
  AccessAction,
  CollectionDef,
  MediaConfigInput,
  NilpressConfigInput,
  RoutePath,
  SchemaMapping,
} from './define'

export class ConfigError extends Error {
  readonly problems: string[]
  constructor(problems: string[]) {
    super(`Invalid Nilpress config:\n- ${problems.join('\n- ')}`)
    this.name = 'ConfigError'
    this.problems = problems
  }
}

export interface ResolvedCollection {
  name: string
  singleton: boolean
  label: string | Record<string, string>
  fields: Record<string, FieldDef>
  drafts: boolean
  fallback: 'hide' | 'default'
  routes: { list?: RoutePath; item?: RoutePath }
  access: Record<AccessAction, string>
  tables: {
    main: string
    locales: string
    draftMain: string | null
    draftLocales: string | null
    fts: string | null
    relations: Record<string, { live: string; draft: string }>
  }
  sharedFields: string[]
  /** Shared fields marked `filterable`, in field order. */
  filterableFields: string[]
  localizedFields: string[]
  searchableFields: string[]
  slugField: string | null
  titleField: string | null
  schema: SchemaMapping | null
}

export interface ResolvedConfig {
  /** The Workers plan the site runs on. */
  platform: 'free' | 'paid'
  /** The platform's limits with the config's overrides applied. */
  limits: PlatformLimits
  /** The anonymous, high-churn tables live in the `DB_AUX` database (see `isAuxTable`). */
  auxDatabase: boolean
  site: SiteConfig
  locales: { default: string; available: string[] }
  collections: Map<string, ResolvedCollection>
  auth: AuthConfig
  cache: CacheConfig
  audit: { retentionDays: number }
  /** Media options: the media domain origin (or `null`) and the accepted file types. */
  media: { publicBaseUrl: string | null; fileTypes: string[] }
  theme?: Theme | undefined
  /** The plugins, in config order. */
  plugins: Plugin[]
  /** The public forms: the config's, then the plugins', by name. */
  forms: Map<string, ResolvedForm>
  /**
   * `warmUp`: whether `createWorker` warms the hot code paths at startup, and `passes`: how many
   * times it sends each request.
   */
  performance: { warmUp: false } | { warmUp: true; passes: number }
  /**
   * Every permission of the config, sorted and unique: collection and singleton access strings
   * except `public`, the admin permissions (`users.manage`, `roles.manage`, `settings.manage`,
   * `audit.view`), the media permissions, the forms' access strings and the permissions plugins
   * declare.
   */
  permissions: string[]
}

/** Collection, singleton and form names. */
export const NAME_RE = /^[a-z][a-z0-9-]{0,62}$/
export const FIELD_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/
const LOCALE_RE = /^[a-z]{2}(-[A-Z]{2})?$/
/** Field names taken by generated columns. */
export const RESERVED_FIELDS = new Set([
  'id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'published_at',
  'entry_id',
  'locale',
  'v',
  'review_requested_at',
  'review_requested_by',
  // FTS5 rejects these as column names, even quoted.
  'rank',
  'rowid',
])
const ACTIONS: AccessAction[] = ['read', 'create', 'update', 'delete', 'publish']
/** Shared field kinds stored as plain scalar columns: usable in `where`, `sort` and `filterable`. */
export const SCALAR_KINDS = new Set([
  'text',
  'number',
  'boolean',
  'select',
  'slug',
  'date',
  'datetime',
  'relation',
])

const SEARCHABLE_KINDS = new Set(['text', 'textarea', 'richText'])

export function resolveConfig(input: NilpressConfigInput): ResolvedConfig {
  const problems: string[] = []
  const { locales } = input

  if (locales.available.length === 0) problems.push('locales.available must not be empty')
  for (const code of locales.available) {
    if (!LOCALE_RE.test(code)) problems.push(`Invalid locale code "${code}"`)
  }
  if (!LOCALE_RE.test(locales.default)) {
    problems.push(`Invalid default locale code "${locales.default}"`)
  }
  if (!locales.available.includes(locales.default)) {
    problems.push(`Default locale "${locales.default}" is not in locales.available`)
  }

  const plugins = input.plugins ?? []
  checkPlugins(plugins, problems)
  const defs: CollectionDef[] = [
    ...(input.collections ?? []),
    ...(input.singletons ?? []),
    ...plugins.flatMap((p) => [...(p.collections ?? []), ...(p.singletons ?? [])]),
  ].map((def) => withSeo(def, problems))
  defs.push(SITE_SINGLETON)
  // After the reserved-name checks above, which `theme` would trip.
  if (input.theme?.options !== undefined) {
    checkThemeOptions(input.theme.options, problems)
    defs.push(themeSingleton(input.theme.options))
  }
  const byName = new Map<string, CollectionDef>()
  const unique: CollectionDef[] = []
  for (const def of defs) {
    if (byName.has(def.name)) {
      problems.push(`Duplicate collection name "${def.name}"`)
      continue
    }
    byName.set(def.name, def)
    unique.push(def)
  }

  const collections = new Map<string, ResolvedCollection>()
  for (const def of unique) {
    const resolved = resolveOne(def, byName, problems)
    collections.set(def.name, resolved)
  }

  checkTableCollisions(collections, problems)
  checkPluginTables(plugins, collections, problems)
  const forms = resolveForms(
    [...(input.forms ?? []), ...plugins.flatMap((p) => p.forms ?? [])],
    {
      routeKeys: Object.keys(input.theme?.routes ?? {}),
      tables: tableNames(collections, plugins),
    },
    problems,
  )
  const authResult = resolveAuthConfig(input.auth)
  problems.push(...authResult.problems)

  const siteResult = resolveSiteConfig(input.site, input.cache)
  problems.push(...siteResult.problems)

  const retentionDays = input.audit?.retentionDays ?? 180
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    problems.push('audit.retentionDays must be an integer between 1 and 3650')
  }

  const media = resolveMedia(input.media, problems)
  const { platform, limits } = resolvePlatform(input, problems)
  checkListPageSizes(input.theme, limits, problems)
  const auxDatabase = input.auxDatabase ?? false
  if (typeof auxDatabase !== 'boolean') problems.push('auxDatabase must be true or false')
  const performance = resolvePerformance(input.performance, problems)
  if (performance.warmUp) warnWarmUpPasses(platform, performance.passes)

  if (problems.length > 0) throw new ConfigError(problems)
  return {
    platform,
    limits,
    auxDatabase,
    site: siteResult.site,
    locales,
    collections,
    auth: authResult.config,
    cache: siteResult.cache,
    audit: { retentionDays },
    media,
    theme: input.theme,
    plugins: [...plugins],
    forms,
    permissions: permissionsOf(collections, forms, plugins),
    performance,
  }
}

/** The most `performance.warmUp.passes`: each pass makes startup longer. */
const MAX_WARM_UP_PASSES = 20

/** `performance`: `warmUp` on (with its passes) unless it is `false`. */
function resolvePerformance(
  input: NilpressConfigInput['performance'],
  problems: string[],
): ResolvedConfig['performance'] {
  const warmUp = input?.warmUp ?? true
  if (warmUp === false) return { warmUp: false }
  if (warmUp === true) return { warmUp: true, passes: DEFAULT_WARM_UP_PASSES }
  if (typeof warmUp !== 'object' || warmUp === null || Array.isArray(warmUp)) {
    problems.push('performance.warmUp must be true, false or { passes }')
    return { warmUp: false }
  }
  const passes = warmUp.passes ?? DEFAULT_WARM_UP_PASSES
  if (!Number.isInteger(passes) || passes < 1 || passes > MAX_WARM_UP_PASSES) {
    problems.push(
      `performance.warmUp.passes must be an integer between 1 and ${MAX_WARM_UP_PASSES} (${String(passes)})`,
    )
  }
  return { warmUp: true, passes }
}

const warnedWarmUpPasses = new Set<number>()

/**
 * Logs once per value: more than one warm-up pass on the Free plan. Each pass makes the Worker
 * start-up longer: on a Workers Free account, 4 passes took the Worker Startup Time to 626 ms,
 * over the contract's 300 ms (`FREE_CONTRACT.startupMaxMs`).
 */
function warnWarmUpPasses(platform: 'free' | 'paid', passes: number): void {
  if (platform !== 'free' || passes <= 1 || warnedWarmUpPasses.has(passes)) return
  warnedWarmUpPasses.add(passes)
  console.warn(
    `Nilpress: performance.warmUp.passes = ${passes} on platform "free": each pass makes the Worker start-up longer, and on a Workers Free account 4 passes took it to 626 ms, over the ${FREE_CONTRACT.startupMaxMs} ms start-up limit`,
  )
}

/** `platform` and `limits`: the platform's profile with the overrides applied. */
function resolvePlatform(
  input: NilpressConfigInput,
  problems: string[],
): { platform: 'free' | 'paid'; limits: PlatformLimits } {
  const platform = input.platform ?? 'free'
  if (platform !== 'free' && platform !== 'paid') {
    problems.push(`platform must be "free" or "paid" ("${String(platform)}")`)
    return { platform: 'free', limits: { ...PLATFORM_LIMITS.free } }
  }
  const limits = { ...PLATFORM_LIMITS[platform] }
  const overrides = (input.limits ?? {}) as Record<string, unknown>
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue
    if (!(PLATFORM_LIMIT_KEYS as string[]).includes(key)) {
      problems.push(`limits.${key} is not a known limit`)
      continue
    }
    const k = key as keyof PlatformLimits
    const max = PLATFORM_LIMITS.paid[k]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
      problems.push(`limits.${key} must be an integer between 1 and ${max.toLocaleString('en-US')}`)
    } else {
      limits[k] = value
      warnAboveFree(platform, k, value)
    }
  }
  return { platform, limits }
}

const warnedAboveFree = new Set<string>()

/** Logs once per key and value: a Free-plan override above what the CPU proxy measured. */
function warnAboveFree(platform: 'free' | 'paid', key: keyof PlatformLimits, value: number): void {
  const measured = PLATFORM_LIMITS.free[key]
  if (platform !== 'free' || value <= measured || warnedAboveFree.has(`${key}=${value}`)) return
  warnedAboveFree.add(`${key}=${value}`)
  console.warn(
    `Nilpress: limits.${key} = ${value} is above the measured Free-plan value ${measured}; requests may exceed the Workers Free CPU limit`,
  )
}

/**
 * A theme list route shows at most `limits.listPageSize` items per page. A route without a
 * `perPage` shows the default (20), or the limit when that is lower.
 */
function checkListPageSizes(
  theme: Theme | undefined,
  limits: PlatformLimits,
  problems: string[],
): void {
  for (const [key, route] of Object.entries(theme?.routes ?? {})) {
    if (!key.endsWith(':list')) continue
    const perPage = route.perPage
    if (perPage !== undefined && Number.isInteger(perPage) && perPage > limits.listPageSize) {
      problems.push(
        `theme route "${key}" has perPage ${perPage}; the limit on this platform is ${limits.listPageSize} (limits.listPageSize)`,
      )
    }
  }
}

/** Permissions that always exist, though no collection names them. */
const BUILTIN_PERMISSIONS = [
  'users.manage',
  'roles.manage',
  'settings.manage',
  'audit.view',
  'media.read',
  'media.upload',
  'media.update',
  'media.delete',
]

const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/
/** Types that render as markup in a browser: never accepted, whatever the config says. */
const MARKUP_TYPES = new Set(['image/svg+xml', 'text/html', 'application/xhtml+xml', 'text/xml'])

/** `media` options: an `https:` origin for the media domain, and lowercase file types. */
function resolveMedia(
  input: MediaConfigInput | undefined,
  problems: string[],
): ResolvedConfig['media'] {
  let publicBaseUrl: string | null = null
  if (input?.publicBaseUrl !== undefined) {
    const raw = input.publicBaseUrl
    const u = URL.canParse(raw) ? new URL(raw) : null
    const isOrigin =
      u !== null &&
      u.protocol === 'https:' &&
      u.username === '' &&
      u.password === '' &&
      u.pathname === '/' &&
      u.search === '' &&
      u.hash === '' &&
      !raw.includes('?') &&
      !raw.includes('#')
    if (isOrigin) publicBaseUrl = u.origin
    else problems.push(`media.publicBaseUrl must be an https: origin without a path ("${raw}")`)
  }
  const fileTypes = input?.fileTypes ?? ['application/pdf']
  for (const t of fileTypes) {
    if (!MIME_RE.test(t)) problems.push(`media.fileTypes: "${t}" is not a lowercase content type`)
    else if (MARKUP_TYPES.has(t)) problems.push(`media.fileTypes: "${t}" is never accepted`)
  }
  return { publicBaseUrl, fileTypes: [...new Set(fileTypes)] }
}

/**
 * Every permission of the config, sorted and unique: the access strings of collections and
 * singletons (minus `public`) and of forms, the admin and media permissions and those declared
 * by plugins.
 */
function permissionsOf(
  collections: Map<string, ResolvedCollection>,
  forms: Map<string, ResolvedForm>,
  plugins: Plugin[],
): string[] {
  const out = new Set<string>(BUILTIN_PERMISSIONS)
  for (const c of collections.values()) {
    for (const a of Object.values(c.access)) if (a !== 'public') out.add(a)
  }
  for (const f of forms.values()) for (const a of Object.values(f.access)) out.add(a)
  for (const p of plugins) for (const permission of p.permissions ?? []) out.add(permission)
  return [...out].sort()
}

/** Adds the built-in `seo` group to collections that have an item route. */
function withSeo(def: CollectionDef, problems: string[]): CollectionDef {
  if (def.name === SITE_SINGLETON.name) {
    problems.push(`"${def.name}" is a built-in singleton and cannot be defined`)
    return def
  }
  if (RESERVED_COLLECTIONS.has(def.name)) {
    problems.push(`"${def.name}" is a reserved name and cannot be a collection or singleton`)
    return def
  }
  if (def.singleton || def.routes?.item === undefined) return def
  if (Object.hasOwn(def.fields, 'seo')) {
    problems.push(`${def.name}.seo: "seo" is a built-in field of collections with an item route`)
    return def
  }
  return { ...def, fields: { ...def.fields, seo: SEO_GROUP } }
}

/** The names of the system, collection and plugin tables (form tables must not take one). */
function tableNames(collections: Map<string, ResolvedCollection>, plugins: Plugin[]): Set<string> {
  const names = new Set<string>()
  const system = [...systemSchema(), ...siteSystemTables(), ...auditSystemTables()]
  for (const t of [...system, ...mediaSystemTables()]) names.add(t.name)
  for (const c of collections.values()) {
    const { main, locales, draftMain, draftLocales, fts, relations } = c.tables
    for (const n of [main, locales, draftMain, draftLocales, fts]) if (n !== null) names.add(n)
    for (const r of Object.values(relations)) names.add(r.live).add(r.draft)
  }
  for (const p of plugins) for (const t of p.tables ?? []) names.add(t.name)
  return names
}

function checkTableCollisions(
  collections: Map<string, ResolvedCollection>,
  problems: string[],
): void {
  const owners = new Map<string, string>()
  for (const c of collections.values()) {
    const { main, locales, draftMain, draftLocales, fts, relations } = c.tables
    const names = [main, locales, draftMain, draftLocales, fts]
    for (const r of Object.values(relations)) {
      names.push(r.live)
      if (draftMain !== null) names.push(r.draft)
    }
    for (const table of names) {
      if (table === null) continue
      const other = owners.get(table)
      if (other === undefined) owners.set(table, c.name)
      else problems.push(`Table name "${table}" is generated more than once (${other}, ${c.name})`)
    }
  }
}

function resolveOne(
  def: CollectionDef,
  byName: Map<string, CollectionDef>,
  problems: string[],
): ResolvedCollection {
  const { name } = def
  if (!NAME_RE.test(name)) {
    problems.push(`Invalid collection name "${name}" (must match ${NAME_RE.source})`)
  }
  const drafts = def.drafts ?? false
  const shared: string[] = []
  const localized: string[] = []
  const searchable: string[] = []
  const filterable: string[] = []
  const relations: Record<string, { live: string; draft: string }> = {}
  const t = name.replace(/-/g, '_')

  checkFields(def.fields, name, [], byName, problems, def.singleton)
  if (def.schema !== undefined) checkSchema(def.schema, def.fields, name, problems)

  for (const [fname, f] of Object.entries(def.fields)) {
    if (RESERVED_FIELDS.has(fname)) problems.push(`${name}.${fname}: reserved field name`)
    if (f.kind === 'relation' && f.many) {
      relations[fname] = { live: `r_${t}__${fname}`, draft: `r_${t}__${fname}__draft` }
      continue
    }
    if (f.localized) localized.push(fname)
    else shared.push(fname)
    if (f.searchable && SEARCHABLE_KINDS.has(f.kind)) searchable.push(fname)
    if (f.filterable && !f.localized && SCALAR_KINDS.has(f.kind)) filterable.push(fname)
  }

  const entries = Object.entries(def.fields)
  const slugField = entries.find(([, f]) => f.kind === 'slug')?.[0] ?? null
  const titleField = entries.find(([, f]) => f.kind === 'text')?.[0] ?? null

  const access = {} as Record<AccessAction, string>
  for (const a of ACTIONS) access[a] = def.access?.[a] ?? `${name}.${a}`

  return {
    name,
    singleton: def.singleton,
    label: def.label ?? name,
    fields: def.fields,
    drafts,
    fallback: def.fallback ?? 'hide',
    routes: def.singleton ? {} : (def.routes ?? {}),
    access,
    tables: {
      main: `c_${t}`,
      locales: `c_${t}_locales`,
      draftMain: drafts ? `c_${t}__draft` : null,
      draftLocales: drafts ? `c_${t}_locales__draft` : null,
      fts: searchable.length > 0 ? `c_${t}_fts` : null,
      relations,
    },
    sharedFields: shared,
    filterableFields: filterable,
    localizedFields: localized,
    searchableFields: searchable,
    slugField,
    titleField,
    schema: def.schema ?? null,
  }
}

/** A schema mapping names a type and maps schema.org properties to fields of the collection. */
function checkSchema(
  schema: SchemaMapping,
  fields: Record<string, FieldDef>,
  coll: string,
  problems: string[],
): void {
  if (typeof schema.type !== 'string' || schema.type.trim() === '') {
    problems.push(`${coll}.schema: type must be a non-empty string`)
  }
  for (const [prop, field] of Object.entries(schema.map ?? {})) {
    if (prop === '' || prop.startsWith('@')) {
      problems.push(`${coll}.schema: "${prop}" is not a schema.org property name`)
    }
    if (!Object.hasOwn(fields, field)) {
      problems.push(`${coll}.schema: "${prop}" maps to unknown field "${field}"`)
    }
  }
}

function checkFields(
  fields: Record<string, FieldDef>,
  coll: string,
  parents: string[],
  byName: Map<string, CollectionDef>,
  problems: string[],
  singleton: boolean,
): void {
  const nested = parents.length > 0
  for (const [fname, f] of Object.entries(fields)) {
    const path = `${coll}.${[...parents, fname].join('.')}`
    if (!FIELD_NAME_RE.test(fname)) {
      problems.push(`${path}: invalid field name (must match ${FIELD_NAME_RE.source})`)
    } else if (fname.includes('__')) {
      // `__` is the separator of generated names (`<field>__html` columns, relation tables).
      problems.push(`${path}: field names must not contain "__"`)
    }
    if ((f.kind as string) === 'attachments') {
      // A type error already; this catches configs that force it through.
      problems.push(`${path}: attachments fields are only supported in forms`)
    }
    if (nested && f.localized) {
      problems.push(`${path}: localized fields are not allowed inside a group`)
    }
    if (f.searchable) {
      if (!SEARCHABLE_KINDS.has(f.kind)) {
        problems.push(`${path}: searchable is not supported on ${f.kind} fields`)
      } else if (nested) {
        problems.push(`${path}: searchable fields are not allowed inside a group`)
      }
    }
    if (f.filterable) {
      if (singleton) {
        problems.push(`${path}: filterable does not apply to a singleton`)
      } else if (
        nested ||
        f.localized ||
        !SCALAR_KINDS.has(f.kind) ||
        (f.kind === 'relation' && f.many)
      ) {
        problems.push(
          `${path}: filterable is only supported on shared text, number, boolean, select, slug, date, datetime and single relation fields`,
        )
      }
    }
    switch (f.kind) {
      case 'relation': {
        const target = byName.get(f.to)
        if (!target) problems.push(`${path}: relation target "${f.to}" does not exist`)
        else if (target.singleton) {
          problems.push(`${path}: relation target "${f.to}" is a singleton`)
        }
        if (f.many && f.localized) problems.push(`${path}: a many-relation cannot be localized`)
        if (f.many && nested)
          problems.push(`${path}: many-relations are not allowed inside a group`)
        break
      }
      case 'slug': {
        if (f.from !== undefined) {
          const src = fields[f.from]
          if (!src) problems.push(`${path}: slug source "${f.from}" does not exist`)
          else if (src.kind !== 'text') {
            problems.push(`${path}: slug source "${f.from}" must be a text field`)
          }
        }
        break
      }
      case 'group':
        checkFields(f.fields, coll, [...parents, fname], byName, problems, singleton)
        break
      case 'richText':
        // Groups are stored as JSON, so a nested value's `html` would not be regenerated on save.
        if (nested) problems.push(`${path}: richText fields are not allowed inside a group`)
        break
      default:
        break
    }
  }
}
