import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { html } from 'hono/html'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS } from '../src/auth/principal'
import { defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { definePlugin } from '../src/plugins/define'
import { PathIndex } from '../src/site/paths'
import { RedirectStore } from '../src/site/redirects'
import { buildRouteTable } from '../src/site/router'
import { defineTheme, themeRouteData } from '../src/site/theme'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const SITE = 'https://example.test'
/** The test theme plus a search page, which is `noindex, follow` on an indexable site. */
const theme = defineTheme({
  ...testTheme,
  routes: { ...testTheme.routes, search: { path: '/search', view: () => html`<p>results</p>` } },
})
const db = env.DB
const demo = definePlugin({
  name: 'demo',
  publicRoutes: [
    { path: '/demo.txt', handler: (c) => c.text('hello') },
    // `Response.redirect` has immutable headers.
    { path: '/moved', handler: () => Response.redirect(`${SITE}/projects/loft`, 302) },
  ],
})

/** The test config with the theme and a plugin public route; `indexable` as given. */
const inputWith = (indexable: boolean | undefined) =>
  defineConfig({
    ...testConfig,
    site: { ...testConfig.site, ...(indexable === undefined ? {} : { indexable }) },
    theme,
    plugins: [demo],
  })

const problemsFor = (site: object) => {
  try {
    resolveConfig({ ...testConfig, site: { ...testConfig.site, ...site } } as never)
  } catch (e) {
    if (e instanceof ConfigError) return e.problems
    throw e
  }
  return []
}

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

beforeEach(async () => {
  const config = resolveConfig(inputWith(undefined))
  await resetContent(db, config)
  const repo = new ContentRepo(db, config, { now })
  const doc = await repo.create(
    'projects',
    { locales: { en: { title: 'Loft', slug: 'loft' } } },
    null,
  )
  await repo.publish('projects', doc.id, ['en'], null)
  const table = buildRouteTable(config, themeRouteData(theme))
  await new PathIndex(db, config, table, now).sync('projects', doc.id)
  await new RedirectStore(db, now).put('/old', '/projects/loft', 301)
})

let cacheCount = 0

async function appFor(indexable: boolean | undefined) {
  cacheCount += 1
  const cache = await caches.open(`indexable-test-${cacheCount}`)
  return createApp(inputWith(indexable), { cache, now, resolvePrincipal: async () => ANONYMOUS })
}

async function get(app: Awaited<ReturnType<typeof appFor>>, url: string) {
  const ctx = createExecutionContext()
  const res = await app.request(
    url.startsWith('/') ? `${SITE}${url}` : url,
    { headers: { origin: SITE } },
    env,
    ctx,
  )
  const body = await res.text()
  await waitOnExecutionContext(ctx)
  return { res, body, robots: res.headers.get('x-robots-tag') }
}

/** Every kind of response the public site serves, by name. */
const PUBLIC = {
  page: '/projects/loft',
  home: '/',
  robots: '/robots.txt',
  sitemap: '/sitemap.xml',
  pagesSitemap: '/sitemap-pages.xml',
  collectionSitemap: '/sitemap-projects-en-1.xml',
  redirectRow: '/old',
  trailingSlash: '/projects/loft/',
  alternateHost: 'https://www.example.test/projects/loft',
  notFound: '/no-such-page',
  pluginRoute: '/demo.txt',
  immutablePluginResponse: '/moved',
  apiRead: '/api/v1/collections/projects',
  apiNotFound: '/api/v1/no-such-route',
}

describe('site.indexable', () => {
  it('defaults to true and accepts only a boolean', () => {
    expect(resolveConfig(testConfig).site.indexable).toBe(true)
    expect(resolveConfig(inputWith(false)).site.indexable).toBe(false)
    expect(problemsFor({ indexable: true })).toEqual([])
    expect(problemsFor({ indexable: false })).toEqual([])
    for (const value of ['false', 0, null]) {
      expect(problemsFor({ indexable: value })).toEqual(['site.indexable must be true or false'])
    }
  })

  it('false: robots.txt disallows everything and links no sitemap', async () => {
    const app = await appFor(false)
    const res = await get(app, '/robots.txt')
    expect(res.res.status).toBe(200)
    expect(res.body).toBe('User-agent: *\nDisallow: /')
    expect(res.res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.robots).toBe('noindex')
    // The same from the edge cache.
    const hit = await get(app, '/robots.txt')
    expect(hit.res.headers.get('x-nilpress-cache')).toBe('HIT')
    expect(hit.body).toBe('User-agent: *\nDisallow: /')
    expect(hit.robots).toBe('noindex')
  })

  it('false: every public response carries X-Robots-Tag: noindex, cached or not', async () => {
    const app = await appFor(false)
    for (const [name, url] of Object.entries(PUBLIC)) {
      const first = await get(app, url)
      expect({ name, status: first.res.status, robots: first.robots }).toEqual({
        name,
        status: first.res.status,
        robots: 'noindex',
      })
      const second = await get(app, url)
      expect({ name, robots: second.robots }).toEqual({ name, robots: 'noindex' })
    }
    // The statuses are the usual ones: only the header differs.
    expect((await get(app, PUBLIC.redirectRow)).res.status).toBe(301)
    expect((await get(app, PUBLIC.notFound)).res.status).toBe(404)
    expect((await get(app, PUBLIC.page)).res.headers.get('x-nilpress-cache')).toBe('HIT')
    // A search page is noindex too, not `noindex, follow`.
    const search = await get(app, '/search?q=loft')
    expect(search.res.status).toBe(200)
    expect(search.robots).toBe('noindex')
  })

  for (const indexable of [undefined, true]) {
    it(`${indexable ?? 'unset'}: robots.txt and the site's own pages are unchanged`, async () => {
      const app = await appFor(indexable)
      const robots = await get(app, '/robots.txt')
      expect(robots.body).toBe(
        `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${SITE}/sitemap.xml`,
      )
      expect(robots.robots).toBeNull()
      for (const name of [
        'page',
        'home',
        'sitemap',
        'pagesSitemap',
        'collectionSitemap',
        'redirectRow',
        'trailingSlash',
        'notFound',
        'pluginRoute',
        'immutablePluginResponse',
      ] as const) {
        const res = await get(app, PUBLIC[name])
        expect({ name, robots: res.robots }).toEqual({ name, robots: null })
      }
      // Hosts other than the site host and the API keep their noindex.
      expect((await get(app, PUBLIC.alternateHost)).robots).toBe('noindex')
      expect((await get(app, PUBLIC.apiRead)).robots).toBe('noindex')
      expect((await get(app, '/search?q=loft')).robots).toBe('noindex, follow')
    })
  }
})
