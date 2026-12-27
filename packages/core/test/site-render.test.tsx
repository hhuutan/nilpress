import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS } from '../src/auth/principal'
import { defineCollection, defineConfig, type NilpressConfigInput } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import type { EntryView } from '../src/content/types'
import {
  boolean,
  color,
  image,
  relation,
  richText,
  slug,
  text,
  textarea,
} from '../src/fields/builders'
import type { RichTextDoc } from '../src/richtext/types'
import { extendTheme } from '../src/site/extend-theme'
import { DataLoader } from '../src/site/loader'
import { renderRoute } from '../src/site/render'
import { buildRouteTable, matchRoute } from '../src/site/router'
import {
  createRenderContext,
  defineTheme,
  FREE_FALLBACK_LIST_MAX_PAGE,
  FREE_LIST_MAX_PAGE,
  type RenderContext,
  type Theme,
  type ThemeRoute,
  themeRouteData,
} from '../src/site/theme'
import { createWorker, warmUpOf } from '../src/system/worker'
import { newId } from '../src/util/id'
import { countDb } from './helpers/count-db'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const config = resolveConfig({ ...testConfig, theme: testTheme })
const table = buildRouteTable(config, themeRouteData(testTheme))
const db = env.DB
const HOST = 'example.test'

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}
const repo = new ContentRepo(db, config, { now })

const tag = (s: string) => `${HOST}:${s}`

async function render(
  path: string,
  opts: { version?: 'live' | 'draft'; page?: number; theme?: Theme } = {},
): Promise<{ status: number; html: string; tags: string[] }> {
  const theme = opts.theme ?? testTheme
  const match = matchRoute(table, config, path)
  if (match === null) throw new Error(`No route matches ${path}`)
  const loader = new DataLoader(repo, config, () => opts.version === 'draft', HOST, match.locale)
  const ctx = createRenderContext({
    config,
    table,
    theme,
    match,
    page: opts.page ?? 1,
    query: {},
    preview: opts.version === 'draft',
    media: loader.media,
  })
  return renderRoute({ theme, match, loader, ctx })
}

/**
 * The test theme with its list route showing `perPage` entries (and counting them with
 * `count`), and a view that records the data it gets.
 */
function listTheme(route: { perPage?: number; count?: boolean }) {
  const seen: { data: Record<string, unknown> | null } = { data: null }
  const theme = extendTheme(testTheme, {
    routes: {
      'projects:list': {
        ...route,
        view: ({ data }) => {
          const { items, ...rest } = data
          seen.data = { ...rest, items: (items as EntryView[]).length }
          return 'list'
        },
      },
    },
  })
  return { theme, seen }
}

/** Create a project and publish the given locales (all of them by default). */
async function project(
  locales: Record<string, Record<string, unknown>>,
  data: Record<string, unknown> = {},
  publish: string[] = Object.keys(locales),
): Promise<string> {
  const doc = await repo.create('projects', { data, locales }, null)
  if (publish.length > 0) await repo.publish('projects', doc.id, publish, null)
  return doc.id
}

/** The first tag named `name` in `html`. */
function tagOf(html: string, name: string): string {
  const m = html.match(new RegExp(`<${name}\\b[^>]*>`))
  if (m === null) throw new Error(`No <${name}> in ${html}`)
  return m[0]
}

const headOf = (html: string) => html.slice(html.indexOf('<head>'), html.indexOf('</head>'))

/** `inner` with the results of each of its batches kept, in order. */
function keptBatches(inner: D1Database) {
  const batches: D1Result<Record<string, unknown>>[][] = []
  const wrapped = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          const results = await target.batch<Record<string, unknown>>(stmts)
          batches.push(results)
          return results
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { db: wrapped, batches }
}

/** A page of an app on `input`, without an edge cache, with the SQL of every D1 call it made. */
async function getPage(
  input: NilpressConfigInput,
  path: string,
): Promise<{ status: number; html: string; sql: string[] }> {
  const noCache = {
    match: async () => undefined,
    put: async () => {},
    delete: async () => false,
  } as unknown as Cache
  const app = createApp(input, { now, cache: noCache })
  const counted = countDb(env.DB)
  const ctx = createExecutionContext()
  const res = await app.request(`https://${HOST}${path}`, {}, { ...env, DB: counted.db }, ctx)
  const html = await res.text()
  await waitOnExecutionContext(ctx)
  return { status: res.status, html, sql: counted.log().flatMap((call) => call.sql) }
}

beforeEach(async () => {
  await resetContent(db, config)
})

describe('ctx.t', () => {
  it("t falls back to the theme's first language", () => {
    const cfg = resolveConfig({
      ...testConfig,
      locales: { default: 'fr', available: ['fr'] },
      theme: testTheme,
    })
    const theme = defineTheme({ ...testTheme, strings: { en: { hi: 'Hello' } } })
    const tbl = buildRouteTable(cfg, themeRouteData(theme))
    const match = matchRoute(tbl, cfg, '/')
    if (match === null) throw new Error('no match')
    const loader = new DataLoader(repo, cfg, () => false, HOST, match.locale)
    const ctx = createRenderContext({
      config: cfg,
      table: tbl,
      theme,
      match,
      page: 1,
      query: {},
      preview: false,
      media: loader.media,
    })
    expect(ctx.t('hi')).toBe('Hello')
    expect(ctx.t('missing')).toBe('missing')
  })
})

describe('renderRoute', () => {
  it('renders the home page with its featured projects and records its tags', async () => {
    await project({ en: { title: 'Featured one' } }, { featured: true })
    await project({ en: { title: 'Plain one' } }, { featured: false })

    const res = await render('/')
    expect(res.status).toBe(200)
    expect(res.html.startsWith('<!doctype html><html lang="en">')).toBe(true)
    expect(res.html).toContain('<a href="/projects/featured-one">Featured one</a>')
    expect(res.html).not.toContain('Plain one')
    expect(res.tags).toEqual([tag('s:site'), tag('c:projects')])
  })

  it('exposes the site settings of the render locale as ctx.site', async () => {
    await repo.update(
      'site',
      '_',
      { locales: { en: { name: 'Example Co.' }, vi: { name: 'Công ty Ví dụ' } } },
      null,
    )
    await repo.publish('site', '_', ['en', 'vi'], null)
    await repo.update('site', '_', { locales: { vi: { name: 'Bản nháp' } } }, null)

    const vi = await render('/vi/dich-vu')
    expect(vi.html.startsWith('<!doctype html><html lang="vi">')).toBe(true)
    expect(vi.html).toContain('<title>Công ty Ví dụ</title>')
    expect(vi.tags).toEqual([tag('s:site')])
    expect((await render('/services')).html).toContain('<title>Example Co.</title>')
    expect((await render('/vi/dich-vu', { version: 'draft' })).html).toContain(
      '<title>Bản nháp</title>',
    )
  })

  it('renders an item page with the entry and a related category', async () => {
    const cat = await repo.create('categories', { locales: { en: { name: 'Kitchens' } } }, null)
    const id = await project({ en: { title: 'Hello' } }, { category: cat.id })

    const res = await render('/projects/hello')
    expect(res.status).toBe(200)
    expect(res.html).toContain('<h1>Hello</h1>')
    expect(res.html).toContain('<p class="category">Kitchens</p>')
    expect(res.tags).toEqual([
      tag('s:site'),
      tag(`e:projects:${id}`),
      tag(`e:categories:${cat.id}`),
    ])
  })

  it('records the collection tag when a related entry is missing', async () => {
    const id = await project({ en: { title: 'Hello' } }, { category: 'catgone00001' })
    const res = await render('/projects/hello')
    expect(res.status).toBe(200)
    expect(res.html).not.toContain('class="category"')
    expect(res.tags).toEqual([tag('s:site'), tag(`e:projects:${id}`), tag('c:categories')])
  })

  it('renders the not-found page for an unknown slug, tagged with the collection', async () => {
    await project({ en: { title: 'Hello' } })
    const res = await render('/projects/nope')
    expect(res.status).toBe(404)
    expect(res.html.startsWith('<!doctype html><html lang="en">')).toBe(true)
    expect(res.html).toContain('<h1 class="not-found">Page not found</h1>')
    expect(res.tags).toEqual([tag('s:site'), tag('c:projects')])

    const vi = await render('/vi/du-an/hello')
    expect(vi.status).toBe(404)
    expect(vi.html).toContain('<h1 class="not-found">Không tìm thấy trang</h1>')
  })

  it('pages a list route and gives 404 past the last page', async () => {
    for (const title of ['One', 'Two', 'Three']) await project({ en: { title } })

    const first = await render('/projects')
    expect(first.status).toBe(200)
    expect(first.html).toContain('<p class="page">Page 1, more</p>')
    expect(first.html).toContain('<li>Three</li><li>Two</li>')
    expect(first.html).not.toContain('<li>One</li>')
    expect(first.tags).toEqual([tag('s:site'), tag('c:projects')])

    const second = await render('/projects', { page: 2 })
    expect(second.status).toBe(200)
    expect(second.html).toContain('<p class="page">Page 2</p>')
    expect(second.html).toContain('<li>One</li>')

    const third = await render('/projects', { page: 3 })
    expect(third.status).toBe(404)
    expect(third.html).toContain('class="not-found"')
    expect(third.tags).toEqual([tag('s:site'), tag('c:projects')])
  })

  it('renders page 1 of an empty list', async () => {
    const res = await render('/projects')
    expect(res.status).toBe(200)
    expect(res.html).toContain('<p class="page">Page 1</p>')
  })

  it('a list route without count gets hasNext and no total', async () => {
    for (const title of ['One', 'Two', 'Three']) await project({ en: { title } })
    const { theme, seen } = listTheme({ perPage: 2 })

    expect((await render('/projects', { theme })).status).toBe(200)
    expect(seen.data).toEqual({ items: 2, page: 1, hasNext: true, total: null, pageCount: null })
    expect((await render('/projects', { theme, page: 2 })).status).toBe(200)
    expect(seen.data).toEqual({ items: 1, page: 2, hasNext: false, total: null, pageCount: null })
  })

  it('a list route with count: true gets total and pageCount as before', async () => {
    for (const title of ['One', 'Two', 'Three']) await project({ en: { title } })
    const { theme, seen } = listTheme({ perPage: 2, count: true })

    expect((await render('/projects', { theme })).status).toBe(200)
    expect(seen.data).toEqual({ items: 2, page: 1, hasNext: true, total: 3, pageCount: 2 })
    expect((await render('/projects', { theme, page: 2 })).status).toBe(200)
    expect(seen.data).toEqual({ items: 1, page: 2, hasNext: false, total: 3, pageCount: 2 })
    expect((await render('/projects', { theme, page: 3 })).status).toBe(404)

    await resetContent(db, config)
    expect((await render('/projects', { theme })).status).toBe(200)
    expect(seen.data).toEqual({ items: 0, page: 1, hasNext: false, total: 0, pageCount: 1 })
  })

  it('page past the end is a 404, the last page is not', async () => {
    const perPage = 36
    expect(perPage).toBeLessThanOrEqual(config.limits.listPageSize)
    for (let i = 0; i < perPage + 1; i++) await project({ en: { title: `Project ${i}` } })
    const { theme, seen } = listTheme({ perPage })

    expect((await render('/projects', { theme })).status).toBe(200)
    expect(seen.data).toMatchObject({ items: perPage, page: 1, hasNext: true })
    const last = await render('/projects', { theme, page: 2 })
    expect(last.status).toBe(200)
    expect(seen.data).toMatchObject({ items: 1, page: 2, hasNext: false })
    seen.data = null
    const past = await render('/projects', { theme, page: 3 })
    expect(past.status).toBe(404)
    expect(past.html).toContain('class="not-found"')
    expect(seen.data).toBeNull()
  })

  it('on Free, a list page past the cap answers 404 without reading the list, and the last page has no next', async () => {
    for (let i = 0; i <= FREE_LIST_MAX_PAGE; i++) await project({ en: { title: `Project ${i}` } })
    const { theme, seen } = listTheme({ perPage: 1 })
    const get = (platform: 'free' | 'paid', page: number) =>
      getPage(defineConfig({ ...testConfig, platform, theme }), `/projects?page=${page}`)

    seen.data = null
    const past = await get('free', FREE_LIST_MAX_PAGE + 1)
    expect(past.status).toBe(404)
    expect(past.html).toContain('class="not-found"')
    expect(seen.data).toBeNull()
    expect(past.sql.length).toBeGreaterThan(0)
    expect(past.sql.filter((sql) => sql.includes('FROM c_projects'))).toEqual([])

    const last = await get('free', FREE_LIST_MAX_PAGE)
    expect(last.status).toBe(200)
    expect(seen.data).toMatchObject({ items: 1, page: FREE_LIST_MAX_PAGE, hasNext: false })

    const paid = await get('paid', FREE_LIST_MAX_PAGE + 1)
    expect(paid.status).toBe(200)
    expect(seen.data).toMatchObject({ items: 1, page: FREE_LIST_MAX_PAGE + 1, hasNext: false })
    expect((await get('paid', FREE_LIST_MAX_PAGE)).status).toBe(200)
    expect(seen.data).toMatchObject({ items: 1, page: FREE_LIST_MAX_PAGE, hasNext: true })
  })

  it('on Free, a counted list gives the true total and a page count no higher than the cap', async () => {
    const entries = FREE_LIST_MAX_PAGE + 2
    for (let i = 0; i < entries; i++) await project({ en: { title: `Project ${i}` } })
    const { theme, seen } = listTheme({ perPage: 1, count: true })
    const get = (platform: 'free' | 'paid', page: number) =>
      getPage(defineConfig({ ...testConfig, platform, theme }), `/projects?page=${page}`)

    expect((await get('free', FREE_LIST_MAX_PAGE)).status).toBe(200)
    expect(seen.data).toEqual({
      items: 1,
      page: FREE_LIST_MAX_PAGE,
      hasNext: false,
      total: entries,
      pageCount: FREE_LIST_MAX_PAGE,
    })
    expect((await get('paid', FREE_LIST_MAX_PAGE)).status).toBe(200)
    expect(seen.data).toEqual({
      items: 1,
      page: FREE_LIST_MAX_PAGE,
      hasNext: true,
      total: entries,
      pageCount: entries,
    })
  })

  it('on Free, a list in a locale that falls back to the default one stops at its own cap', async () => {
    // Every entry shows in vi through its en row.
    for (let i = 0; i <= FREE_FALLBACK_LIST_MAX_PAGE; i++) {
      await project({ en: { title: `Project ${i}` } })
    }
    const { theme, seen } = listTheme({ perPage: 1, count: true })
    const input = defineConfig({
      ...testConfig,
      collections: (testConfig.collections ?? []).map((c) =>
        c.name === 'projects' ? { ...c, fallback: 'default' as const } : c,
      ),
      theme,
    })

    seen.data = null
    const past = await getPage(input, `/vi/projects?page=${FREE_FALLBACK_LIST_MAX_PAGE + 1}`)
    expect(past.status).toBe(404)
    expect(seen.data).toBeNull()
    expect(past.sql.filter((sql) => sql.includes('FROM c_projects'))).toEqual([])

    const last = await getPage(input, `/vi/projects?page=${FREE_FALLBACK_LIST_MAX_PAGE}`)
    expect(last.status).toBe(200)
    expect(seen.data).toEqual({
      items: 1,
      page: FREE_FALLBACK_LIST_MAX_PAGE,
      hasNext: false,
      total: FREE_FALLBACK_LIST_MAX_PAGE + 1,
      pageCount: FREE_FALLBACK_LIST_MAX_PAGE,
    })
    // The default locale's list keeps the cap of a list in one locale.
    expect((await getPage(input, `/projects?page=${FREE_FALLBACK_LIST_MAX_PAGE + 1}`)).status).toBe(
      200,
    )
    expect(seen.data).toMatchObject({ page: FREE_FALLBACK_LIST_MAX_PAGE + 1, hasNext: false })
  })

  it('translates strings with a fallback to the default locale, then to the key', async () => {
    expect((await render('/services')).html).toContain(
      '<p class="strings">Read more|Contact us|no_such_key</p>',
    )
    expect((await render('/vi/dich-vu')).html).toContain(
      '<p class="strings">Read more|Liên hệ|no_such_key</p>',
    )
  })

  it('renders a lazy responsive image with escaped attributes', async () => {
    const res = await render('/services')
    const img = tagOf(res.html, 'img')
    expect(img).toContain('src="/m/a.webp"')
    expect(img).toContain('width="800" height="600"')
    expect(img).toContain('srcset="/m/a-400.webp 400w, /m/a.webp 800w"')
    expect(img).toContain('sizes="100vw"')
    expect(img).toContain('loading="lazy"')
    expect(img).toContain('alt="A &quot;quoted&quot; &lt;photo&gt;"')
    expect(img).not.toContain('fetchpriority')
    expect(headOf(res.html)).not.toContain('preload')
  })

  it('renders a priority image with a preload link in the head', async () => {
    const res = await render('/')
    const img = tagOf(res.html, 'img')
    expect(img).toContain('fetchpriority="high"')
    expect(img).not.toContain('loading=')
    expect(img).toContain(
      'srcset="/m/hero-400.webp 400w, /m/hero-800.webp 800w, /m/hero.webp 1600w"',
    )
    const link = tagOf(headOf(res.html), 'link')
    expect(link).toContain('rel="preload"')
    expect(link).toContain('as="image"')
    expect(link).toContain('href="/m/hero.webp"')
    expect(link).toContain(
      'imagesrcset="/m/hero-400.webp 400w, /m/hero-800.webp 800w, /m/hero.webp 1600w"',
    )
    expect(link).toContain('imagesizes="100vw"')
  })

  it('inserts stored rich-text HTML as is and escapes plain text', async () => {
    const body: RichTextDoc = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Bold <b>', marks: ['bold'] }] },
      ],
    }
    await project({
      en: { title: 'Hi <script>alert(1)</script>', slug: 'hi', body: { doc: body } },
    })

    const res = await render('/projects/hi')
    expect(res.html).toContain('<div class="body"><p><strong>Bold &lt;b&gt;</strong></p></div>')
    expect(res.html).toContain('<h1>Hi &lt;script&gt;alert(1)&lt;/script&gt;</h1>')
    expect(res.html).not.toContain('<script>')
  })

  it('outputs rich-text HTML only for values the repo decoded from a richText field', async () => {
    const body: RichTextDoc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Stored' }] }],
    }
    await project({ en: { title: 'Hi', slug: 'hi', body: { doc: body } } })
    const evil = { html: '<script>alert(1)</script>' }
    await repo.update(
      'site',
      '_',
      { data: { org: { opening_hours: evil } }, locales: { en: { name: 'S' } } },
      null,
    )

    const match = matchRoute(table, config, '/')
    if (match === null) throw new Error('no match')
    const ctx = createRenderContext({ config, table, theme: testTheme, match, media: new Map() })
    const out = (v: unknown) => String(ctx.richText(v))

    for (const version of ['live', 'draft'] as const) {
      const loader = new DataLoader(repo, config, () => version === 'draft', HOST)
      const stored = (await loader.get('projects', { slug: 'hi' }))?.fields.body
      expect(out(stored)).toBe('<p>Stored</p>')
      expect(out({ ...(stored as object) })).toBe('')
    }

    const site = await new DataLoader(repo, config, () => true, HOST).singleton('site')
    const org = site?.fields.org as { opening_hours?: unknown } | undefined
    const jsonValue = org?.opening_hours
    expect(jsonValue).toEqual(evil)
    expect(out(jsonValue)).toBe('')
    expect(out(evil)).toBe('')
    expect(out('<script>alert(1)</script>')).toBe('')
    expect(out(null)).toBe('')
    expect(out(undefined)).toBe('')
  })

  it('shows the draft with a draft loader and the live version otherwise', async () => {
    const id = await project({ en: { title: 'Live title', slug: 'p' } })
    await repo.update('projects', id, { locales: { en: { title: 'Draft title' } } }, null)
    await project({ en: { title: 'Never published', slug: 'unpublished' } }, {}, [])

    expect((await render('/projects/p')).html).toContain('<h1>Live title</h1>')
    expect((await render('/projects/p', { version: 'draft' })).html).toContain(
      '<h1>Draft title</h1>',
    )
    expect((await render('/projects/unpublished')).status).toBe(404)
    expect((await render('/projects/unpublished', { version: 'draft' })).status).toBe(200)
  })
})

describe('DataLoader', () => {
  it('prefixes tags with the host and deduplicates them in insertion order', async () => {
    const id = await project({ en: { title: 'Hello' } })
    const loader = new DataLoader(repo, config, () => false, HOST)
    await loader.singleton('site')
    await loader.list('projects', { limit: 5 })
    await loader.get('projects', { id })
    await loader.list('projects', { locale: 'vi' })
    await loader.get('projects', { slug: 'missing' })
    await loader.singleton('contact-info', 'vi')
    expect(loader.tags()).toEqual([
      tag('s:site'),
      tag('c:projects'),
      tag(`e:projects:${id}`),
      tag('s:contact-info'),
    ])
  })

  it('reads in its default locale unless one is given', async () => {
    await project({ en: { title: 'Hello' }, vi: { title: 'Xin chào' } })
    const loader = new DataLoader(repo, config, () => false, HOST, 'vi')
    expect((await loader.get('projects', { slug: 'xin-chao' }))?.fields.title).toBe('Xin chào')
    expect((await loader.list('projects', { locale: 'en' })).items[0]?.fields.title).toBe('Hello')
  })

  it('reads drafts only of the collections draftFor names, and live locales always live', async () => {
    const id = await project({ en: { title: 'Live', slug: 'p' } })
    await repo.update('projects', id, { locales: { en: { title: 'Draft' } } }, null)
    await repo.update('site', '_', { locales: { en: { name: 'Live site' } } }, null)
    await repo.publish('site', '_', ['en'], null)
    await repo.update('site', '_', { locales: { en: { name: 'Draft site' } } }, null)

    const loader = new DataLoader(repo, config, (c) => c === 'projects', HOST)
    expect((await loader.get('projects', { id }))?.fields.title).toBe('Draft')
    expect((await loader.list('projects')).items[0]?.fields.title).toBe('Draft')
    expect((await loader.liveLocales('projects', id)).get('en')?.fields.title).toBe('Live')
    expect((await loader.singleton('site'))?.fields.name).toBe('Live site')

    const settings = new DataLoader(repo, config, (c) => c === 'site', HOST)
    expect((await settings.get('projects', { id }))?.fields.title).toBe('Live')
    expect((await settings.singleton('site'))?.fields.name).toBe('Draft site')
  })
})

describe('related views', () => {
  /** What the item route of `posts` got from the loader, as the last render left it. */
  const seen: { related: EntryView[]; full: EntryView | null } = { related: [], full: null }
  const postsInput = defineConfig({
    ...testConfig,
    collections: [
      ...(testConfig.collections ?? []),
      defineCollection('posts', {
        drafts: true,
        fallback: 'default',
        access: { read: 'public' },
        routes: { item: { en: '/posts/:slug', vi: '/bai-viet/:slug' } },
        fields: {
          title: text({ required: true, localized: true }),
          slug: slug({ localized: true, from: 'title' }),
          summary: textarea({ localized: true }),
          body: richText({ localized: true }),
          cover: image(),
          topic: relation('categories'),
          related: relation('posts', { many: true }),
        },
      }),
    ],
    theme: extendTheme(testTheme, {
      routes: {
        'posts:item': {
          load: async (q, ctx) => {
            const ids = (ctx.entry?.fields.related ?? []) as string[]
            seen.related = await q.getMany('posts', ids)
            // A theme that needs more of a related entry reads it in full.
            seen.full = ids[0] === undefined ? null : await q.get('posts', { id: ids[0] })
            return {}
          },
          view: () => 'post',
        },
      },
    }),
  })
  const postsConfig = resolveConfig(postsInput)
  const posts = new ContentRepo(db, postsConfig, { now })

  async function post(
    locales: Record<string, Record<string, unknown>>,
    data: Record<string, unknown> = {},
  ): Promise<string> {
    const doc = await posts.create('posts', { data, locales }, null)
    await posts.publish('posts', doc.id, Object.keys(locales), null)
    return doc.id
  }

  async function send(path: string): Promise<number> {
    const app = createApp(postsInput, { now, cache: await caches.open(`related-${newId()}`) })
    const ctx = createExecutionContext()
    const res = await app.request(`https://example.test${path}`, {}, env, ctx)
    await res.arrayBuffer()
    await waitOnExecutionContext(ctx)
    return res.status
  }

  const doc = (s: string) => ({
    doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] },
  })

  it('related entries carry the fields their theme reads', async () => {
    await resetContent(db, postsConfig)
    const cover = newId()
    await db
      .prepare(
        'INSERT INTO np_media (id, kind, mime, filename, size, width, height, variants, ' +
          "file_key, alt, search, created_by, created_at, updated_at) VALUES (?, 'image', " +
          "'image/webp', 'x.webp', 10, 800, 600, '[]', NULL, '{}', 'x', NULL, ?, ?)",
      )
      .bind(cover, now(), now())
      .run()
    const topic = await posts.create('categories', { locales: { en: { name: 'News' } } }, null)
    const nested = await post({ en: { title: 'Nested' } })
    const first = await post(
      {
        en: { title: 'First', summary: 'The first one.', body: doc('First body') },
        vi: { title: 'Thứ nhất', summary: 'Bài thứ nhất.', body: doc('Nội dung') },
      },
      { cover, topic: topic.id, related: [nested] },
    )
    // Only in English: a Vietnamese page shows it in English, as a full read would.
    const second = await post({ en: { title: 'Second', summary: 'The second one.' } })
    await post(
      { en: { title: 'Main', body: doc('Main body') }, vi: { title: 'Chính' } },
      { related: [second, first, 'nosuchpost01'] },
    )

    const related = (views: EntryView[]) =>
      views.map((v) => ({ id: v.id, locale: v.locale, fields: Object.keys(v.fields).sort() }))
    const summary = ['cover', 'seo', 'slug', 'summary', 'title']
    const expected = (vi: boolean) => [
      { id: second, locale: 'en', fields: summary },
      { id: first, locale: vi ? 'vi' : 'en', fields: summary },
    ]

    // Read in the page's plan (the second batch), then served to `load`.
    expect(await send('/posts/main')).toBe(200)
    expect(related(seen.related)).toEqual(expected(false))
    const [, one] = seen.related
    expect(one?.fields.title).toBe('First')
    expect(one?.fields.slug).toBe('first')
    expect(one?.fields.summary).toBe('The first one.')
    expect(one?.fields.cover).toMatchObject({ url: `/media/${cover}/`, width: 800, height: 600 })
    // No rich text and no relations of its own.
    expect(one?.fields).not.toHaveProperty('body')
    expect(one?.fields).not.toHaveProperty('related')
    expect(one?.fields).not.toHaveProperty('topic')
    // `q.get` reads the whole entry.
    expect(seen.full?.id).toBe(second)
    expect(seen.full?.fields).toHaveProperty('body')
    expect(seen.full?.fields).toHaveProperty('related', [])

    expect(await send('/vi/bai-viet/chinh')).toBe(200)
    expect(related(seen.related)).toEqual(expected(true))
    expect(seen.related[1]?.fields.title).toBe('Thứ nhất')

    // Read through the repository, without a plan: the same views, live or draft.
    for (const draft of [false, true]) {
      const loader = new DataLoader(posts, postsConfig, () => draft, HOST)
      const views = await loader.getMany('posts', [second, first, 'nosuchpost01'])
      expect(related(views)).toEqual(expected(false))
      expect(views[1]?.fields.cover).toMatchObject({ url: `/media/${cover}/` })
      expect((await loader.get('posts', { id: first }))?.fields.related).toEqual([nested])
    }
  })

  it('related views show only the entries their version shows', async () => {
    await resetContent(db, postsConfig)
    const shown = await post({ en: { title: 'Shown' } })
    // Never published: a draft only.
    const never = (await posts.create('posts', { locales: { en: { title: 'Never' } } }, null)).id
    // Published in Vietnamese only; its English locale is a draft.
    const partial = await post({ vi: { title: 'Chỉ tiếng Việt' } })
    await posts.update('posts', partial, { locales: { en: { title: 'Draft English' } } }, null)
    await post({ en: { title: 'Holder' } }, { related: [never, partial, shown] })

    // The anonymous page reads the live version: neither is shown.
    expect(await send('/posts/holder')).toBe(200)
    expect(seen.related.map((v) => v.id)).toEqual([shown])

    // A draft loader shows both, the partial one in its draft English.
    const loader = new DataLoader(posts, postsConfig, () => true, HOST)
    const views = await loader.getMany('posts', [never, partial, shown])
    expect(views.map((v) => [v.id, v.locale, v.fields.title])).toEqual([
      [never, 'en', 'Never'],
      [partial, 'en', 'Draft English'],
      [shown, 'en', 'Shown'],
    ])
  })
})

describe('summary lists', () => {
  /** What the routes of `posts` got, as the last render left it. */
  const seen: { items: EntryView[]; whole: EntryView[]; results: EntryView[] } = {
    items: [],
    whole: [],
    results: [],
  }
  const postsInput = defineConfig({
    ...testConfig,
    collections: [
      ...(testConfig.collections ?? []),
      defineCollection('posts', {
        drafts: true,
        access: { read: 'public' },
        routes: { list: '/posts', item: '/posts/:slug' },
        fields: {
          title: text({ required: true, localized: true, searchable: true }),
          slug: slug({ localized: true, from: 'title' }),
          summary: textarea({ localized: true }),
          body: richText({ localized: true, searchable: true }),
          cover: image(),
          topic: relation('categories'),
          related: relation('posts', { many: true }),
        },
      }),
    ],
    theme: extendTheme(testTheme, {
      routes: {
        'posts:list': {
          load: async (q) => {
            // A theme that needs whole entries reads them itself.
            seen.whole = (await q.list('posts', { count: false })).items
            return {}
          },
          view: ({ data }) => {
            seen.items = data.items as EntryView[]
            return 'posts'
          },
        },
        'posts:item': { view: () => 'post' },
        search: {
          path: '/search',
          view: ({ data }) => {
            seen.results = data.results as EntryView[]
            return 'search'
          },
        },
      },
      feed: { collection: 'posts' },
    }),
  })
  const postsConfig = resolveConfig(postsInput)
  const posts = new ContentRepo(db, postsConfig, { now })
  const doc = (s: string) => ({
    doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] },
  })

  it('list, feed and search items carry summary fields only', async () => {
    await resetContent(db, postsConfig)
    const cover = newId()
    await db
      .prepare(
        'INSERT INTO np_media (id, kind, mime, filename, size, width, height, variants, ' +
          "file_key, alt, search, created_by, created_at, updated_at) VALUES (?, 'image', " +
          "'image/webp', 'x.webp', 10, 800, 600, '[]', NULL, '{}', 'x', NULL, ?, ?)",
      )
      .bind(cover, now(), now())
      .run()
    const topic = await posts.create('categories', { locales: { en: { name: 'News' } } }, null)
    const publish = async (
      locales: Record<string, Record<string, unknown>>,
      data: Record<string, unknown>,
    ) => {
      const created = await posts.create('posts', { data, locales }, null)
      await posts.publish('posts', created.id, 'all', null)
      return created.id
    }
    // Without a summary: the feed describes it with its body.
    const plain = await publish({ en: { title: 'Plain post', body: doc('Plain story text.') } }, {})
    const rich = await publish(
      {
        en: { title: 'Rich post', summary: 'The rich one.', body: doc('Rich story text.') },
      },
      { cover, topic: topic.id, related: [plain] },
    )

    const noCache = {
      match: async () => undefined,
      put: async () => {},
      delete: async () => false,
    } as unknown as Cache
    const app = createApp(postsInput, {
      now,
      cache: noCache,
      resolvePrincipal: async (c) =>
        c.req.header('x-preview') === undefined
          ? ANONYMOUS
          : { kind: 'user', id: 'user-1', permissions: new Set(['posts.update']) },
    })
    async function get(path: string, preview = false) {
      const kept = keptBatches(env.DB)
      const ctx = createExecutionContext()
      const headers: Record<string, string> = preview ? { 'x-preview': '1' } : {}
      const res = await app.request(
        `https://${HOST}${path}`,
        { headers },
        { ...env, DB: kept.db },
        ctx,
      )
      const text = await res.text()
      await waitOnExecutionContext(ctx)
      return { status: res.status, text, rows: kept.batches.flat().flatMap((r) => r.results) }
    }
    const shape = (views: EntryView[]) =>
      views.map((v) => ({ id: v.id, fields: Object.keys(v.fields).sort() }))
    const summary = ['cover', 'seo', 'slug', 'summary', 'title']
    const expected = [
      { id: rich, fields: summary },
      { id: plain, fields: summary },
    ]

    // A list route's items, published and in a preview: no body, no relations.
    for (const preview of [false, true]) {
      const page = await get(preview ? '/posts?preview=1' : '/posts', preview)
      expect(page.status).toBe(200)
      expect(shape(seen.items), `preview ${preview}`).toEqual(expected)
      expect(seen.items[0]?.fields.title).toBe('Rich post')
      expect(seen.items[0]?.fields.summary).toBe('The rich one.')
      expect(seen.items[0]?.fields.cover).toMatchObject({ url: `/media/${cover}/`, width: 800 })
      // `q.list` in `load` still gives whole entries.
      expect(seen.whole[0]?.fields).toHaveProperty('body')
      expect(seen.whole[0]?.fields.related).toEqual([plain])
      expect(seen.whole[0]?.fields.topic).toBe(topic.id)
    }

    // Search results.
    const search = await get('/search?q=story')
    expect(search.status).toBe(200)
    expect(shape(seen.results)).toEqual(expected)
    expect(seen.results.map((r) => (r as EntryView & { url: string }).url)).toEqual([
      '/posts/rich-post',
      '/posts/plain-post',
    ])
    // Only the list `load` reads a body (and its HTML); search reads none.
    expect(search.rows.filter((row) => Object.hasOwn(row, 'body'))).toEqual([])

    // The feed: described by the summary, else by the body, whose document alone it reads,
    // and only for the entry without a summary.
    const feed = await get('/feed.xml')
    expect(feed.status).toBe(200)
    expect(feed.text).toContain('<title>Rich post</title>')
    expect(feed.text).toContain('<summary>The rich one.</summary>')
    expect(feed.text).toContain('<summary>Plain story text.</summary>')
    expect(feed.rows.filter((row) => Object.hasOwn(row, 'body__html'))).toEqual([])
    const bodies = feed.rows.filter((row) => Object.hasOwn(row, 'body'))
    expect(bodies.map((row) => [row.entry_id, row.body === null])).toEqual([
      [rich, true],
      [plain, false],
    ])
    expect(feed.rows.some((row) => Object.hasOwn(row, 'target_id'))).toBe(false)

    // Read through the repository, without a plan: the same summaries.
    const loaderTable = buildRouteTable(postsConfig, themeRouteData(postsConfig.theme as Theme))
    const match = matchRoute(loaderTable, postsConfig, '/posts')
    if (match === null) throw new Error('No route matches /posts')
    const loader = new DataLoader(posts, postsConfig, () => false, HOST, match.locale)
    const theme = postsConfig.theme as Theme
    const ctx = createRenderContext({
      config: postsConfig,
      table: loaderTable,
      theme,
      match,
      page: 1,
      query: {},
      preview: false,
      media: loader.media,
    })
    expect((await renderRoute({ theme, match, loader, ctx })).status).toBe(200)
    expect(shape(seen.items)).toEqual(expected)
  })
})

describe('hreflang', () => {
  const localesInput = defineConfig({
    ...testConfig,
    locales: { default: 'en', available: ['en', 'vi', 'fr', 'de'] },
    theme: testTheme,
  })
  const localesConfig = resolveConfig(localesInput)
  const content = new ContentRepo(db, localesConfig, { now })
  const doc = (s: string) => ({
    doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] },
  })

  /** The `hreflang → href` links of `html`'s head. */
  const hreflangOf = (html: string) =>
    Object.fromEntries(
      [...headOf(html).matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)"\/>/g)].map(
        (m) => [m[1], m[2]],
      ),
    )

  it('hreflang lists every live locale and no noindex one, from the narrow read', async () => {
    await resetContent(db, localesConfig)
    const long = 'A long body. '.repeat(200)
    const category = await content.create(
      'categories',
      { locales: { en: { name: 'Kitchens' } } },
      null,
    )
    const { id } = await content.create(
      'projects',
      {
        // A relation target: a preview reads it in a second round.
        data: { category: category.id },
        locales: {
          en: { title: 'Hello', body: doc(long) },
          vi: { title: 'Xin chao', body: doc(long), seo: { noindex: true } },
          fr: { title: 'Bonjour', body: doc(long), seo: { title: 'Bonjour !', noindex: false } },
          de: { title: 'Hallo', body: doc(long) },
        },
      },
      null,
    )
    // German is never published.
    await content.publish('projects', id, ['en', 'vi', 'fr'], null)
    // Drafts over the live rows: alternates follow the live rows, also in a preview.
    await content.update(
      'projects',
      id,
      { locales: { vi: { seo: { noindex: false } }, fr: { slug: 'salut' } } },
      null,
    )

    const noCache = {
      match: async () => undefined,
      put: async () => {},
      delete: async () => false,
    } as unknown as Cache
    const app = createApp(localesInput, {
      now,
      cache: noCache,
      resolvePrincipal: async (c) =>
        c.req.header('x-preview') === undefined
          ? ANONYMOUS
          : { kind: 'user', id: 'user-1', permissions: new Set(['projects.update']) },
    })
    async function get(path: string, preview = false) {
      const kept = keptBatches(env.DB)
      const counted = countDb(kept.db)
      const ctx = createExecutionContext()
      const headers: Record<string, string> = preview ? { 'x-preview': '1' } : {}
      const res = await app.request(
        `https://${HOST}${path}`,
        { headers },
        { ...env, DB: counted.db },
        ctx,
      )
      const html = await res.text()
      await waitOnExecutionContext(ctx)
      const robots = res.headers.get('x-robots-tag')
      return { status: res.status, html, robots, calls: counted.calls(), batches: kept.batches }
    }

    const expected = {
      en: 'https://example.test/projects/hello',
      fr: 'https://example.test/fr/projects/bonjour',
      'x-default': 'https://example.test/projects/hello',
    }
    // A published page (one batch) and a preview (two rounds).
    for (const [path, preview, calls] of [
      ['/projects/hello', false, 1],
      ['/fr/projects/bonjour', false, 1],
      ['/projects/hello?preview=1', true, 2],
    ] as const) {
      const page = await get(path, preview)
      expect(page.status, path).toBe(200)
      expect(hreflangOf(page.html), path).toEqual(expected)
      expect(page.calls, path).toBe(calls)
      expect(page.robots, path).toBe(preview ? 'noindex' : null)

      // The alternates come from one narrow statement: each live locale's slug and noindex.
      const results = page.batches.flat()
      const narrow = results.filter((r) => r.results.some((row) => Object.hasOwn(row, 'noindex')))
      expect(narrow, path).toHaveLength(1)
      const rows = [...(narrow[0]?.results ?? [])].sort((a, b) =>
        String(a.locale).localeCompare(String(b.locale)),
      )
      expect(rows, path).toEqual([
        { entry_id: id, locale: 'en', slug: 'hello', noindex: 0 },
        { entry_id: id, locale: 'fr', slug: 'bonjour', noindex: 0 },
        { entry_id: id, locale: 'vi', slug: 'xin-chao', noindex: 1 },
      ])
      // No other locale's body is read: only the page's own locale row carries one.
      const bodies = results.flatMap((r) => r.results).filter((row) => Object.hasOwn(row, 'body'))
      expect(
        bodies.map((row) => row.locale),
        path,
      ).toEqual([path.startsWith('/fr') ? 'fr' : 'en'])
    }

    // The noindex page itself links no alternates.
    const vi = await get('/vi/du-an/xin-chao')
    expect(vi.status).toBe(200)
    expect(hreflangOf(vi.html)).toEqual({})
  })
})

describe('defineTheme', () => {
  const view = () => <p>x</p>
  const base = { layout: () => <html lang="en" />, notFound: () => <p>404</p> }

  it('turns static and search routes into route table input', () => {
    expect(themeRouteData(testTheme)).toEqual([
      { key: 'home', kind: 'static', path: '/' },
      { key: 'services', kind: 'static', path: { en: '/services', vi: '/dich-vu' } },
    ])
    const theme = defineTheme({
      ...base,
      routes: { search: { path: '/search', view }, 'projects:item': { path: '/ignored', view } },
    })
    expect(themeRouteData(theme)).toEqual([{ key: 'search', kind: 'search', path: '/search' }])
  })

  it('defaults the gone page to the not-found page', () => {
    const theme = defineTheme({ ...base, routes: {} })
    expect(theme.gone).toBe(base.notFound)
  })

  it('rejects a perPage outside 1..100 and a static route without a path', () => {
    for (const perPage of [0, 101, 2.5]) {
      expect(() =>
        defineTheme({ ...base, routes: { 'projects:list': { perPage, view } } }),
      ).toThrow(ConfigError)
    }
    expect(() => defineTheme({ ...base, routes: { about: { view } } })).toThrow(ConfigError)
  })

  it('rejects a count that is not a boolean', () => {
    const route = { count: 'yes', view } as unknown as ThemeRoute
    expect(() => defineTheme({ ...base, routes: { 'projects:list': route } })).toThrow(
      /Theme route "projects:list": count must be a boolean/,
    )
  })
})

describe('render errors on public pages', () => {
  it('render errors return an HTML 500', async () => {
    const boom = defineTheme({
      ...testTheme,
      routes: {
        ...testTheme.routes,
        services: {
          path: { en: '/services', vi: '/dich-vu' },
          view: () => {
            throw new Error('theme exploded at secret.tsx:42')
          },
        },
      },
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = createApp(defineConfig({ ...testConfig, theme: boom }), {
      cache: await caches.open('render-error-test'),
      now,
    })
    const get = async (path: string) => {
      const ctx = createExecutionContext()
      const res = await app.request(`https://${HOST}${path}`, {}, env, ctx)
      const body = await res.text()
      await waitOnExecutionContext(ctx)
      return { res, body }
    }
    const first = await get('/services')
    expect(first.res.status).toBe(500)
    expect(first.res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(first.res.headers.get('cache-control')).toBe('no-store')
    expect(first.body).toContain('Something went wrong')
    expect(first.body).not.toContain('secret.tsx')
    expect(logged).toHaveBeenCalledWith('Render failed for /services', expect.any(Error))
    const second = await get('/services')
    expect(second.res.status).toBe(500)
    expect(second.res.headers.get('x-nilpress-cache')).toBe('MISS')
    vi.restoreAllMocks()
  })
})

describe('theme assets', () => {
  const match = () => {
    const m = matchRoute(table, config, '/')
    if (m === null) throw new Error('no match')
    return m
  }
  const ctxWith = (assetManifest?: Record<string, string>) =>
    createRenderContext({
      config,
      table,
      theme: testTheme,
      match: match(),
      media: new Map(),
      ...(assetManifest === undefined ? {} : { assetManifest }),
    })

  it('ctx.asset maps a path through the manifest', () => {
    const ctx = ctxWith({ 'local/site.css': 'local/site.1a2b3c4d.css' })
    expect(ctx.asset('site.css')).toBe('/assets/local/site.1a2b3c4d.css')
    expect(() => ctx.asset('missing.css')).toThrow('Unknown asset "missing.css"')
  })

  it('looks up the theme name first, then local', () => {
    const named = defineTheme({ ...testTheme, name: 'brand' })
    const m = createRenderContext({
      config,
      table,
      theme: named,
      match: match(),
      media: new Map(),
      assetManifest: {
        'brand/a.css': 'brand/a.11111111.css',
        'local/a.css': 'local/a.2.css',
        'local/b.css': 'local/b.3.css',
      },
    })
    expect(m.asset('a.css')).toBe('/assets/brand/a.11111111.css')
    expect(m.asset('b.css')).toBe('/assets/local/b.3.css')
  })

  it('returns an unhashed URL without a manifest', () => {
    expect(ctxWith().asset('site.css')).toBe('/assets/local/site.css')
  })

  it('names the theme: default local, a bad name is a ConfigError', () => {
    expect(defineTheme({ ...testTheme }).name).toBe('local')
    expect(defineTheme({ ...testTheme, name: 'brand-2' }).name).toBe('brand-2')
    expect(() => defineTheme({ ...testTheme, name: 'Bad Name' })).toThrow(ConfigError)
  })
})

describe('extendTheme', () => {
  /** Renders `path` with `theme` (its own config, route table and loader). */
  async function renderWith(theme: Theme, path: string) {
    const cfg = resolveConfig({ ...testConfig, theme })
    const tbl = buildRouteTable(cfg, themeRouteData(theme))
    const match = matchRoute(tbl, cfg, path)
    if (match === null) throw new Error(`No route matches ${path}`)
    // The theme's options live in a `theme` singleton table that only this config declares.
    await resetContent(db, cfg)
    const rp = new ContentRepo(db, cfg, { now })
    const loader = new DataLoader(rp, cfg, () => false, HOST, match.locale)
    const ctx = createRenderContext({ config: cfg, table: tbl, theme, match, media: loader.media })
    return renderRoute({ theme, match, loader, ctx })
  }

  const deepFreeze = <T,>(v: T): T => {
    if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
      Object.freeze(v)
      for (const child of Object.values(v)) deepFreeze(child)
    }
    return v
  }

  it('overrides a route view and a string, removes a route, adds an option', async () => {
    const base = deepFreeze(defineTheme({ ...testTheme, name: 'basetheme' }))
    const before = JSON.stringify(Object.keys(base.routes))
    const overrides = {
      routes: {
        home: {
          view: ({ ctx }: { ctx: RenderContext }) => (
            <h1 class="mine">
              {ctx.t('contact_us')}|{String(ctx.options.accent ?? 'none')}
            </h1>
          ),
        },
        services: null,
      },
      strings: { en: { contact_us: 'Call us' } },
    }
    const next = extendTheme(base, {
      ...overrides,
      options: { accent: color({ default: '#ff0000' }) },
    })
    expect(next.name).toBe('basetheme')
    expect(next.routes.services).toBeUndefined()
    expect(next.routes.home?.path).toBe('/')
    expect(next.options?.accent).toBeDefined()
    expect(next.strings.en?.read_more).toBe('Read more')
    const res = await renderWith(next, '/')
    expect(res.status).toBe(200)
    expect(res.html).toContain('<h1 class="mine">Call us|#ff0000</h1>')
    // Removing the option again renders without it.
    const removed = extendTheme(next, { options: { accent: null } })
    expect((await renderWith(removed, '/')).html).toContain('<h1 class="mine">Call us|none</h1>')
    // The base is unchanged.
    expect(JSON.stringify(Object.keys(base.routes))).toBe(before)
    expect(base.strings.en?.contact_us).toBe('Contact us')
    expect(base.options).toBeUndefined()
  })

  it('removes an option with null', () => {
    const withOpt = extendTheme(testTheme, {
      options: { accent: color({ default: '#ff0000' }) },
    })
    expect(extendTheme(withOpt, { options: { accent: null } }).options).toBeUndefined()
  })

  it('re-runs the defineTheme checks', () => {
    expect(() => extendTheme(testTheme, { routes: { 'projects:list': { perPage: 0 } } })).toThrow(
      ConfigError,
    )
  })

  it('a removed route another route links to fails the render, naming the key', async () => {
    const next = extendTheme(testTheme, { routes: { home: null } })
    // The layout links to `home` through ctx.url.
    await expect(renderWith(next, '/services')).rejects.toThrow('Unknown route "home"')
  })
})

describe('the development warning about theme reads', () => {
  const noCache = {
    match: async () => undefined,
    put: async () => {},
    delete: async () => false,
  } as unknown as Cache

  /** The test config whose home page's `load` is `load`. */
  const homeLoading = (load: NonNullable<ThemeRoute['load']>): NilpressConfigInput => ({
    ...testConfig,
    theme: extendTheme(testTheme, { routes: { home: { load, view: () => 'home' } } }),
  })

  /** The statuses of two requests of `/`, and the development warnings they logged. */
  async function twice(input: NilpressConfigInput, dev?: boolean) {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const app = createApp(input, {
        now,
        cache: noCache,
        ...(dev === undefined ? {} : { dev }),
      })
      const statuses: number[] = []
      for (let i = 0; i < 2; i++) {
        const ctx = createExecutionContext()
        const res = await app.request(`https://${HOST}/`, {}, env, ctx)
        await res.text()
        await waitOnExecutionContext(ctx)
        statuses.push(res.status)
      }
      const logged = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.startsWith('Nilpress (dev):'))
      return { statuses, logged }
    } finally {
      warn.mockRestore()
    }
  }

  const warning = (reasons: string) =>
    `Nilpress (dev): a theme read of "projects" ${reasons}: its cost grows with the collection (see docs/themes.md#what-a-read-costs)`

  it('in development, a theme read that would scan warns once and still renders', async () => {
    const input = homeLoading(async (q) => {
      await q.list('projects', { where: { category: 'x' } })
      return {}
    })
    // Without development mode first, so the once-per-isolate slot cannot hide a warning.
    expect(await twice(input)).toEqual({ statuses: [200, 200], logged: [] })
    expect(await twice(input, true)).toEqual({
      statuses: [200, 200],
      logged: [warning('filters on "category", which is not filterable')],
    })
  })

  it('names every reason of a summaries read', async () => {
    const input = homeLoading(async (q) => {
      await q.summaries('projects', {
        where: { category: 'x' },
        sort: 'updated_at',
        offset: 501,
        count: true,
      })
      return {}
    })
    expect((await twice(input, true)).logged).toEqual([
      warning(
        [
          'filters on "category", which is not filterable',
          'sorts by "updated_at", which has no index',
          'combines filters, or a filter with a sort other than -created_at',
          'counts every entry (count: true)',
          'skips more than 500 entries (offset)',
        ].join('; '),
      ),
    ])
  })

  it('warns about two filterable filters in the default order', async () => {
    const input = homeLoading(async (q) => {
      await q.list('projects', { where: { featured: true, category: 'x' }, count: false })
      return {}
    })
    const collections = (testConfig.collections ?? []).map((c) =>
      c.name === 'projects'
        ? {
            ...c,
            fields: {
              ...c.fields,
              featured: boolean({ filterable: true }),
              category: relation('categories', { filterable: true }),
            },
          }
        : c,
    )
    expect(await twice({ ...input, collections }, true)).toEqual({
      statuses: [200, 200],
      logged: [warning('combines filters, or a filter with a sort other than -created_at')],
    })
  })

  it('stays quiet about a read through an index', async () => {
    const input = homeLoading(async (q) => {
      await q.list('projects', { sort: '-published_at', limit: 3, count: false })
      return {}
    })
    expect((await twice(input, true)).logged).toEqual([])
  })

  it('does not warn from the startup warm-up, nor use up the warning there', async () => {
    const input = homeLoading(async (q) => {
      await q.list('projects', { where: { featured: true } })
      return {}
    })
    const report = await warmUpOf(createWorker(input, { dev: true, cacheVersion: 'test' }))
    expect(report?.steps).toContainEqual(expect.objectContaining({ path: '/', status: 200 }))
    expect(report?.logged.filter((line) => line.startsWith('Nilpress (dev):'))).toEqual([])
    expect((await twice(input, true)).logged).toEqual([
      warning('filters on "featured", which is not filterable'),
    ])
  })
})
