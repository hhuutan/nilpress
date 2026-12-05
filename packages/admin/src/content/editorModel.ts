import type { AdminCollection, AdminField, EntryDocument, FieldError } from '@nilpress/core/shared'
import { errorsFromDetails } from '../fields'

/** The values of one scope: the shared fields (`data`) or one language. */
export type Scope = Record<string, unknown>
/** What the form holds: the shared values and each language's values. */
export type Values = { data: Scope; locales: Record<string, Scope> }
/** The changed fields, as a PATCH or POST body sends them. */
export type Patch = { data?: Scope; locales?: Record<string, Scope> }
/** Error messages by scope (`data` or a language code), then by widget name. */
export type ErrorMap = Record<string, Record<string, string>>

export const EMPTY_VALUES: Values = { data: {}, locales: {} }

export function valuesOf(doc: EntryDocument | null): Values {
  return doc === null ? EMPTY_VALUES : { data: doc.data, locales: doc.locales }
}

export const sharedFields = (col: AdminCollection) => col.fields.filter((f) => !f.localized)
export const localizedFields = (col: AdminCollection) => col.fields.filter((f) => f.localized)

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * A value as compared for "changed since load": empty values are one value (`null`), a color
 * ignores case, rich text compares its document only (the server adds `html`), and a group
 * compares its fields the same way.
 */
function canonical(field: AdminField | undefined, value: unknown): unknown {
  if (value === undefined || value === null || value === '') return null
  if (Array.isArray(value)) return value.length === 0 ? null : value
  switch (field?.kind) {
    case 'color':
      return typeof value === 'string' ? value.toLowerCase() : value
    case 'richText': {
      const doc = isObject(value) ? value.doc : undefined
      const content = isObject(doc) ? doc.content : undefined
      return Array.isArray(content) && content.length === 0 ? null : (doc ?? value)
    }
    case 'group': {
      if (!isObject(value)) return value
      const out: Record<string, unknown> = {}
      const known = new Set<string>()
      for (const child of field.fields ?? []) {
        known.add(child.name)
        const v = canonical(child, value[child.name])
        if (v !== null) out[child.name] = v
      }
      for (const [k, v] of Object.entries(value)) {
        if (!known.has(k) && canonical(undefined, v) !== null) out[k] = v
      }
      return Object.keys(out).length === 0 ? null : out
    }
    default:
      return value
  }
}

/** Structural equality; object key order and `undefined` keys do not matter. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((v, i) => deepEqual(v, b[i]))
  }
  if (!isObject(a) || !isObject(b)) return false
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const k of keys) if (!deepEqual(a[k], b[k])) return false
  return true
}

/** Whether a field's value is unchanged (see `canonical`). */
export function sameValue(field: AdminField | undefined, a: unknown, b: unknown): boolean {
  return a === b || deepEqual(canonical(field, a), canonical(field, b))
}

/** The fields of `fields` whose value in `now` differs from `base`. */
export function changedIn(fields: readonly AdminField[], base: Scope, now: Scope): Scope {
  const out: Scope = {}
  for (const field of fields) {
    if (field.widget === 'hidden' || field.kind === 'attachments') continue
    if (!(field.name in now)) continue
    if (!sameValue(field, base[field.name], now[field.name])) out[field.name] = now[field.name]
  }
  return out
}

/** Everything changed since `base`: what a save sends (never an untouched field). */
export function patchOf(col: AdminCollection, base: Values, now: Values): Patch {
  const patch: Patch = {}
  const data = changedIn(sharedFields(col), base.data, now.data)
  if (Object.keys(data).length > 0) patch.data = data
  const localized = localizedFields(col)
  const locales: Record<string, Scope> = {}
  for (const [locale, scope] of Object.entries(now.locales)) {
    const changed = changedIn(localized, base.locales[locale] ?? {}, scope)
    if (Object.keys(changed).length > 0) locales[locale] = changed
  }
  if (Object.keys(locales).length > 0) patch.locales = locales
  return patch
}

export const isEmptyPatch = (p: Patch) => p.data === undefined && p.locales === undefined

/** Whether a language has content: a localized value that is not empty (or `false`). */
export function hasContent(col: AdminCollection, scope: Scope | undefined): boolean {
  if (scope === undefined) return false
  return localizedFields(col).some((f) => {
    const v = canonical(f, scope[f.name])
    return v !== null && v !== false
  })
}

/** The languages with at least one non-empty localized value, in site order. */
export function localesWithContent(
  col: AdminCollection,
  values: Values,
  available: readonly string[],
): string[] {
  return available.filter((l) => hasContent(col, values.locales[l]))
}

function mergeScope(sent: Scope, now: Scope, saved: Scope | undefined): Scope | undefined {
  let out: Scope | undefined = saved
  for (const [k, v] of Object.entries(now)) {
    if (v !== sent[k]) out = { ...(out ?? {}), [k]: v }
  }
  return out
}

/**
 * The form after a write: the server's values, except the fields whose value in `now` is not the
 * one in `sent`, which keep what the user typed. For a save, `sent` is what the save sent (edits
 * made while it was in flight survive). For an action that sends no values (publish, review,
 * unpublish), `sent` is the document as last saved, so every unsaved edit survives and stays
 * dirty.
 */
export function mergeSaved(sent: Values, now: Values, saved: Values): Values {
  if (now === sent) return saved
  const data = mergeScope(sent.data, now.data, saved.data) ?? {}
  const locales: Record<string, Scope> = { ...saved.locales }
  for (const [locale, scope] of Object.entries(now.locales)) {
    const merged = mergeScope(sent.locales[locale] ?? {}, scope, saved.locales[locale])
    if (merged !== undefined) locales[locale] = merged
  }
  return { data, locales }
}

/** Sets one field from the latest values (two changes in one tick both land). */
export function withValue(values: Values, scope: string, name: string, value: unknown): Values {
  if (scope === 'data') return { ...values, data: { ...values.data, [name]: value } }
  return {
    ...values,
    locales: { ...values.locales, [scope]: { ...(values.locales[scope] ?? {}), [name]: value } },
  }
}

/** A 422's details as widget errors per scope; `''` holds entry-level errors. */
export function errorMapOf(
  col: AdminCollection,
  details: readonly FieldError[],
  locales: readonly string[],
): ErrorMap {
  const out: ErrorMap = {}
  const data = errorsFromDetails(details, 'data', sharedFields(col))
  if (Object.keys(data).length > 0) out.data = data
  for (const l of locales) {
    const scoped = errorsFromDetails(details, `locales.${l}`, localizedFields(col))
    if (Object.keys(scoped).length > 0) out[l] = scoped
  }
  return out
}

export const errorCount = (errors: ErrorMap): number =>
  Object.values(errors).reduce((n, scope) => n + Object.keys(scope).length, 0)

/** The fields another save changed: the fetched document against the one this form loaded. */
export function theirChanges(col: AdminCollection, loaded: Values, fetched: Values): Set<string> {
  const out = new Set<string>()
  for (const name of Object.keys(changedIn(sharedFields(col), loaded.data, fetched.data))) {
    out.add(`data:${name}`)
  }
  const locales = new Set([...Object.keys(loaded.locales), ...Object.keys(fetched.locales)])
  for (const l of locales) {
    const changed = changedIn(
      localizedFields(col),
      loaded.locales[l] ?? {},
      fetched.locales[l] ?? {},
    )
    for (const name of Object.keys(changed)) out.add(`${l}:${name}`)
  }
  return out
}
