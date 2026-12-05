import { Hono } from 'hono'
import { rootPath } from '../api/content-routes'
import { ApiError } from '../api/errors'
import type { NilpressAppEnv, NilpressEnv } from '../app'
import { can, type Principal } from '../auth/principal'
import { passwordHashOf, UserStore } from '../auth/users'
import type { ResolvedCollection, ResolvedConfig } from '../content/resolve'
import type { FieldDef } from '../fields/types'
import {
  DEFAULT_IMAGES_MAX,
  DEFAULT_TEXT_MAX,
  DEFAULT_TEXTAREA_MAX,
  SLUG_MAX,
} from '../fields/validate'
import type { FormFieldDef, ResolvedForm } from '../forms/define'
import { type PurgeClient, PurgeService } from '../site/purge'
import { type RouteDef, urlFor } from '../site/router'
import { SITE_SINGLETON } from '../site/settings'
import { THEME_SINGLETON_NAME, type ThemeOption } from '../site/theme-options'
import type { AdminBootstrap, AdminCollection, AdminField, AdminForm, AdminSchema } from './types'

/** Admin widgets of built-in fields, by `<collection>.<field path>`. */
const WIDGETS: Record<string, AdminField['widget']> = {
  // A list of profile addresses, stored as a JSON array of strings.
  'site.org.same_as': 'string-list',
  // No editor in v1; the stored value is kept.
  'site.org.opening_hours': 'hidden',
}

type FieldContext = {
  /** `<collection>.<parent path>`, for `WIDGETS`. */
  path: string
  /** A group's children inherit its localization (a group is stored as one value). */
  localized: boolean
  /** The theme options of these fields, for their defaults; `undefined` elsewhere. */
  options: Record<string, ThemeOption> | undefined
}

/** The limits of `def`, with the validator's defaults filled in. */
function constraintsOf(def: FormFieldDef): AdminField['constraints'] {
  switch (def.kind) {
    case 'text': {
      const out: AdminField['constraints'] = { maxLength: def.maxLength ?? DEFAULT_TEXT_MAX }
      if (def.pattern !== undefined) {
        out.pattern = { source: def.pattern.source, flags: def.pattern.flags }
      }
      return out
    }
    case 'textarea':
      return { maxLength: def.maxLength ?? DEFAULT_TEXTAREA_MAX }
    case 'slug':
      return { maxLength: SLUG_MAX }
    case 'images':
      return { maxItems: def.max ?? DEFAULT_IMAGES_MAX }
    case 'attachments':
      return { maxItems: def.max }
    case 'number': {
      const out: AdminField['constraints'] = {}
      if (def.min !== undefined) out.min = def.min
      if (def.max !== undefined) out.max = def.max
      if (def.integer === true) out.integer = true
      return out
    }
    default:
      return {}
  }
}

/** `def` as the admin renders it. */
function adminField(name: string, def: FormFieldDef, ctx: FieldContext): AdminField {
  const path = `${ctx.path}.${name}`
  const localized = ctx.localized || (def.kind !== 'attachments' && def.localized === true)
  const field: AdminField = {
    name,
    kind: def.kind,
    label: def.label ?? name,
    help: def.kind === 'attachments' ? null : (def.help ?? null),
    required: def.required === true,
    localized,
    constraints: constraintsOf(def),
  }
  const widget = WIDGETS[path]
  if (widget !== undefined) field.widget = widget
  const option = ctx.options?.[name]
  if (option !== undefined && option.default !== undefined) field.default = option.default
  switch (def.kind) {
    case 'text':
      if (def.format !== undefined) field.format = def.format
      break
    case 'select':
      field.options = def.options.map((value) => ({
        value,
        label: def.optionLabels?.[value] ?? value,
      }))
      break
    case 'relation':
      field.to = def.to
      field.many = def.many === true
      break
    case 'slug':
      if (def.from !== undefined) field.from = def.from
      break
    case 'attachments':
      field.accept = [...def.accept]
      break
    case 'group': {
      const options = option?.kind === 'group' ? option.fields : undefined
      field.fields = adminFields(def.fields, { path, localized, options })
      break
    }
  }
  return field
}

function adminFields(
  fields: Record<string, FieldDef> | Record<string, FormFieldDef>,
  ctx: FieldContext,
): AdminField[] {
  return Object.entries(fields).map(([name, def]) => adminField(name, def, ctx))
}

/** Whether the caller sees `col` in the admin: it can read (non-public), update or publish it. */
function visible(p: Principal, col: ResolvedCollection): boolean {
  const { read, update, publish } = col.access
  return (read !== 'public' && can(p, read)) || can(p, update) || can(p, publish)
}

function adminCollection(
  config: ResolvedConfig,
  routes: RouteDef[],
  col: ResolvedCollection,
): AdminCollection {
  const builtin =
    col.name === SITE_SINGLETON.name ? 'site' : col.name === THEME_SINGLETON_NAME ? 'theme' : null
  const item = routes.find((r) => r.key === `${col.name}:item`)
  const itemPaths =
    item === undefined
      ? null
      : Object.fromEntries(
          Object.keys(item.paths).map((locale) => [
            locale,
            urlFor(routes, config, item.key, locale, { slug: ':slug' }),
          ]),
        )
  return {
    name: col.name,
    label: col.label,
    singleton: col.singleton,
    builtin,
    drafts: col.drafts,
    localized: col.localizedFields.length > 0,
    fallback: col.fallback,
    access: { ...col.access },
    itemPaths,
    titleField: col.titleField,
    slugField: col.slugField,
    searchable: col.searchableFields.length > 0,
    fields: adminFields(col.fields, {
      path: col.name,
      localized: false,
      options: builtin === 'theme' ? config.theme?.options : undefined,
    }),
  }
}

function adminForm(form: ResolvedForm): AdminForm {
  return {
    name: form.name,
    label: form.label,
    fields: adminFields(form.fields, {
      path: `forms.${form.name}`,
      localized: false,
      options: undefined,
    }),
    statuses: Object.entries(form.statuses).map(([key, label]) => ({ key, label })),
    initialStatus: form.initialStatus,
    access: { ...form.access },
  }
}

/** `ready` with both Turnstile keys, `misconfigured` with the secret alone, else `off`. */
function turnstileState(env: NilpressEnv): AdminBootstrap['auth']['turnstile'] {
  if (!env.TURNSTILE_SECRET_KEY) return 'off'
  return env.TURNSTILE_SITE_KEY ? 'ready' : 'misconfigured'
}

/**
 * The admin's config endpoints, mounted under `/api/v1`: `GET /admin/bootstrap` (anyone; what
 * the sign-in screen needs) and `GET /admin/schema` (signed in; the resolved config as the
 * caller may use it).
 */
export function adminSchemaRoutes(
  config: ResolvedConfig,
  opts: {
    now: () => string
    routes: RouteDef[]
    purgeClientFor: (env: NilpressEnv) => PurgeClient | null
  },
): Hono<NilpressAppEnv> {
  const app = new Hono<NilpressAppEnv>()

  app.get('/admin/bootstrap', (c) => {
    const turnstile = turnstileState(c.env)
    const { available } = config.locales
    const body: AdminBootstrap = {
      site: { name: config.site.name, url: config.site.origin },
      locales: {
        default: config.locales.default,
        available: [...available],
        homePaths: Object.fromEntries(available.map((l) => [l, rootPath(config, l)])),
      },
      auth: {
        turnstile,
        turnstileSiteKey: turnstile === 'ready' ? (c.env.TURNSTILE_SITE_KEY ?? null) : null,
        passkeys: new URL(c.req.url).host === config.site.host,
      },
      adminLocales: ['en', 'vi'],
    }
    return c.json(body)
  })

  app.get('/admin/schema', async (c) => {
    const principal = c.get('principal')
    if (principal.kind === 'anonymous') throw new ApiError('unauthorized', 'Sign in first')
    const service = new PurgeService(c.env.DB, opts.purgeClientFor(c.env), opts.now, c.get('aux'))
    const [user, hash, failure] = await Promise.all([
      new UserStore(c.env.DB, config.auth, opts.now).get(principal.id),
      passwordHashOf(c.env.DB, principal.id),
      service.lastFailure(),
    ])
    if (user === null) throw new ApiError('unauthorized', 'Sign in first')
    const body: AdminSchema = {
      me: { user, permissions: [...principal.permissions].sort(), hasPassword: hash !== null },
      collections: [...config.collections.values()]
        .filter((col) => visible(principal, col))
        .map((col) => adminCollection(config, opts.routes, col)),
      forms: [...config.forms.values()]
        .filter((form) => can(principal, form.access.read))
        .map(adminForm),
      permissions: [...config.permissions],
      cache: {
        mode: opts.purgeClientFor(c.env) === null ? 'short-ttl' : 'purge',
        lastFailure: failure === null ? null : { at: failure.at, status: failure.status },
      },
      media: { publicBaseUrl: config.media.publicBaseUrl, fileTypes: [...config.media.fileTypes] },
    }
    return c.json(body)
  })

  return app
}
