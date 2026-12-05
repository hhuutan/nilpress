import type { AdminField, FieldError } from '@nilpress/core/shared'
import { label, t } from '../lib/i18n'

/** Finds a field by a dotted widget name (`address.city` walks into the `address` group). */
export function findField(fields: readonly AdminField[], name: string): AdminField | undefined {
  const [head, ...rest] = name.split('.')
  const field = fields.find((f) => f.name === head)
  if (field === undefined || rest.length === 0) return field
  return findField(field.fields ?? [], rest.join('.'))
}

function helpOf(field: AdminField | undefined): string | null {
  if (field === undefined || field.help === null) return null
  const text = label(field.help)
  return text === '' ? null : text
}

/** The message for one error code on a field. One i18n string per code. */
export function fieldErrorMessage(code: FieldError['code'], field?: AdminField): string {
  const c = field?.constraints
  switch (code) {
    case 'required':
      return t('error.required')
    case 'type':
      return t('error.type')
    case 'enum':
      return t('error.enum')
    case 'pattern': {
      const help = helpOf(field)
      if (field?.kind === 'color') {
        return help === null ? t('error.color') : `${t('error.color')} ${help}`
      }
      return help === null ? t('error.pattern') : t('error.pattern_help', { help })
    }
    case 'max_length':
      return c?.maxLength === undefined
        ? t('error.max_length')
        : t('error.field_max', { max: c.maxLength })
    case 'range':
      if (c?.min !== undefined && c.max !== undefined) {
        return t('error.range', { min: c.min, max: c.max })
      }
      if (c?.min !== undefined) return t('error.range_min', { min: c.min })
      if (c?.max !== undefined) return t('error.range_max', { max: c.max })
      return t('error.range_any')
    case 'too_many':
      return c?.maxItems === undefined
        ? t('error.too_many')
        : t('error.too_many_max', { max: c.maxItems })
    case 'too_large':
      return t('field.err.too_large')
    case 'invalid_character':
      return t('error.invalid_character')
    case 'unknown_field':
      return t('error.unknown_field')
    case 'unknown_locale':
      return t('error.unknown_locale')
    case 'rejected':
      return t('error.rejected')
  }
}

/**
 * Maps the server's validation paths to widget names for one scope: `data` (the shared fields)
 * or `locales.<l>` (one language). A path outside the scope is left out; a path naming the scope
 * itself (or an empty path) maps to the key `''`. A group's fields use dotted names.
 */
export function errorsFromDetails(
  details: readonly FieldError[],
  scope: string,
  fields: readonly AdminField[] = [],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const d of details) {
    let key: string
    if (d.path === scope || (d.path === '' && scope === 'data')) key = ''
    else if (d.path.startsWith(`${scope}.`)) key = d.path.slice(scope.length + 1)
    else continue
    // The first error of a field wins.
    if (!(key in out)) out[key] = fieldErrorMessage(d.code, findField(fields, key))
  }
  return out
}

/**
 * The `slug_taken` error as widget errors. `owner` is the error's `details`: `locale` is the
 * language holding the clash, `null` for a shared slug. `title` is the other entry's title.
 */
export function slugTakenErrors(
  owner: { locale: string | null; entryId?: string } | undefined,
  scope: string,
  slugName: string,
  title: string | null,
): Record<string, string> {
  const at = owner?.locale ?? null
  if (scope !== (at === null ? 'data' : `locales.${at}`)) return {}
  return {
    [slugName]:
      title === null || title === ''
        ? t('error.slug_taken_untitled')
        : t('error.slug_taken', { title }),
  }
}
