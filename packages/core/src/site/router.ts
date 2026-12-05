import type { RoutePath } from '../content/define'
import { ConfigError, type ResolvedConfig } from '../content/resolve'

export interface RouteDef {
  key: string
  kind: 'static' | 'list' | 'item' | 'search'
  collection: string | null
  paths: Record<string, string>
  /** `false`: the page is left out of the pages sitemap (set from `ThemeRoute.sitemap`). */
  sitemap?: false
}

export interface ThemeRouteInput {
  key: string
  kind?: 'static' | 'search'
  path: RoutePath
  sitemap?: false
}

export interface RouteMatch {
  route: RouteDef
  locale: string
  params: { slug?: string }
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/** A literal route segment: URL-safe ASCII only, so paths never need percent-encoding. */
const SEGMENT_RE = /^[a-z0-9._~-]+$/

function segmentsOf(path: string): string[] {
  return path.split('/').filter((s) => s !== '')
}

/**
 * The problems of the segments of `path`: a literal segment must be URL-safe ASCII
 * (`[a-z0-9._~-]`), and a `:param` segment is allowed only as the `:slug` of an item route.
 */
function segmentProblems(label: string, path: string, kind: RouteDef['kind']): string[] {
  const problems: string[] = []
  for (const seg of segmentsOf(path)) {
    if (seg.startsWith(':')) {
      if (kind !== 'item') {
        problems.push(
          `Route "${label}" path "${path}" cannot have a "${seg}" segment: only item routes take a ":slug"`,
        )
      } else if (seg !== ':slug') {
        problems.push(`Route "${label}" path "${path}" has "${seg}": the only parameter is ":slug"`)
      }
    } else if (!SEGMENT_RE.test(seg)) {
      problems.push(
        `Route "${label}" path "${path}" has segment "${seg}": use only a-z, 0-9, "-", "_", "." and "~" ` +
          '(ASCII URL paths, e.g. "/du-an" rather than "/dự-án")',
      )
    }
  }
  return problems
}

function pathsFor(
  label: string,
  path: RoutePath,
  kind: RouteDef['kind'],
  locales: string[],
  problems: string[],
  defaultLocale: string,
): Record<string, string> {
  const out: Record<string, string> = {}
  // A locale missing from the map uses the default locale's path, else the first one given.
  const fallback = typeof path === 'string' ? path : (path[defaultLocale] ?? Object.values(path)[0])
  for (const locale of locales) {
    const p = typeof path === 'string' ? path : (path[locale] ?? fallback)
    if (p === undefined) {
      problems.push(`Route "${label}" has no path for locale "${locale}"`)
    } else if (!p.startsWith('/')) {
      problems.push(`Route "${label}" path "${p}" must start with "/"`)
    } else {
      problems.push(...segmentProblems(label, p, kind))
      out[locale] = p
    }
  }
  return out
}

export function buildRouteTable(
  config: ResolvedConfig,
  themeRoutes: ThemeRouteInput[],
): RouteDef[] {
  const problems: string[] = []
  const table: RouteDef[] = []
  const locales = config.locales.available

  for (const [name, col] of config.collections) {
    if (col.routes.list !== undefined || col.routes.item !== undefined) {
      if (col.access.read !== 'public') {
        problems.push(
          `Collection "${name}" has routes but its read access is "${col.access.read}": routed collections must be public`,
        )
      }
    }
    for (const kind of ['list', 'item'] as const) {
      const path = col.routes[kind]
      if (path === undefined) continue
      const key = `${name}:${kind}`
      const paths = pathsFor(key, path, kind, locales, problems, config.locales.default)
      if (kind === 'item') {
        if (col.slugField === null) problems.push(`Route "${key}" needs a slug field`)
        for (const p of Object.values(paths)) {
          const count = segmentsOf(p).filter((s) => s === ':slug').length
          if (count !== 1)
            problems.push(`Route "${key}" path "${p}" must contain one ":slug" segment`)
        }
      }
      table.push({ key, kind, collection: name, paths })
    }
  }

  for (const t of themeRoutes) {
    const kind = t.kind ?? 'static'
    table.push({
      key: t.key,
      kind,
      collection: null,
      paths: pathsFor(t.key, t.path, kind, locales, problems, config.locales.default),
      ...(t.sitemap === false ? { sitemap: false as const } : {}),
    })
  }

  const keys = new Set<string>()
  for (const r of table) {
    if (keys.has(r.key)) problems.push(`Duplicate route key "${r.key}"`)
    keys.add(r.key)
  }
  for (const locale of locales) {
    const seen = new Map<string, string>()
    for (const r of table) {
      const p = r.paths[locale]
      if (p === undefined) continue
      const norm = `/${segmentsOf(p).join('/')}`
      const prev = seen.get(norm)
      if (prev !== undefined) {
        problems.push(
          `Routes "${prev}" and "${r.key}" both resolve to "${norm}" in locale "${locale}"`,
        )
      } else {
        seen.set(norm, r.key)
      }
    }
  }

  if (problems.length > 0) throw new ConfigError(problems)
  return table
}

function matchSegments(pattern: string[], actual: string[]): { slug?: string } | null {
  if (pattern.length !== actual.length) return null
  const params: { slug?: string } = {}
  for (let i = 0; i < pattern.length; i++) {
    const want = pattern[i] as string
    const got = actual[i] as string
    if (want === ':slug') {
      if (!SLUG_RE.test(got)) return null
      params.slug = got
    } else if (want !== got) {
      return null
    }
  }
  return params
}

export function matchRoute(
  table: RouteDef[],
  config: ResolvedConfig,
  pathname: string,
): RouteMatch | null {
  const segs: string[] = []
  for (const raw of segmentsOf(pathname)) {
    let seg: string
    try {
      seg = decodeURIComponent(raw)
    } catch {
      return null
    }
    if (seg.includes('/')) return null
    segs.push(seg)
  }
  let locale = config.locales.default
  const first = segs[0]
  if (first !== undefined && first !== locale && config.locales.available.includes(first)) {
    locale = first
    segs.shift()
  }
  // A pattern without `:slug` beats one with it, so `/search` wins over `/:slug`.
  for (const withSlug of [false, true]) {
    for (const route of table) {
      const p = route.paths[locale]
      if (p === undefined) continue
      const pattern = segmentsOf(p)
      if (pattern.includes(':slug') !== withSlug) continue
      const params = matchSegments(pattern, segs)
      if (params) return { route, locale, params }
    }
  }
  return null
}

/** The locale a site path is in: its first segment when that is a non-default locale. */
export function localeOfPath(config: ResolvedConfig, pathname: string): string {
  const first = pathname.split('/')[1] ?? ''
  const { available, default: fallback } = config.locales
  return first !== fallback && available.includes(first) ? first : fallback
}

export function urlFor(
  table: RouteDef[],
  config: ResolvedConfig,
  key: string,
  locale: string,
  params: { slug?: string } = {},
): string {
  const route = table.find((r) => r.key === key)
  if (!route) throw new Error(`Unknown route "${key}"`)
  const pattern = route.paths[locale]
  if (pattern === undefined) throw new Error(`Route "${key}" has no path for locale "${locale}"`)
  const segs = segmentsOf(pattern).map((s) => {
    if (s !== ':slug') return s
    if (!params.slug) throw new Error(`Route "${key}" requires a slug`)
    return params.slug
  })
  if (locale !== config.locales.default) segs.unshift(locale)
  const joined = `/${segs.join('/')}`
  if (segs.length === 0) return '/'
  return config.site.trailingSlash === 'always' ? `${joined}/` : joined
}

/**
 * Where `pathname` redirects to under the trailing-slash policy, or `null` when it conforms.
 * `/` and paths whose last non-empty segment contains a `.` are exempt. The target starts
 * with a single `/`, so it can never read as a protocol-relative URL to another host.
 */
export function trailingSlashTarget(mode: 'never' | 'always', pathname: string): string | null {
  if (pathname === '/') return null
  const last = pathname
    .split('/')
    .filter((s) => s !== '')
    .at(-1)
  if (last?.includes('.')) return null
  let target: string
  if (mode === 'never') {
    if (!pathname.endsWith('/')) return null
    target = pathname.replace(/\/+$/, '')
  } else {
    if (pathname.endsWith('/')) return null
    target = `${pathname}/`
  }
  return target.replace(/^\/+/, '/') || '/'
}

/** The path as redirect rows store it: decoded, except for reserved characters, in NFC. */
export function decodePath(pathname: string): string {
  try {
    return decodeURI(pathname).normalize('NFC')
  } catch {
    return pathname.normalize('NFC')
  }
}

export function absoluteUrl(config: ResolvedConfig, path: string): string {
  return config.site.origin + path
}
