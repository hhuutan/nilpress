import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context } from 'hono'
import { html } from 'hono/html'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import type { EntryView } from '../src/content/types'
import type { RichTextDoc } from '../src/richtext/types'
import { PathIndex } from '../src/site/paths'
import type { PurgeClient, PurgeResult } from '../src/site/purge'
import { buildRouteTable } from '../src/site/router'
import { defineTheme, themeRouteData } from '../src/site/theme'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

type Result = EntryView & { url: string; collection: string }

/** The test theme plus a search page listing its results, and an Atom feed of projects. */
const theme = defineTheme({
  ...testTheme,
  routes: {
    ...testTheme.routes,
    search: {
      path: '/search',
      view: ({ data }) =>
        html`<p class="q">${String(data.q)}</p><ul class="results">${(data.results as Result[]).map(
          (r) =>
            html`<li data-collection="${r.collection}"><a href="${r.url}">${String(r.fields.title)}</a></li>`,
        )}</ul>`,
    },
  },
  feed: { collection: 'projects' },
})

const input = defineConfig({ ...testConfig, theme })
const config = resolveConfig(input)
const table = buildRouteTable(config, themeRouteData(theme))
const db = env.DB
const SITE = 'https://example.test'
const EDITOR = 'projects.*,categories.*,contact-info.*'

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}
const repo = new ContentRepo(db, config, { now })
const paths = new PathIndex(db, config, table, now)

class FakeClient implements PurgeClient {
  readonly calls: string[][] = []
  async purgeTags(tags: string[]): Promise<PurgeResult> {
    this.calls.push([...tags])
    return { ok: true }
  }
}

/** `x-test-perms: a,b` → a user holding those permissions; no header → anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  return { kind: 'user', id: 'user-1', permissions: new Set(header.split(',').filter(Boolean)) }
}

let cacheCount = 0

async function setup(purgeClient?: PurgeClient) {
  cacheCount += 1
  const cache = await caches.open(`crawl-test-${cacheCount}`)
  const app = createApp(input, {
    cache,
    now,
    resolvePrincipal: async (c) => principalFromHeader(c),
    ...(purgeClient === undefined ? {} : { purgeClient }),
  })
  return { app, cache }
}

type App = Awaited<ReturnType<typeof setup>>['app']

interface Req {
  method?: string
  perms?: string
  body?: unknown
}

/** A request through the app; background work (`waitUntil`) has finished when it returns. */
async function request(app: App, url: string, opts: Req = {}) {
  const headers: Record<string, string> = { origin: SITE }
  if (opts.perms !== undefined) headers['x-test-perms'] = opts.perms
  const body = opts.body === undefined ? null : JSON.stringify(opts.body)
  if (body !== null) headers['content-type'] = 'application/json'
  const ctx = createExecutionContext()
  const res = await app.request(
    url.startsWith('/') ? `${SITE}${url}` : url,
    { method: opts.method ?? 'GET', headers, body },
    env,
    ctx,
  )
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  return { res, body: text, cache: res.headers.get('x-nilpress-cache') }
}

const paragraphs = (...texts: string[]): RichTextDoc => ({
  type: 'doc',
  content: texts.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
})

/** Create a project, publish `publish` (all given locales by default) and sync its paths. */
async function project(
  locales: Record<string, Record<string, unknown>>,
  publish: string[] = Object.keys(locales),
): Promise<string> {
  const doc = await repo.create('projects', { locales }, null)
  if (publish.length > 0) await repo.publish('projects', doc.id, publish, null)
  await paths.sync('projects', doc.id)
  return doc.id
}

/** Code points XML 1.0 forbids: C0 controls but tab/LF/CR, U+FFFE/U+FFFF, lone surrogates. */
const XML_INVALID = new RegExp(
  '[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\uFFFE\\uFFFF]|' +
    '[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]',
)

/**
 * Whether `xml` is well-formed: one root, balanced tags, quoted attributes, and no `<` or bare
 * `&` in text or attribute values.
 */
function wellFormed(xml: string): boolean {
  if (XML_INVALID.test(xml)) return false
  const body = xml.replace(/^<\?xml [^?]*\?>\s*/, '')
  const bareAmp = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/i
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g
  const stack: string[] = []
  let roots = 0
  let last = 0
  for (const m of body.matchAll(tag)) {
    const text = body.slice(last, m.index)
    if (text.includes('<') || text.includes('>') || bareAmp.test(text)) return false
    if (stack.length === 0 && text.trim() !== '') return false
    if (bareAmp.test(m[3] ?? '')) return false
    last = m.index + m[0].length
    const [, close, name, , selfClose] = m
    if (close === '/') {
      if (stack.pop() !== name) return false
    } else {
      if (stack.length === 0) roots += 1
      if (selfClose !== '/') stack.push(name as string)
    }
  }
  return stack.length === 0 && roots === 1 && body.slice(last).trim() === ''
}

/** The text of every `<name>` element in document order. */
const all = (xml: string, name: string) =>
  [...xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))].map((m) => m[1])

/** The `<url>` elements of a urlset, by `<loc>`. */
function urls(xml: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const m of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const block = m[1] as string
    out.set(all(block, 'loc')[0] as string, block)
  }
  return out
}

/** The `hreflang → href` alternates of a `<url>` block. */
const alternates = (block: string) =>
  Object.fromEntries(
    [...block.matchAll(/<xhtml:link rel="alternate" hreflang="([^"]+)" href="([^"]+)"\/>/g)].map(
      (m) => [m[1], m[2]],
    ),
  )

beforeEach(async () => {
  await resetContent(db, config)
  // Published in both locales.
  await project({
    en: {
      title: 'Đảo bếp gỗ sồi',
      slug: 'dao-bep-go-soi',
      body: { doc: paragraphs('An oak island.') },
    },
    vi: { title: 'Đảo bếp gỗ sồi', slug: 'dao-bep-go-soi-vi' },
  })
  // Published in English only, with an `&` in the title.
  await project({ en: { title: 'Tiles & Taps', slug: 'tiles-taps' } })
  // Never published.
  await project({ en: { title: 'Đảo bếp nháp', slug: 'dao-bep-nhap' } }, [])
  // Published, but kept out of search engines.
  await project({ en: { title: 'Hidden', slug: 'hidden', seo: { noindex: true } } })
})

describe('sitemaps', () => {
  it('lists the pages sitemap and a sitemap per collection and locale in the index', async () => {
    const { app, cache } = await setup()
    const res = await request(app, '/sitemap.xml')
    expect(res.res.status).toBe(200)
    expect(res.res.headers.get('content-type')).toBe('application/xml; charset=utf-8')
    expect(wellFormed(res.body)).toBe(true)
    expect(res.body).toContain('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')
    expect(all(res.body, 'loc')).toEqual([
      `${SITE}/sitemap-pages.xml`,
      `${SITE}/sitemap-projects-en-1.xml`,
      `${SITE}/sitemap-projects-vi-1.xml`,
    ])
    const tags = (res.res.headers.get('cache-tag') ?? '').split(',')
    expect(tags).toEqual(
      expect.arrayContaining(['example.test:c:projects', 'example.test:p:/sitemap.xml']),
    )
    expect(tags).not.toContain('example.test:c:categories')
    expect(res.cache).toBe('MISS')
    expect(await cache.match(`${SITE}/sitemap.xml`)).toBeDefined()
    const again = await request(app, '/sitemap.xml?utm_source=x')
    expect(again.cache).toBe('HIT')
    expect(again.body).toBe(res.body)
    expect(again.res.headers.get('content-type')).toBe('application/xml; charset=utf-8')
  })

  it('lists only published, indexable entries with lastmod and hreflang alternates', async () => {
    const { app } = await setup()
    const res = await request(app, '/sitemap-projects-en-1.xml')
    expect(res.res.status).toBe(200)
    expect(res.res.headers.get('content-type')).toBe('application/xml; charset=utf-8')
    expect(res.res.headers.get('cache-tag')?.split(',')).toContain('example.test:c:projects')
    expect(wellFormed(res.body)).toBe(true)
    expect(res.body).toContain(
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" ' +
        'xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    )
    const entries = urls(res.body)
    expect([...entries.keys()]).toEqual([
      `${SITE}/projects/dao-bep-go-soi`,
      `${SITE}/projects/tiles-taps`,
    ])
    const island = entries.get(`${SITE}/projects/dao-bep-go-soi`) as string
    expect(all(island, 'lastmod')).toEqual(['2026-11-28'])
    expect(alternates(island)).toEqual({
      en: `${SITE}/projects/dao-bep-go-soi`,
      vi: `${SITE}/vi/du-an/dao-bep-go-soi-vi`,
      'x-default': `${SITE}/projects/dao-bep-go-soi`,
    })
    // A single indexed locale gets no alternates.
    expect(alternates(entries.get(`${SITE}/projects/tiles-taps`) as string)).toEqual({})

    const vi = await request(app, '/sitemap-projects-vi-1.xml')
    expect([...urls(vi.body).keys()]).toEqual([`${SITE}/vi/du-an/dao-bep-go-soi-vi`])
  })

  it('pages sitemap lists list routes', async () => {
    const listInput = defineConfig({
      ...testConfig,
      theme,
      collections: (testConfig.collections ?? []).map((c) =>
        c.name === 'projects'
          ? {
              ...c,
              routes: { ...c.routes, list: { en: '/projects', vi: '/du-an' } },
            }
          : c,
      ),
    })
    cacheCount += 1
    const app = createApp(listInput, {
      cache: await caches.open(`crawl-test-${cacheCount}`),
      now,
    })
    const res = await request(app, '/sitemap-pages.xml')
    const entries = urls(res.body)
    expect([...entries.keys()]).toEqual(
      expect.arrayContaining([`${SITE}/projects`, `${SITE}/vi/du-an`]),
    )
    const list = { en: `${SITE}/projects`, vi: `${SITE}/vi/du-an`, 'x-default': `${SITE}/projects` }
    expect(alternates(entries.get(`${SITE}/projects`) as string)).toEqual(list)
    expect(alternates(entries.get(`${SITE}/vi/du-an`) as string)).toEqual(list)
  })

  it('leaves a static route with sitemap: false out of the pages sitemap', async () => {
    const hidden = defineTheme({
      ...testTheme,
      routes: {
        ...testTheme.routes,
        thanks: {
          path: { en: '/thanks', vi: '/cam-on' },
          sitemap: false,
          view: () => html`<p>ok</p>`,
        },
      },
    })
    cacheCount += 1
    const app = createApp(defineConfig({ ...testConfig, theme: hidden }), {
      cache: await caches.open(`crawl-test-${cacheCount}`),
      now,
    })
    expect((await request(app, '/thanks')).res.status).toBe(200)
    const res = await request(app, '/sitemap-pages.xml')
    expect(res.body).toContain(`${SITE}/services`)
    expect(res.body).not.toContain('thanks')
    expect(res.body).not.toContain('cam-on')
    expect(() =>
      defineTheme({
        ...testTheme,
        // @ts-expect-error sitemap is a boolean
        routes: { x: { path: '/x', sitemap: 'no', view: () => '' } },
      }),
    ).toThrow()
  })

  it('lists static theme and list routes in every locale, without search', async () => {
    const { app } = await setup()
    const res = await request(app, '/sitemap-pages.xml')
    expect(res.res.status).toBe(200)
    expect(res.res.headers.get('cache-tag')?.split(',')).toContain(
      'example.test:p:/sitemap-pages.xml',
    )
    expect(wellFormed(res.body)).toBe(true)
    const entries = urls(res.body)
    expect([...entries.keys()].sort()).toEqual([
      `${SITE}/`,
      `${SITE}/projects`,
      `${SITE}/services`,
      `${SITE}/vi`,
      `${SITE}/vi/dich-vu`,
      `${SITE}/vi/projects`,
    ])
    expect(res.body).not.toContain('<lastmod>')
    const services = {
      en: `${SITE}/services`,
      vi: `${SITE}/vi/dich-vu`,
      'x-default': `${SITE}/services`,
    }
    expect(alternates(entries.get(`${SITE}/services`) as string)).toEqual(services)
    expect(alternates(entries.get(`${SITE}/vi/dich-vu`) as string)).toEqual(services)
    expect(alternates(entries.get(`${SITE}/vi`) as string)).toEqual({
      en: `${SITE}/`,
      vi: `${SITE}/vi`,
      'x-default': `${SITE}/`,
    })
  })

  it('splits a collection sitemap into chunks of config.limits.sitemapChunk', async () => {
    await resetContent(db, config)
    for (let i = 0; i < 5; i++) await project({ en: { title: `Chunk ${i}` } })
    cacheCount += 1
    const small = createApp(defineConfig({ ...input, limits: { sitemapChunk: 2 } }), {
      cache: await caches.open(`crawl-test-${cacheCount}`),
      now,
      resolvePrincipal: async (c) => principalFromHeader(c),
    })
    const res = await request(small, '/sitemap.xml')
    expect(all(res.body, 'loc').filter((l) => l?.includes('sitemap-projects-en-'))).toEqual([
      `${SITE}/sitemap-projects-en-1.xml`,
      `${SITE}/sitemap-projects-en-2.xml`,
      `${SITE}/sitemap-projects-en-3.xml`,
    ])
    const third = await request(small, '/sitemap-projects-en-3.xml')
    expect(urls(third.body).size).toBe(1)
    expect((await request(small, '/sitemap-projects-en-4.xml')).res.status).toBe(404)
  })

  it('answers 404 for a chunk past the last, or an unknown or malformed sitemap', async () => {
    const { app } = await setup()
    for (const path of [
      '/sitemap-projects-en-2.xml',
      '/sitemap-categories-en-1.xml',
      '/sitemap-projects-fr-1.xml',
      '/sitemap-projects-en-0.xml',
      '/sitemap-projects-en-01.xml',
      '/sitemap-projects.xml',
    ]) {
      const res = await request(app, path)
      expect(res.res.status, path).toBe(404)
      expect(res.body, path).toContain('class="not-found"')
    }
  })

  it('serves an empty urlset for the first chunk of a locale without entries', async () => {
    await resetContent(db, config)
    const { app } = await setup()
    const res = await request(app, '/sitemap-projects-vi-1.xml')
    expect(res.res.status).toBe(200)
    expect(wellFormed(res.body)).toBe(true)
    expect(urls(res.body).size).toBe(0)
  })

  it('purges the sitemap tags when a new entry is published', async () => {
    const fake = new FakeClient()
    const { app } = await setup(fake)
    const first = await request(app, '/sitemap-projects-en-1.xml')
    expect(first.res.headers.get('cache-tag')?.split(',')).toContain('example.test:c:projects')
    const created = await request(app, '/api/v1/collections/projects', {
      method: 'POST',
      perms: EDITOR,
      body: { locales: { en: { title: 'New', slug: 'new' } } },
    })
    const id = JSON.parse(created.body).id as string
    await request(app, `/api/v1/collections/projects/${id}/publish`, {
      method: 'POST',
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(fake.calls.flat()).toContain('example.test:c:projects')
    // The sitemap read after the publish has the new entry.
    const { app: fresh } = await setup()
    const after = await request(fresh, '/sitemap-projects-en-1.xml')
    expect([...urls(after.body).keys()]).toContain(`${SITE}/projects/new`)
  })
})

describe('robots.txt', () => {
  const ON_SITE = `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${SITE}/sitemap.xml`
  const OFF_SITE = 'User-agent: *\nDisallow: /'

  it('allows the site host and points to the sitemap', async () => {
    const { app, cache } = await setup()
    const res = await request(app, '/robots.txt')
    expect(res.res.status).toBe(200)
    expect(res.body).toBe(ON_SITE)
    expect(res.res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.res.headers.get('cache-tag')?.split(',')).toContain('example.test:p:/robots.txt')
    expect(res.res.headers.get('x-robots-tag')).toBeNull()
    expect(await cache.match(`${SITE}/robots.txt`)).toBeDefined()
    expect((await request(app, '/robots.txt')).cache).toBe('HIT')
  })

  it('disallows everything on other hosts, never through the site cache entry', async () => {
    const { app, cache } = await setup()
    const off = await request(app, 'https://nilpress-test.workers.dev/robots.txt')
    expect(off.res.status).toBe(200)
    expect(off.body).toBe(OFF_SITE)
    expect(off.res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(off.res.headers.get('x-robots-tag')).toBe('noindex')
    expect(off.res.headers.get('cache-control')).toBe('no-store')
    expect(await cache.match(`${SITE}/robots.txt`)).toBeUndefined()

    // An on-site robots.txt in the cache is not served to other hosts, and is not replaced.
    expect((await request(app, '/robots.txt')).body).toBe(ON_SITE)
    const offAgain = await request(app, 'https://nilpress-test.workers.dev/robots.txt')
    expect(offAgain.body).toBe(OFF_SITE)
    const onAgain = await request(app, '/robots.txt')
    expect(onAgain.cache).toBe('HIT')
    expect(onAgain.body).toBe(ON_SITE)
  })

  it('keeps noindex on a page cached on the site host and served to another host', async () => {
    const { app } = await setup()
    const site = await request(app, '/projects/dao-bep-go-soi')
    expect(site.cache).toBe('MISS')
    expect(site.res.headers.get('x-robots-tag')).toBeNull()
    const off = await request(app, 'https://nilpress-test.workers.dev/projects/dao-bep-go-soi')
    expect(off.cache).toBe('HIT')
    expect(off.res.headers.get('x-robots-tag')).toBe('noindex')
    // So does a sitemap.
    await request(app, '/sitemap.xml')
    const offMap = await request(app, 'https://nilpress-test.workers.dev/sitemap.xml')
    expect(offMap.cache).toBe('HIT')
    expect(offMap.res.headers.get('x-robots-tag')).toBe('noindex')
  })
})

describe('Atom feed', () => {
  it('lists the newest published entries of the feed collection', async () => {
    const { app } = await setup()
    const res = await request(app, '/feed.xml')
    expect(res.res.status).toBe(200)
    expect(res.res.headers.get('content-type')).toBe('application/atom+xml; charset=utf-8')
    expect(res.res.headers.get('cache-tag')?.split(',')).toContain('example.test:c:projects')
    expect(wellFormed(res.body)).toBe(true)
    expect(res.body).toContain('<feed xmlns="http://www.w3.org/2005/Atom">')
    expect(res.body).toContain(`<link rel="self" href="${SITE}/feed.xml"/>`)
    expect(res.body).toContain(`<link href="${SITE}/"/>`)
    expect(all(res.body, 'id')).toEqual([
      `${SITE}/feed.xml`,
      `${SITE}/projects/tiles-taps`,
      `${SITE}/projects/dao-bep-go-soi`,
    ])
    expect(all(res.body, 'title')).toEqual(['Test Site', 'Tiles &amp; Taps', 'Đảo bếp gỗ sồi'])
    expect(res.body).toContain(`<link href="${SITE}/projects/tiles-taps"/>`)
    expect(all(res.body, 'summary')).toEqual(['An oak island.'])
    const updated = all(res.body, 'updated')
    expect(updated).toHaveLength(3)
    for (const u of updated) expect(u).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    expect(updated[0]).toBe(updated.slice(1).sort().at(-1))
  })

  it('escapes the site name in the feed title', async () => {
    const quoted = defineConfig({
      ...input,
      site: { url: 'https://example.test', name: 'A & "B" <C>' },
    })
    const app = createApp(quoted, {
      cache: await caches.open(`crawl-test-escape-${++cacheCount}`),
      now,
    })
    const res = await request(app, '/feed.xml')
    expect(wellFormed(res.body)).toBe(true)
    expect(res.body).toContain('<title>A &amp; &quot;B&quot; &lt;C&gt;</title>')
  })

  it('strips characters XML cannot carry from titles', async () => {
    await project({ en: { title: 'Line\u000Bbreak \uFFFF sign', slug: 'line-break' } })
    const broken = defineConfig({
      ...input,
      site: { url: 'https://example.test', name: 'Site\u000B\uD800 name \uDC00😀' },
    })
    const app = createApp(broken, {
      cache: await caches.open(`crawl-test-invalid-${++cacheCount}`),
      now,
    })
    const res = await request(app, '/feed.xml')
    expect(res.res.status).toBe(200)
    expect(wellFormed(res.body)).toBe(true)
    expect(res.body).toContain('<title>Site name 😀</title>')
    expect(res.body).toContain('<title>Linebreak  sign</title>')
  })

  it('rejects a feed of a collection without an item route', () => {
    const bad = defineTheme({ ...testTheme, feed: { collection: 'categories' } })
    expect(() => createApp(defineConfig({ ...testConfig, theme: bad }))).toThrow(ConfigError)
  })

  it('falls through to normal handling without a feed in the theme', async () => {
    const app = createApp(defineConfig({ ...testConfig, theme: testTheme }), {
      cache: await caches.open(`crawl-test-nofeed-${++cacheCount}`),
      now,
    })
    const res = await request(app, '/feed.xml')
    expect(res.res.status).toBe(404)
    expect(res.body).toContain('class="not-found"')
  })
})

describe('search page', () => {
  it('finds published entries across searchable collections, never drafts', async () => {
    const { app } = await setup()
    const res = await request(app, '/search?q=dao bep')
    expect(res.res.status).toBe(200)
    expect(res.res.headers.get('x-robots-tag')).toBe('noindex, follow')
    expect(res.body).toContain('<p class="q">dao bep</p>')
    expect(res.body).toContain(
      `<li data-collection="projects"><a href="/projects/dao-bep-go-soi">Đảo bếp gỗ sồi</a></li>`,
    )
    expect(res.body).not.toContain('nháp')
    expect(res.res.headers.get('cache-tag')?.split(',')).toContain('example.test:c:projects')

    const vi = await request(app, '/vi/search?q=soi')
    expect(vi.body).toContain('<a href="/vi/du-an/dao-bep-go-soi-vi">')

    const hit = await request(app, '/search?q=dao bep')
    expect(hit.cache).toBe('HIT')
    expect(hit.res.headers.get('x-robots-tag')).toBe('noindex, follow')

    const off = await request(app, 'https://nilpress-test.workers.dev/search?q=dao bep')
    expect(off.res.headers.get('x-robots-tag')).toBe('noindex')
  })

  it('renders no results for an empty query', async () => {
    const { app } = await setup()
    const res = await request(app, '/search?q=%20%20')
    expect(res.res.status).toBe(200)
    expect(res.body).toContain('<p class="q"></p><ul class="results"></ul>')
  })

  it('caps the query at 100 characters', async () => {
    const { app, cache } = await setup()
    const res = await request(app, `/search?q=${'a'.repeat(150)}`)
    expect(res.res.status).toBe(200)
    expect(res.body).toContain(`<p class="q">${'a'.repeat(100)}</p>`)
    expect(await cache.match(`${SITE}/search?q=${'a'.repeat(100)}`)).toBeDefined()
  })

  it('shares one cache entry between queries that fold to the same text', async () => {
    const { app } = await setup()
    const first = await request(app, '/search?q=den%20hop')
    expect(first.cache).toBe('MISS')
    const second = await request(app, `/search?q=${encodeURIComponent('ĐEN  HỘP')}`)
    expect(second.cache).toBe('HIT')
    expect(second.body).toBe(first.body)
  })
})
