import { permissionIssue } from '../auth/roles'
import { systemSchema } from '../auth/schema'
import type { ResolvedCollection } from '../content/resolve'
import { siteSystemTables } from '../site/schema'
import type { Plugin } from './define'

/**
 * Names that user and plugin collections and singletons may not take: `site` is built in, the
 * rest are taken by API paths and built-in features. (A built-in `theme` singleton is injected
 * after these checks.)
 */
export const RESERVED_COLLECTIONS = new Set(['site', 'theme', 'media', 'audit', 'forms', 'plugins'])

const PLUGIN_NAME = /^[a-z][a-z0-9-]{0,30}$/
const CRUD_ACTIONS = new Set(['read', 'create', 'update', 'delete', 'publish'])
const PUBLIC_PATH = /^\/[A-Za-z0-9._~/{}:[\],+*\\-]+$/
const BANNED_PREFIX = /^\/(api|admin|media|forms)(?![A-Za-z0-9_-])/

/** The prefix of a plugin's table and index names. */
function tablePrefix(name: string): string {
  return `p_${name.replace(/-/g, '_')}_`
}

/** Validates the plugins' names, permissions and public routes. */
export function checkPlugins(plugins: Plugin[], problems: string[]): void {
  const seen = new Set<string>()
  for (const plugin of plugins) {
    const { name } = plugin
    if (!PLUGIN_NAME.test(name)) {
      problems.push(`Invalid plugin name "${name}" (must match ${PLUGIN_NAME.source})`)
      continue
    }
    if (seen.has(name)) problems.push(`Duplicate plugin name "${name}"`)
    seen.add(name)

    for (const permission of plugin.permissions ?? []) {
      const at = `Plugin "${name}" permission "${permission}"`
      if (permissionIssue(permission) !== null) problems.push(`${at} is not a valid permission`)
      else if (!permission.startsWith(`${name}.`)) problems.push(`${at} must start with "${name}."`)
      else {
        const parts = permission.split('.')
        if (parts.length === 2 && CRUD_ACTIONS.has(parts[1] as string)) {
          problems.push(`${at} would be granted implicitly by the built-in roles`)
        }
      }
    }

    for (const route of plugin.publicRoutes ?? []) {
      const at = `Plugin "${name}" public route "${route.path}"`
      if (!PUBLIC_PATH.test(route.path)) problems.push(`${at} is not a valid path`)
      else if (BANNED_PREFIX.test(route.path)) {
        problems.push(`${at} must not start with /api, /admin, /media or /forms`)
      }
    }
  }
}

/** Validates the plugins' table and index names against each other and the core tables. */
export function checkPluginTables(
  plugins: Plugin[],
  collections: Map<string, ResolvedCollection>,
  problems: string[],
): void {
  const taken = new Set<string>()
  for (const t of [...systemSchema(), ...siteSystemTables()]) {
    taken.add(t.name)
    if (t.kind === 'table') for (const i of t.indexes) taken.add(i.name)
  }
  for (const c of collections.values()) {
    const { main, locales, draftMain, draftLocales, fts, relations } = c.tables
    for (const n of [main, locales, draftMain, draftLocales, fts]) if (n !== null) taken.add(n)
    for (const r of Object.values(relations)) taken.add(r.live).add(r.draft)
  }
  const claim = (plugin: Plugin, kind: string, table: string): void => {
    const prefix = tablePrefix(plugin.name)
    const suffix = table.slice(prefix.length)
    if (!table.startsWith(prefix) || !/^[a-z0-9_]{1,40}$/.test(suffix)) {
      problems.push(
        `Plugin "${plugin.name}" ${kind} "${table}" must match ${prefix}[a-z0-9_]{1,40}`,
      )
    } else if (taken.has(table)) {
      problems.push(`Plugin "${plugin.name}" ${kind} "${table}" is already in use`)
    }
    taken.add(table)
  }
  for (const plugin of plugins) {
    if (!PLUGIN_NAME.test(plugin.name)) continue
    for (const t of plugin.tables ?? []) {
      claim(plugin, 'table', t.name)
      if (t.kind === 'table') for (const i of t.indexes) claim(plugin, 'index', i.name)
    }
  }
}
