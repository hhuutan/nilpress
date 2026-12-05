import { describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import { defineCollection, defineConfig } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { slug, text } from '../src/fields/builders'
import { absoluteUrl, buildRouteTable, matchRoute, urlFor } from '../src/site/router'
import { defineTheme } from '../src/site/theme'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const cfg = resolveConfig(testConfig)
const always = { ...cfg, site: { ...cfg.site, trailingSlash: 'always' as const } }
const themeRoutes = [
  { key: 'home', path: '/' },
  { key: 'services', path: { en: '/services', vi: '/dich-vu' } },
  { key: 'search', kind: 'search' as const, path: '/search' },
]
const table = buildRouteTable(cfg, themeRoutes)

describe('buildRouteTable', () => {
  it('builds list, item and theme routes with a path per locale', () => {
    const item = table.find((r) => r.key === 'projects:item')
    expect(item).toEqual({
      key: 'projects:item',
      kind: 'item',
      collection: 'projects',
      paths: { en: '/projects/:slug', vi: '/du-an/:slug' },
    })
    expect(table.find((r) => r.key === 'projects:list')?.paths).toEqual({
      en: '/projects',
      vi: '/projects',
    })
    expect(table.find((r) => r.key === 'search')?.kind).toBe('search')
    expect(table.find((r) => r.key === 'home')?.kind).toBe('static')
  })

  it('rejects duplicate paths within a locale', () => {
    expect(() => buildRouteTable(cfg, [...themeRoutes, { key: 'dup', path: '/projects' }])).toThrow(
      ConfigError,
    )
  })

  it('rejects an item path without :slug', () => {
    const projects = [...cfg.collections.values()].find((c) => c.name === 'projects')
    if (!projects) throw new Error('fixture missing projects')
    const bad = {
      ...cfg,
      collections: new Map([['projects', { ...projects, routes: { item: '/projects/fixed' } }]]),
    }
    expect(() => buildRouteTable(bad, [])).toThrow(ConfigError)
  })

  it('rejects a :param segment outside item routes', () => {
    for (const kind of ['static', 'search'] as const) {
      expect(() => buildRouteTable(cfg, [{ key: 'x', kind, path: '/tags/:slug' }])).toThrow(
        /Route "x" path "\/tags\/:slug" cannot have a ":slug" segment/,
      )
    }
    const projects = cfg.collections.get('projects')
    if (!projects) throw new Error('fixture missing projects')
    const listed = {
      ...cfg,
      collections: new Map([
        ['projects', { ...projects, routes: { ...projects.routes, list: '/projects/:slug/all' } }],
      ]),
    }
    expect(() => buildRouteTable(listed, [])).toThrow(/Route "projects:list"/)
    expect(() => buildRouteTable(cfg, [{ key: 'x', path: '/x/:id' }])).toThrow(ConfigError)
  })

  it('rejects any :param other than :slug in item routes', () => {
    const projects = cfg.collections.get('projects')
    if (!projects) throw new Error('fixture missing projects')
    const bad = {
      ...cfg,
      collections: new Map([
        ['projects', { ...projects, routes: { item: '/projects/:year/:slug' } }],
      ]),
    }
    expect(() => buildRouteTable(bad, [])).toThrow(/":year"/)
  })

  it('accepts only ASCII URL characters in route paths', () => {
    for (const path of ['/dự-án', '/Projects', '/a b', '/a?b', '/a#b', '/a%20b', '/a+b']) {
      expect(() => buildRouteTable(cfg, [{ key: 'x', path }]), path).toThrow(
        /only a-z, 0-9, "-", "_", "." and "~"/,
      )
    }
    const ok = buildRouteTable(cfg, [{ key: 'x', path: '/a-b_c.d~e/f9' }])
    expect(ok.find((r) => r.key === 'x')?.paths.en).toBe('/a-b_c.d~e/f9')
  })

  it('rejects paths that do not start with a slash and missing locales', () => {
    expect(() => buildRouteTable(cfg, [{ key: 'x', path: 'x' }])).toThrow(ConfigError)
    expect(() => buildRouteTable(cfg, [{ key: 'x', path: {} }])).toThrow(ConfigError)
  })
})

describe('locale fallback', () => {
  const route = [{ key: 'services', path: { en: '/services', vi: '/dich-vu' } }]
  const withLocales = (default_: string, available: string[]) =>
    resolveConfig({ ...testConfig, locales: { default: default_, available } })

  it("falls back to another locale's path", () => {
    const a = withLocales('en', ['en', 'fr'])
    const ta = buildRouteTable(a, route)
    expect(ta.find((r) => r.key === 'services')?.paths).toEqual({
      en: '/services',
      fr: '/services',
    })
    expect(matchRoute(ta, a, '/fr/services')?.route.key).toBe('services')
    const b = withLocales('fr', ['fr', 'de'])
    const tb = buildRouteTable(b, route)
    expect(tb.find((r) => r.key === 'services')?.paths).toEqual({
      fr: '/services',
      de: '/services',
    })
    expect(matchRoute(tb, b, '/services')?.locale).toBe('fr')
    expect(matchRoute(tb, b, '/de/services')?.locale).toBe('de')
    expect(() => buildRouteTable(cfg, [{ key: 'x', path: {} }])).toThrow(ConfigError)
  })
})

describe('route preference', () => {
  const pagesConfig = resolveConfig(
    defineConfig({
      ...testConfig,
      collections: [
        defineCollection('pages', {
          access: { read: 'public' },
          routes: { item: '/:slug' },
          fields: { title: text({ required: true }), slug: slug({ from: 'title' }) },
        }),
      ],
    }),
  )
  const pagesTable = buildRouteTable(pagesConfig, [
    { key: 'search', kind: 'search', path: '/search' },
  ])

  it('prefers a pattern without :slug over one with it', () => {
    expect(matchRoute(pagesTable, pagesConfig, '/search')?.route.key).toBe('search')
    expect(matchRoute(pagesTable, pagesConfig, '/about')?.route.key).toBe('pages:item')
    const reversed = [...pagesTable].reverse()
    expect(matchRoute(reversed, pagesConfig, '/search')?.route.key).toBe('search')
  })
})

describe('theme and collection route checks', () => {
  const withProjects = (over: Record<string, unknown>) => {
    const projects = (testConfig.collections ?? []).find((c) => c.name === 'projects')
    if (!projects) throw new Error('fixture missing projects')
    return defineConfig({
      ...testConfig,
      theme: testTheme,
      collections: [
        ...(testConfig.collections ?? []).filter((c) => c.name !== 'projects'),
        { ...projects, ...over },
      ],
    })
  }

  it('rejects a routed collection that is not public', () => {
    const bad = withProjects({ access: { read: 'members.read' } })
    expect(() => createApp(bad)).toThrow(/routed collections must be public/)
  })

  it('rejects a collection route without a theme route', () => {
    const noItem = defineTheme({
      ...testTheme,
      routes: Object.fromEntries(
        Object.entries(testTheme.routes).filter(([k]) => k !== 'projects:item'),
      ),
    })
    expect(() => createApp(defineConfig({ ...testConfig, theme: noItem }))).toThrow(
      /no "projects:item" route/,
    )
    const noList = defineTheme({
      ...testTheme,
      routes: Object.fromEntries(
        Object.entries(testTheme.routes).filter(([k]) => k !== 'projects:list'),
      ),
    })
    expect(() => createApp(defineConfig({ ...testConfig, theme: noList }))).toThrow(
      /no "projects:list" route/,
    )
  })

  it('rejects a theme collection key without a matching collection route', () => {
    const extra = defineTheme({
      ...testTheme,
      routes: { ...testTheme.routes, 'project:item': { view: () => null } },
    })
    expect(() => createApp(defineConfig({ ...testConfig, theme: extra }))).toThrow(/"project:item"/)
    const noRoute = defineTheme({
      ...testTheme,
      routes: { ...testTheme.routes, 'categories:list': { view: () => null } },
    })
    expect(() => createApp(defineConfig({ ...testConfig, theme: noRoute }))).toThrow(
      /"categories:list"/,
    )
  })

  it('accepts the test theme', () => {
    expect(() => createApp(defineConfig({ ...testConfig, theme: testTheme }))).not.toThrow()
  })
})

describe('matchRoute', () => {
  it('matches default-locale items', () => {
    const m = matchRoute(table, cfg, '/projects/hello')
    expect(m?.route.key).toBe('projects:item')
    expect(m?.locale).toBe('en')
    expect(m?.params).toEqual({ slug: 'hello' })
  })

  it('matches non-default locale paths', () => {
    const m = matchRoute(table, cfg, '/vi/du-an/xin-chao')
    expect(m?.locale).toBe('vi')
    expect(m?.params.slug).toBe('xin-chao')
    expect(matchRoute(table, cfg, '/vi/dich-vu')?.route.key).toBe('services')
  })

  it('does not match other-locale paths or unknown prefixes', () => {
    expect(matchRoute(table, cfg, '/vi/projects/x')).toBeNull()
    expect(matchRoute(table, cfg, '/fr/projects/x')).toBeNull()
    expect(matchRoute(table, cfg, '/en/projects/x')).toBeNull()
  })

  it('matches home per locale, ignoring a trailing slash', () => {
    expect(matchRoute(table, cfg, '/')).toMatchObject({ locale: 'en', route: { key: 'home' } })
    expect(matchRoute(table, cfg, '/vi')).toMatchObject({ locale: 'vi', route: { key: 'home' } })
    expect(matchRoute(table, cfg, '/vi/')).toMatchObject({ locale: 'vi', route: { key: 'home' } })
    expect(matchRoute(table, cfg, '/projects/')?.route.key).toBe('projects:list')
  })

  it('rejects invalid slugs and extra segments', () => {
    expect(matchRoute(table, cfg, '/projects/Hello')).toBeNull()
    expect(matchRoute(table, cfg, '/projects/a/b')).toBeNull()
    expect(matchRoute(table, cfg, '/projects/a--b')).toBeNull()
  })

  it('decodes percent-encoding once and tolerates malformed input', () => {
    expect(matchRoute(table, cfg, '/projects/he%6clo')?.params.slug).toBe('hello')
    expect(matchRoute(table, cfg, '/projects/%E0%A4%A')).toBeNull()
    expect(matchRoute(table, cfg, '/projects/a%252fb')).toBeNull()
    expect(matchRoute(table, cfg, '/projects%2Fhello')).toBeNull()
    expect(matchRoute(table, cfg, '/vi%2Fdu-an%2Fa')).toBeNull()
  })

  it('matches the search route', () => {
    expect(matchRoute(table, cfg, '/search')?.route.kind).toBe('search')
  })
})

describe('urlFor', () => {
  it('builds locale-prefixed urls', () => {
    expect(urlFor(table, cfg, 'projects:item', 'vi', { slug: 'a' })).toBe('/vi/du-an/a')
    expect(urlFor(table, cfg, 'projects:item', 'en', { slug: 'a' })).toBe('/projects/a')
    expect(urlFor(table, cfg, 'home', 'en')).toBe('/')
    expect(urlFor(table, cfg, 'home', 'vi')).toBe('/vi')
  })

  it('applies the trailing slash rule', () => {
    expect(urlFor(table, always, 'projects:item', 'vi', { slug: 'a' })).toBe('/vi/du-an/a/')
    expect(urlFor(table, always, 'home', 'en')).toBe('/')
    expect(urlFor(table, always, 'home', 'vi')).toBe('/vi/')
  })

  it('throws on unknown key, missing slug or unknown locale', () => {
    expect(() => urlFor(table, cfg, 'nope', 'en')).toThrow()
    expect(() => urlFor(table, cfg, 'projects:item', 'en')).toThrow()
    expect(() => urlFor(table, cfg, 'home', 'fr')).toThrow()
  })

  it('builds absolute urls from the origin', () => {
    expect(absoluteUrl(cfg, '/vi/du-an/a')).toBe('https://example.test/vi/du-an/a')
  })
})
