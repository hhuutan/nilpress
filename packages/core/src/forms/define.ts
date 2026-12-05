import { permissionIssue } from '../auth/roles'
import { FIELD_NAME_RE, NAME_RE, RESERVED_FIELDS } from '../content/resolve'
import type { FieldDef, TextField } from '../fields/types'
import { checkAttachmentBudget, checkAttachmentsField } from './attachments'

/**
 * File attachments of a public form, stored in the private `FORM_FILES` bucket. Not a
 * `FieldDef`: collections cannot use it.
 */
export interface AttachmentsField {
  kind: 'attachments'
  /** Accepted types, checked by magic bytes (default JPEG, PNG and WebP). Never SVG. */
  accept: readonly string[]
  /** Files per submission, 1 to 10 (default 3). */
  max: number
  /** Bytes per file, 1 to 10 MB (default 5 MB). */
  maxBytes: number
  required?: boolean
  label?: string | Record<string, string>
}

/** A field of a public form. Only `FORM_FIELD_KINDS` are accepted. */
export type FormFieldDef = FieldDef | AttachmentsField

export type FormAction = 'read' | 'update' | 'delete'

export interface FormInput {
  label?: string | Record<string, string>
  fields: Record<string, FormFieldDef>
  /** Require a Turnstile token when `TURNSTILE_SECRET_KEY` is set. */
  turnstile?: boolean
  /** Status key → label (or locale → label). The first status is the one a submission starts in. */
  statuses: Record<string, string | Record<string, string>>
  /** Defaults to `forms.<name>.<action>`. */
  access?: Partial<Record<FormAction, string>>
  /** Where a successful HTML post goes: a theme route key, or a site path. */
  redirect?: string
}

export type FormDef = FormInput & { name: string }

export function defineForm(name: string, def: FormInput): FormDef {
  return { ...def, name }
}

/** At least six digits; digits, spaces, `.`, `-` and parentheses, with an optional leading `+`. */
const PHONE_RE = /^(?=(?:\D*\d){6})\+?[0-9 ().-]{6,20}$/

/** A phone number: a `text` field that accepts `0912.345.678`, `+84 912 345 678`, … */
export const phone = (o: Omit<TextField, 'kind' | 'pattern' | 'format'> = {}): TextField => ({
  ...o,
  pattern: PHONE_RE,
  format: 'phone',
  kind: 'text',
})

/** Whether `def` was made by `phone()`. */
export function isPhoneField(def: FormFieldDef): boolean {
  return def.kind === 'text' && def.pattern === PHONE_RE
}

const ATTACHMENTS_DEFAULT_MAX = 3
const ATTACHMENTS_DEFAULT_MAX_BYTES = 5 * 1024 * 1024
const ATTACHMENTS_DEFAULT_ACCEPT: readonly string[] = ['image/jpeg', 'image/png', 'image/webp']

/**
 * File attachments (form fields only): at most `max` files (default 3, 1 to 10) of at most
 * `maxBytes` each (default 5 MB, at most 10 MB), of the `accept` types (default JPEG, PNG and
 * WebP; HEIC, HEIF and PDF on request), checked by magic bytes. The attachments fields of a
 * form allow at most 25 MB in total (Σ max × maxBytes).
 */
export const attachments = (
  o: {
    accept?: string[]
    max?: number
    maxBytes?: number
    required?: boolean
    label?: string | Record<string, string>
  } = {},
): AttachmentsField => ({
  ...o,
  kind: 'attachments',
  accept: o.accept ?? [...ATTACHMENTS_DEFAULT_ACCEPT],
  max: o.max ?? ATTACHMENTS_DEFAULT_MAX,
  maxBytes: o.maxBytes ?? ATTACHMENTS_DEFAULT_MAX_BYTES,
})

export interface ResolvedForm {
  name: string
  label: string | Record<string, string>
  fields: Record<string, FormFieldDef>
  turnstile: boolean
  statuses: Record<string, string | Record<string, string>>
  /** The first status. */
  initialStatus: string
  access: Record<FormAction, string>
  /** A theme route key or a site path, or `null` for the built-in "sent" page. */
  redirect: string | null
  /** `f_<name with - as _>`. */
  table: string
}

export const FORM_FIELD_KINDS = new Set([
  'text',
  'textarea',
  'number',
  'boolean',
  'date',
  'select',
  'attachments',
])
/** Columns every form table has, so no field may take their names. */
const FORM_COLUMNS = ['status', 'note', 'page', 'country']
const STATUS_RE = /^[a-z][a-z0-9_]{0,62}$/
const PATH_RE = /^\/(?![/\\])/
const ACTIONS: FormAction[] = ['read', 'update', 'delete']

/**
 * Validates and resolves the forms (user forms, then plugin forms). `routeKeys` are the theme's
 * route keys a `redirect` may name; `tables` the names of every other table.
 */
export function resolveForms(
  defs: FormDef[],
  ctx: { routeKeys: readonly string[]; tables: ReadonlySet<string> },
  problems: string[],
): Map<string, ResolvedForm> {
  const forms = new Map<string, ResolvedForm>()
  for (const def of defs) {
    const { name } = def
    if (!NAME_RE.test(name)) {
      problems.push(`Invalid form name "${name}" (must match ${NAME_RE.source})`)
      continue
    }
    if (forms.has(name)) {
      problems.push(`Duplicate form name "${name}"`)
      continue
    }
    const at = `Form "${name}"`
    checkFormFields(def.fields, at, problems)

    const statusKeys = Object.keys(def.statuses ?? {})
    if (statusKeys.length === 0) problems.push(`${at} needs at least one status`)
    for (const key of statusKeys) {
      if (!STATUS_RE.test(key)) {
        problems.push(`${at} status "${key}" is invalid (must match ${STATUS_RE.source})`)
      }
    }

    const redirect = def.redirect ?? null
    if (redirect !== null) {
      const isPath = redirect.startsWith('/')
      if (isPath ? !PATH_RE.test(redirect) : !ctx.routeKeys.includes(redirect)) {
        problems.push(`${at} redirect "${redirect}" is neither a theme route key nor a site path`)
      } else if (!isPath && redirect.endsWith(':item')) {
        problems.push(`${at} redirect "${redirect}" names an item route, which needs a slug`)
      }
    }

    const access = {} as Record<FormAction, string>
    for (const action of ACTIONS) {
      const permission = def.access?.[action] ?? `forms.${name}.${action}`
      if (permission === 'public' || permissionIssue(permission) !== null) {
        problems.push(`${at} ${action} access "${permission}" is not a valid permission`)
      }
      access[action] = permission
    }

    const table = `f_${name.replace(/-/g, '_')}`
    if (ctx.tables.has(table)) problems.push(`${at} table "${table}" is already in use`)

    forms.set(name, {
      name,
      label: def.label ?? name,
      fields: def.fields,
      turnstile: def.turnstile === true,
      statuses: def.statuses ?? {},
      initialStatus: statusKeys[0] ?? '',
      access,
      redirect,
      table,
    })
  }
  return forms
}

function checkFormFields(
  fields: Record<string, FormFieldDef>,
  at: string,
  problems: string[],
): void {
  for (const [fname, f] of Object.entries(fields)) {
    const path = `${at} field "${fname}"`
    if (!FIELD_NAME_RE.test(fname) || fname.includes('__')) {
      problems.push(`${path}: invalid field name (must match ${FIELD_NAME_RE.source}, no "__")`)
    } else if (RESERVED_FIELDS.has(fname) || FORM_COLUMNS.includes(fname)) {
      problems.push(`${path}: reserved field name`)
    }
    if (!FORM_FIELD_KINDS.has(f.kind)) {
      problems.push(`${path}: ${f.kind} fields are not supported in forms`)
    } else if (f.kind === 'attachments') {
      checkAttachmentsField(f, path, problems)
    }
  }
  checkAttachmentBudget(fields, at, problems)
}
