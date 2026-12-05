import { validateRichText } from '../richtext/validate'
import type { FieldDef, FieldError } from './types'

export const DEFAULT_TEXT_MAX = 500
export const DEFAULT_TEXTAREA_MAX = 20000
export const DEFAULT_IMAGES_MAX = 100
export const SLUG_MAX = 200
export const JSON_MAX_BYTES = 65536

const COLOR_RE = /^#[0-9a-fA-F]{6}$/
const ID_RE = /^[0-9a-z]{12}$/
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

type Code = FieldError['code']

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)
}

function validDate(s: string): boolean {
  const m = DATE_RE.exec(s)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

function validDatetime(s: string): boolean {
  const m = DATETIME_RE.exec(s)
  return m !== null && validDate(m[1] as string)
}

/** Whether `value` holds a U+0000 in any string, at any depth (a rich-text document). */
function hasNul(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\u0000')
  if (Array.isArray(value)) return value.some(hasNul)
  if (isPlainObject(value)) return Object.values(value).some(hasNul)
  return false
}

function checkId(value: unknown): Code | null {
  if (typeof value !== 'string') return 'type'
  return ID_RE.test(value) ? null : 'pattern'
}

function checkValue(def: FieldDef, value: unknown): Code | null {
  switch (def.kind) {
    case 'text':
    case 'textarea': {
      if (typeof value !== 'string') return 'type'
      if (hasNul(value)) return 'invalid_character'
      const max = def.maxLength ?? (def.kind === 'text' ? DEFAULT_TEXT_MAX : DEFAULT_TEXTAREA_MAX)
      if (value.length > max) return 'max_length'
      if (def.kind === 'text' && def.pattern && value !== '' && !def.pattern.test(value)) {
        return 'pattern'
      }
      return null
    }
    case 'richText':
      // Value shape is { doc }; any extra `html` key is ignored (regenerated on write).
      if (!isPlainObject(value) || !validateRichText(value.doc)) return 'type'
      return hasNul(value.doc) ? 'invalid_character' : null
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'type'
      if (def.integer && !Number.isInteger(value)) return 'type'
      if (def.min !== undefined && value < def.min) return 'range'
      if (def.max !== undefined && value > def.max) return 'range'
      return null
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : 'type'
    case 'date':
      if (typeof value !== 'string') return 'type'
      return validDate(value) ? null : 'pattern'
    case 'datetime':
      if (typeof value !== 'string') return 'type'
      return validDatetime(value) ? null : 'pattern'
    case 'select':
      if (typeof value !== 'string') return 'type'
      return def.options.includes(value) ? null : 'enum'
    case 'slug':
      if (typeof value !== 'string') return 'type'
      if (hasNul(value)) return 'invalid_character'
      if (value.length > SLUG_MAX) return 'max_length'
      return SLUG_RE.test(value) ? null : 'pattern'
    case 'image':
    case 'file':
      return checkId(value)
    case 'images': {
      if (!Array.isArray(value)) return 'type'
      if (value.length > (def.max ?? DEFAULT_IMAGES_MAX)) return 'too_many'
      for (const id of value) {
        const c = checkId(id)
        if (c) return c
      }
      return null
    }
    case 'relation': {
      if (!def.many) return checkId(value)
      if (!Array.isArray(value)) return 'type'
      for (const id of value) {
        const c = checkId(id)
        if (c) return c
      }
      return null
    }
    case 'json': {
      let s: string | undefined
      try {
        s = JSON.stringify(value)
      } catch {
        return 'type'
      }
      if (s === undefined) return 'type'
      return new TextEncoder().encode(s).length > JSON_MAX_BYTES ? 'max_length' : null
    }
    case 'color':
      if (typeof value !== 'string') return 'type'
      return COLOR_RE.test(value) ? null : 'pattern'
    case 'group':
      return isPlainObject(value) ? null : 'type'
  }
}

export function validateFields(
  fields: Record<string, FieldDef>,
  values: Record<string, unknown>,
  opts: { enforceRequired: boolean; pathPrefix?: string },
): FieldError[] {
  const errors: FieldError[] = []
  const prefix = opts.pathPrefix ?? ''

  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(fields, key)) errors.push({ path: prefix + key, code: 'unknown_field' })
  }

  for (const [name, def] of Object.entries(fields)) {
    const path = prefix + name
    const value = Object.hasOwn(values, name) ? values[name] : undefined
    if (opts.enforceRequired && def.required && isEmpty(value)) {
      errors.push({ path, code: 'required' })
      continue
    }
    if (value === undefined || value === null) continue
    const code = checkValue(def, value)
    if (code) {
      errors.push({ path, code })
      continue
    }
    if (def.kind === 'group') {
      errors.push(
        ...validateFields(def.fields, value as Record<string, unknown>, {
          enforceRequired: opts.enforceRequired,
          pathPrefix: `${path}.`,
        }),
      )
    }
  }
  return errors
}
