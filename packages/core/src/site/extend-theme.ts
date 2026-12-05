import { defineTheme, type Theme, type ThemeDef, type ThemeRoute } from './theme'
import type { ThemeOption } from './theme-options'

export interface ThemeOverrides
  extends Partial<Pick<ThemeDef, 'layout' | 'notFound' | 'gone' | 'feed'>> {
  /** Merged per key: a partial route is merged into the base route, `null` removes the route. */
  routes?: Record<string, Partial<ThemeRoute> | null>
  /** Deep-merged: locale → key → text. */
  strings?: Record<string, Record<string, string>>
  /** `null` removes an option, a new key adds one, an existing key is replaced. */
  options?: Record<string, ThemeOption | null>
}

/**
 * A new theme from `base` with `overrides` applied (the base is not changed). The merged
 * definition goes through `defineTheme` again, so its checks re-run. The result keeps
 * `base.name`: the base's package assets still resolve, and files in the site's own
 * `theme/assets/` are reachable through the `local/` fallback of `ctx.asset`.
 */
export function extendTheme(base: Theme, overrides: ThemeOverrides): Theme {
  const routes: Record<string, ThemeRoute> = { ...base.routes }
  for (const [key, patch] of Object.entries(overrides.routes ?? {})) {
    if (patch === null) delete routes[key]
    else routes[key] = { ...routes[key], ...patch } as ThemeRoute
  }
  const strings: Record<string, Record<string, string>> = {}
  for (const [locale, table] of Object.entries(base.strings)) strings[locale] = { ...table }
  for (const [locale, table] of Object.entries(overrides.strings ?? {})) {
    strings[locale] = { ...strings[locale], ...table }
  }
  const options: Record<string, ThemeOption> = { ...base.options }
  for (const [key, option] of Object.entries(overrides.options ?? {})) {
    if (option === null) delete options[key]
    else options[key] = option
  }
  const def: ThemeDef = {
    name: base.name,
    layout: overrides.layout ?? base.layout,
    routes,
    notFound: overrides.notFound ?? base.notFound,
    gone: overrides.gone ?? base.gone,
    strings,
  }
  if (Object.keys(options).length > 0) def.options = options
  const feed = overrides.feed ?? base.feed
  if (feed !== undefined) def.feed = feed
  return defineTheme(def)
}
