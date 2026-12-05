import { raw } from 'hono/html'
import { type CollectionDef, defineSingleton } from '../content/define'
import type { EntryView } from '../content/types'
import type { FieldDef } from '../fields/types'
import { isPlainObject, validateFields } from '../fields/validate'
import type { DataLoader } from './loader'
import { settingsView } from './settings'

/** A theme option: a field with an optional default. */
export type ThemeOption = FieldDef & { default?: unknown }

export const THEME_SINGLETON_NAME = 'theme'

const OPTION_KINDS = new Set([
  'text',
  'textarea',
  'number',
  'boolean',
  'select',
  'color',
  'image',
  'group',
])
const FIELD_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/

/** Problems with the options a theme declares: kinds, localization and defaults. */
export function checkThemeOptions(
  options: Record<string, ThemeOption>,
  problems: string[],
  parents: string[] = [],
): void {
  for (const [name, option] of Object.entries(options)) {
    const path = `theme.options.${[...parents, name].join('.')}`
    if (!OPTION_KINDS.has(option.kind)) {
      problems.push(`${path}: ${option.kind} fields are not allowed as theme options`)
      continue
    }
    if (option.localized && option.kind !== 'text' && option.kind !== 'textarea') {
      problems.push(`${path}: only text and textarea options can be localized`)
    }
    if (option.kind === 'group') {
      checkThemeOptions(option.fields, problems, [...parents, name])
    }
    if (option.default !== undefined && FIELD_NAME_RE.test(name)) {
      const { default: value, ...def } = option
      const errors = validateFields(
        { [name]: def as FieldDef },
        { [name]: value },
        {
          enforceRequired: false,
        },
      )
      if (errors.length > 0) problems.push(`${path}: the default is not valid (${errors[0]?.code})`)
    }
  }
}

/** A field definition without `default`, at every depth of a group. */
function withoutDefault(option: ThemeOption): FieldDef {
  const { default: _default, ...def } = option
  if (def.kind !== 'group') return def as FieldDef
  return { ...def, fields: withoutDefaults(def.fields) }
}

const withoutDefaults = (options: Record<string, ThemeOption>): Record<string, FieldDef> =>
  Object.fromEntries(Object.entries(options).map(([name, o]) => [name, withoutDefault(o)]))

/** The built-in `theme` singleton for a theme's options (the options without their defaults). */
export function themeSingleton(options: Record<string, ThemeOption>): CollectionDef {
  return defineSingleton(THEME_SINGLETON_NAME, {
    label: { en: 'Theme options', vi: 'Tùy chọn giao diện' },
    drafts: true,
    access: {
      read: 'public',
      create: 'settings.manage',
      update: 'settings.manage',
      delete: 'settings.manage',
      publish: 'settings.manage',
    },
    fields: withoutDefaults(options),
  })
}

/**
 * An option's value with its default: a missing or null value becomes the default (else null).
 * A group is always an object of its children, each filled the same way, so a theme can read
 * `ctx.options.<group>.<child>` on a fresh site or after a partial save.
 */
function withDefaults(option: ThemeOption, value: unknown): unknown {
  const base = value ?? option.default ?? null
  if (option.kind !== 'group') return base
  if (base !== null && !isPlainObject(base)) return base
  const saved = base ?? {}
  return Object.fromEntries(
    Object.entries(option.fields).map(([name, child]) => [name, withDefaults(child, saved[name])]),
  )
}

/** The live option values: each missing or null value replaced by the option's default. */
export async function loadThemeOptions(
  loader: DataLoader,
  options: Record<string, ThemeOption> | undefined,
  locale: string,
): Promise<Record<string, unknown>> {
  if (options === undefined) return {}
  const view: EntryView | null = await settingsView(loader, THEME_SINGLETON_NAME, locale)
  const out: Record<string, unknown> = {}
  for (const [name, option] of Object.entries(options)) {
    out[name] = withDefaults(option, view?.fields[name])
  }
  return out
}

const KEY_RE = /^[a-z][a-z0-9-]*$/
const VALUE_RES = [/^#[0-9a-f]{6}$/, /^-?\d+(\.\d+)?(px|rem|em|%)?$/, /^[a-z][a-z0-9-]{0,40}$/]

/** `<style>:root{--k:v}</style>` for the safe entries of `map`; others are logged and skipped. */
export function cssVars(map: Record<string, string | number | null | undefined>): unknown {
  const rules: string[] = []
  for (const [key, value] of Object.entries(map)) {
    if (value === null || value === undefined) continue
    const text = String(value)
    if (!KEY_RE.test(key) || !VALUE_RES.some((re) => re.test(text))) {
      console.error(`cssVars: skipped "${key}": not a safe CSS variable or value`)
      continue
    }
    rules.push(`--${key}:${text}`)
  }
  return raw(`<style>:root{${rules.join(';')}}</style>`)
}
