import type { Labels } from '@nilpress/core/shared'
import { signal } from '@preact/signals'
import en from '../i18n/en.json'

export type AdminLocale = 'en' | 'vi'
export const LOCALE_KEY = 'np.adminLocale'

type Strings = Record<string, string>

/** The active admin language. Reading it inside a component subscribes the component. */
export const locale = signal<AdminLocale>('en')
const strings = signal<Strings>(en)
const warned = new Set<string>()

/** The stored language, else the browser's (`vi*` → `vi`), else English. */
export function detectLocale(): AdminLocale {
  try {
    const stored = localStorage.getItem(LOCALE_KEY)
    if (stored === 'en' || stored === 'vi') return stored
  } catch {
    // Storage may be blocked: fall through to the browser language.
  }
  return typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('vi')
    ? 'vi'
    : 'en'
}

/**
 * Selects the admin language and loads its strings. Await it before the first render: Vietnamese
 * comes from a lazy chunk (`i18n-vi-*`); English is already in the initial one.
 */
export async function setLocale(next: AdminLocale = detectLocale()): Promise<void> {
  let loaded: Strings = en
  if (next === 'vi') {
    try {
      loaded = (await import('../i18n/vi.json')).default
    } catch {
      // The chunk failed to load: show English rather than a blank page.
      next = 'en'
    }
  }
  strings.value = loaded
  locale.value = next
}

/** Remembers the choice and switches to it. */
export async function chooseLocale(next: AdminLocale): Promise<void> {
  try {
    localStorage.setItem(LOCALE_KEY, next)
  } catch {
    // Not persisted; the switch still applies to this page.
  }
  await setLocale(next)
}

/** The string for `key` with `{name}` placeholders filled; a missing key returns the key. */
export function t(key: string, vars?: Record<string, string | number>): string {
  const text = strings.value[key] ?? (en as Strings)[key]
  if (text === undefined) {
    if (import.meta.env.DEV && !warned.has(key)) {
      warned.add(key)
      console.warn(`[i18n] Missing string "${key}"`)
    }
    return key
  }
  if (vars === undefined) return text
  return text.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m))
}

/** A config label in the admin language, else English, else the first value. */
export function label(labels: Labels): string {
  if (typeof labels === 'string') return labels
  return labels[locale.value] ?? labels.en ?? Object.values(labels)[0] ?? ''
}
