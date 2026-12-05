import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS } from '../src/auth/principal'
import { defineCollection, defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import type { EntryView } from '../src/content/types'
import { slug, text } from '../src/fields/builders'
import type { RichTextDoc } from '../src/richtext/types'
import { DataLoader } from '../src/site/loader'
import { renderRoute, renderStatusPage, statusMatch } from '../src/site/render'
import { buildRouteTable, matchRoute } from '../src/site/router'
import { entryDescription, summarize } from '../src/site/seo'
import { createRenderContext, defineTheme, type Theme, themeRouteData } from '../src/site/theme'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

/** The test theme plus a search route and an `about` page whose view sets SEO values. */
const theme = defineTheme({
  ...testTheme,
  routes: {
    ...testTheme.routes,
    search: { path: '/search', view: () => <p>search</p> },
    about: {
      path: { en: '/about', vi: '/gioi-thieu' },
      view: ({ ctx }) => {
        ctx.seo({ title: 'About us', description: 'Who we are', type: 'article', noindex: true })
        return <p>about</p>
      },
    },
  },
})

/** The config, route table and render helpers of a site with theme `th`. */
function siteFor(th: Theme, collections: NonNullable<typeof testConfig.collections> = []) {
  const config = resolveConfig({
    ...testConfig,
    collections: [...(testConfig.collections ?? []), ...collections],
    theme: th,
  })
  const table = buildRouteTable(config, themeRouteData(th))

  async function render(
    path: string,
    opts: { version?: 'live' | 'draft'; page?: number; q?: string } = {},
  ) {
    const match = matchRoute(table, config, path)
    if (match === null) throw new Error(`No route matches ${path}`)
    const loader = new DataLoader(repo, config, () => opts.version === 'draft', HOST, match.locale)
    const ctx = createRenderContext({
      config,
      table,
      theme: th,
      match,
      page: opts.page ?? 1,
      query: opts.q === undefined ? {} : { q: opts.q },
      preview: opts.version === 'draft',
      media: loader.media,
    })
    return renderRoute({ theme: th, match, loader, ctx })
  }

  async function statusPage(path: string, status: 404 | 410) {
    const match = statusMatch(config, path)
    const loader = new DataLoader(repo, config, () => false, HOST, match.locale)
    const ctx = createRenderContext({ config, table, theme: th, match, media: loader.media })
    return renderStatusPage({ theme: th, loader, ctx, status })
  }

  return { config, table, render, statusPage }
}

const db = env.DB
const HOST = 'example.test'
let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

const notes = defineCollection('notes', {
  fallback: 'default',
  access: { read: 'public' },
  routes: { item: { en: '/notes/:slug', vi: '/ghi-chu/:slug' } },
  fields: {
    title: text({ required: true, localized: true }),
    slug: slug({ localized: true, from: 'title' }),
  },
})
const notesTheme = defineTheme({
  ...theme,
  routes: {
    ...theme.routes,
    'notes:item': { view: ({ data }) => <p>{String((data.entry as EntryView).fields.title)}</p> },
  },
})
const main = siteFor(theme)
const withNotes = siteFor(notesTheme, [notes])
const repo = new ContentRepo(db, withNotes.config, { now })

const paragraphs = (...texts: string[]): RichTextDoc => ({
  type: 'doc',
  content: texts.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
})

const BODY = paragraphs(
  'We designed and built the kitchen and bathroom of a riverside café, from the first sketches to the final installation.',
  'The work covered   cabinetry, lighting and the oak shelves that hold it all together.',
)
const DESCRIPTION =
  'We designed and built the kitchen and bathroom of a riverside café, from the first sketches to the final installation. The work covered cabinetry, lighting and…'

/** Create a project and publish the given locales (all of them by default). */
async function project(
  locales: Record<string, Record<string, unknown>>,
  publish: string[] = Object.keys(locales),
): Promise<string> {
  const doc = await repo.create('projects', { locales }, null)
  if (publish.length > 0) await repo.publish('projects', doc.id, publish, null)
  return doc.id
}

/** Save and publish the `site` settings in the given locales. */
async function setSite(
  locales: Record<string, Record<string, unknown>>,
  data: Record<string, unknown> = {},
): Promise<void> {
  await repo.update('site', '_', { data, locales }, null)
  await repo.publish('site', '_', Object.keys(locales), null)
}

const headOf = (html: string) => html.slice(html.indexOf('<head>'), html.indexOf('</head>'))

/** The attributes (still escaped) of every `<name>` tag in `html`. */
function tags(html: string, name: string): Record<string, string>[] {
  return [...html.matchAll(new RegExp(`<${name}\\b([^>]*)>`, 'g'))].map((m) =>
    Object.fromEntries(
      [...(m[1] ?? '').matchAll(/([\w:.-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]),
    ),
  )
}

const metas = (html: string) => tags(html, 'meta')
const links = (html: string) => tags(html, 'link')
const alternates = (html: string) => links(html).filter((l) => l.rel === 'alternate')
const titleOf = (html: string) => html.match(/<title>(.*?)<\/title>/)?.[1]

/** The parsed JSON-LD blocks of `html`. */
function jsonLds(html: string): Record<string, unknown>[] {
  return [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map((m) =>
    JSON.parse(m[1] ?? ''),
  )
}

const ofType = (html: string, type: string) => jsonLds(html).find((v) => v['@type'] === type)

beforeEach(async () => {
  await resetContent(db, withNotes.config)
})

describe('ctx.seo()', () => {
  it('falls back to the entry title and the start of the body', async () => {
    await setSite({ en: { name: 'Example Co.' } })
    await project({ en: { title: 'Hello', body: { doc: BODY } } })

    const head = headOf((await main.render('/projects/hello')).html)
    expect(titleOf(head)).toBe('Hello · Example Co.')
    expect(metas(head)).toContainEqual({ name: 'description', content: DESCRIPTION })
    expect(metas(head)).toContainEqual({ property: 'og:title', content: 'Hello' })
    expect(metas(head)).toContainEqual({ property: 'og:description', content: DESCRIPTION })
    expect(metas(head)).toContainEqual({ property: 'og:type', content: 'article' })
    expect(metas(head)).toContainEqual({
      property: 'og:url',
      content: 'https://example.test/projects/hello',
    })
    expect(metas(head)).toContainEqual({ property: 'og:locale', content: 'en' })
    expect(links(head)).toContainEqual({
      rel: 'canonical',
      href: 'https://example.test/projects/hello',
    })
    expect(head).not.toContain('robots')
    expect(head).not.toContain('content=""')
  })

  it('takes the title, description and noindex from the seo group', async () => {
    await setSite({ en: { name: 'Example Co.' } })
    await project({
      en: {
        title: 'Hello',
        body: { doc: BODY },
        seo: { title: 'Custom title', description: 'Custom description', noindex: true },
      },
    })

    const head = headOf((await main.render('/projects/hello')).html)
    expect(titleOf(head)).toBe('Custom title · Example Co.')
    expect(metas(head)).toContainEqual({ name: 'description', content: 'Custom description' })
    expect(metas(head)).toContainEqual({ name: 'robots', content: 'noindex' })
  })

  it('uses values a view passes, and the site name alone on the home page', async () => {
    await setSite({ en: { name: 'Example Co.', description: 'Kitchens and bathrooms' } })

    const about = headOf((await main.render('/about')).html)
    expect(titleOf(about)).toBe('About us · Example Co.')
    expect(metas(about)).toContainEqual({ name: 'description', content: 'Who we are' })
    expect(metas(about)).toContainEqual({ property: 'og:type', content: 'article' })
    expect(metas(about)).toContainEqual({ name: 'robots', content: 'noindex' })

    const home = headOf((await main.render('/')).html)
    expect(titleOf(home)).toBe('Example Co.')
    expect(metas(home)).toContainEqual({ name: 'description', content: 'Kitchens and bathrooms' })
    expect(metas(home)).toContainEqual({ property: 'og:type', content: 'website' })

    const services = headOf((await main.render('/services')).html)
    expect(titleOf(services)).toBe('Example Co.')
    expect(services).not.toContain('content=""')
  })

  it('applies the title template of the site settings', async () => {
    await setSite({ en: { name: 'Example Co.', title_template: '%s | Example' } })
    await project({ en: { title: 'Save $& more', slug: 'save' } })
    expect(titleOf(headOf((await main.render('/projects/save')).html))).toBe(
      'Save $&amp; more | Example',
    )
  })

  it('falls back to the configured site name without site settings', async () => {
    await project({ en: { title: 'Hello' } })
    const head = headOf((await main.render('/projects/hello')).html)
    expect(titleOf(head)).toBe('Hello · Test Site')
    expect(head).not.toContain('name="description"')
    expect(head).not.toContain('content=""')
  })

  it('escapes values from content in text and attributes', async () => {
    await setSite({ en: { name: 'Example Co.' } })
    await project({ en: { title: 'Tom & "Jerry" <b>', slug: 'tom' } })
    const head = headOf((await main.render('/projects/tom')).html)
    expect(head).not.toContain('<b>')
    expect(metas(head)).toContainEqual({
      property: 'og:title',
      content: 'Tom &amp; &quot;Jerry&quot; &lt;b&gt;',
    })
  })

  it('links every published locale of an entry with hreflang and x-default', async () => {
    const id = await project({ en: { title: 'Hello' }, vi: { title: 'Xin chào' } })
    const expected = [
      { rel: 'alternate', hreflang: 'en', href: 'https://example.test/projects/hello' },
      { rel: 'alternate', hreflang: 'vi', href: 'https://example.test/vi/du-an/xin-chao' },
      { rel: 'alternate', hreflang: 'x-default', href: 'https://example.test/projects/hello' },
    ]

    const en = await main.render('/projects/hello')
    expect(alternates(headOf(en.html))).toEqual(expected)
    expect(metas(headOf(en.html))).toContainEqual({
      property: 'og:locale:alternate',
      content: 'vi',
    })
    expect(en.tags).toEqual([`${HOST}:s:site`, `${HOST}:e:projects:${id}`])

    const vi = headOf((await main.render('/vi/du-an/xin-chao')).html)
    expect(alternates(vi)).toEqual(expected)
    expect(metas(vi)).toContainEqual({ property: 'og:locale', content: 'vi' })
    expect(metas(vi)).toContainEqual({ property: 'og:locale:alternate', content: 'en' })
    expect(links(vi)).toContainEqual({
      rel: 'canonical',
      href: 'https://example.test/vi/du-an/xin-chao',
    })
  })

  it('emits no hreflang when only one locale is published, also in a preview', async () => {
    const id = await project({ en: { title: 'Hello' }, vi: { title: 'Xin chào' } }, ['en'])

    const live = await main.render('/projects/hello')
    expect(alternates(headOf(live.html))).toEqual([])
    expect(headOf(live.html)).not.toContain('og:locale:alternate')
    expect(live.tags).toEqual([`${HOST}:s:site`, `${HOST}:e:projects:${id}`])

    const draft = await main.render('/projects/hello', { version: 'draft' })
    expect(alternates(headOf(draft.html))).toEqual([])
  })

  it('leaves noindex locales out of hreflang, as sitemaps do', async () => {
    await project({
      en: { title: 'Hello' },
      vi: { title: 'Xin chào', seo: { noindex: true } },
    })

    // The indexable page no longer links its noindex translation (one locale left: none).
    const en = headOf((await main.render('/projects/hello')).html)
    expect(alternates(en)).toEqual([])
    expect(en).not.toContain('og:locale:alternate')
    expect(en).not.toContain('robots')

    // The noindex page says so and links no alternates at all.
    const vi = headOf((await main.render('/vi/du-an/xin-chao')).html)
    expect(metas(vi)).toContainEqual({ name: 'robots', content: 'noindex' })
    expect(alternates(vi)).toEqual([])
  })

  it('emits no hreflang on a page a view marks noindex', async () => {
    expect(alternates(headOf((await main.render('/about')).html))).toEqual([])
    expect(alternates(headOf((await main.render('/services')).html))).toHaveLength(3)
  })

  it('links every locale of a static route', async () => {
    expect(alternates(headOf((await main.render('/vi/dich-vu')).html))).toEqual([
      { rel: 'alternate', hreflang: 'en', href: 'https://example.test/services' },
      { rel: 'alternate', hreflang: 'vi', href: 'https://example.test/vi/dich-vu' },
      { rel: 'alternate', hreflang: 'x-default', href: 'https://example.test/services' },
    ])
  })

  it('keeps only the page number of a list route in the canonical URL', async () => {
    for (const title of ['One', 'Two', 'Three']) await project({ en: { title } })
    const canonical = (html: string) => links(headOf(html)).find((l) => l.rel === 'canonical')

    expect(canonical((await main.render('/projects')).html)?.href).toBe(
      'https://example.test/projects',
    )
    expect(canonical((await main.render('/projects', { page: 2 })).html)?.href).toBe(
      'https://example.test/projects?page=2',
    )
    expect(canonical((await main.render('/search', { q: 'one' })).html)?.href).toBe(
      'https://example.test/search',
    )
  })

  it('drops query parameters of the request from the canonical URL', async () => {
    await project({ en: { title: 'Hello' } })
    const app = createApp(defineConfig({ ...testConfig, theme }), {
      cache: await caches.open('seo-test'),
      now,
      resolvePrincipal: async () => ANONYMOUS,
    })
    const ctx = createExecutionContext()
    const res = await app.request(
      'https://example.test/projects/hello?utm_source=x&page=2&preview=1',
      {},
      env,
      ctx,
    )
    const body = await res.text()
    await waitOnExecutionContext(ctx)
    expect(links(headOf(body))).toContainEqual({
      rel: 'canonical',
      href: 'https://example.test/projects/hello',
    })
  })

  it('takes the canonical URL from the seo group, making a path absolute', async () => {
    await project({ en: { title: 'Path', seo: { canonical: '/other' } } })
    await project({ en: { title: 'Full', seo: { canonical: 'https://elsewhere.test/page' } } })

    const path = headOf((await main.render('/projects/path')).html)
    expect(links(path)).toContainEqual({ rel: 'canonical', href: 'https://example.test/other' })
    expect(metas(path)).toContainEqual({
      property: 'og:url',
      content: 'https://example.test/other',
    })
    expect(links(headOf((await main.render('/projects/full')).html))).toContainEqual({
      rel: 'canonical',
      href: 'https://elsewhere.test/page',
    })
  })

  it('emits the share image with its size, and a summary card without one', async () => {
    const home = headOf((await main.render('/')).html)
    expect(metas(home)).toContainEqual({
      property: 'og:image',
      content: 'https://example.test/m/hero.webp',
    })
    expect(metas(home)).toContainEqual({ property: 'og:image:width', content: '1600' })
    expect(metas(home)).toContainEqual({ property: 'og:image:height', content: '900' })
    expect(metas(home)).toContainEqual({ name: 'twitter:card', content: 'summary_large_image' })

    const services = headOf((await main.render('/services')).html)
    expect(services).not.toContain('og:image')
    expect(metas(services)).toContainEqual({ name: 'twitter:card', content: 'summary' })
  })

  it('emits the verification tags that are set', async () => {
    expect(headOf((await main.render('/services')).html)).not.toContain('verification')

    await setSite({ en: { name: 'Example Co.' } }, { verification: { google: 'g-123', bing: '' } })
    const head = headOf((await main.render('/services')).html)
    expect(metas(head)).toContainEqual({ name: 'google-site-verification', content: 'g-123' })
    expect(head).not.toContain('msvalidate.01')

    await setSite({ en: { name: 'Example Co.' } }, { verification: { google: '', bing: 'b-456' } })
    const bing = headOf((await main.render('/services')).html)
    expect(metas(bing)).toContainEqual({ name: 'msvalidate.01', content: 'b-456' })
    expect(bing).not.toContain('google-site-verification')
  })

  it('links no hreflang past the first page of a list', async () => {
    for (const title of ['One', 'Two', 'Three']) {
      await project({ en: { title }, vi: { title } })
    }
    expect(alternates(headOf((await main.render('/projects')).html))).not.toEqual([])
    expect(alternates(headOf((await main.render('/projects', { page: 2 })).html))).toEqual([])
  })

  it('points a locale-fallback page at the canonical URL of the entry locale', async () => {
    await repo.create('notes', { locales: { en: { title: 'Hello' } } }, null)
    const canonical = (html: string) => links(headOf(html)).find((l) => l.rel === 'canonical')?.href
    const en = await withNotes.render('/notes/hello')
    expect(canonical(en.html)).toBe('https://example.test/notes/hello')
    // `/vi/ghi-chu/hello` shows the English entry; the slug is the same in every locale here.
    const vi = await withNotes.render('/vi/ghi-chu/hello')
    expect(vi.status).toBe(200)
    expect(canonical(vi.html)).toBe('https://example.test/notes/hello')
  })

  it('emits no canonical URL, hreflang or og:url on status pages', async () => {
    await setSite({ en: { name: 'Example Co.' } })
    for (const html of [
      (await main.statusPage('/nope', 404)).html,
      (await main.statusPage('/nope', 410)).html,
      (await main.render('/projects/missing')).html,
    ]) {
      const head = headOf(html)
      expect(titleOf(head)).toBe('Example Co.')
      expect(head).not.toContain('rel="canonical"')
      expect(head).not.toContain('rel="alternate"')
      expect(head).not.toContain('og:url')
      expect(head).not.toContain('content=""')
    }
  })
})

describe('settings fallback', () => {
  it('keeps shared settings, and no localized ones, in a locale without published settings', async () => {
    await setSite({ en: { name: 'Example Co.' } }, { org: { phone: '+1 555 0100' } })
    const page = await main.render('/vi/dich-vu')
    expect(page.status).toBe(200)
    expect(page.html).not.toContain('Example Co.')
    expect(ofType(page.html, 'Organization')).toMatchObject({ telephone: '+1 555 0100' })

    const missing = await main.statusPage('/vi/nope', 404)
    expect(missing.status).toBe(404)
    expect(ofType(missing.html, 'Organization')).toMatchObject({ telephone: '+1 555 0100' })
    expect(missing.html).not.toContain('Example Co.')
  })

  it('uses the settings of the render locale when published', async () => {
    await setSite({ en: { name: 'Example Co.' }, vi: { name: 'Công ty Mẫu' } })
    expect((await main.render('/vi/dich-vu')).html).toContain('Công ty Mẫu')
  })
})

describe('description fallback', () => {
  it('cuts plain text to 160 characters at a word boundary', () => {
    expect(summarize('  Short\n\ntext.  ')).toBe('Short text.')
    const exact = 'a'.repeat(160)
    expect(summarize(exact)).toBe(exact)
    expect(summarize(`${'a'.repeat(170)} b`)).toBe(`${'a'.repeat(159)}…`)
    expect(summarize(`${'word '.repeat(40)}`).length).toBeLessThanOrEqual(160)
    expect(summarize('')).toBe('')
  })

  it('reads the first textarea or richText field of the collection', () => {
    const projects = main.config.collections.get('projects')
    if (projects === undefined) throw new Error('no projects collection')
    expect(entryDescription(projects, { title: 'Hello', body: { doc: BODY } })).toBe(DESCRIPTION)
    expect(entryDescription(projects, { title: 'Hello', body: null })).toBeNull()
  })
})

describe('jsonLd', () => {
  it('describes a LocalBusiness and escapes "<" in its values', async () => {
    await setSite(
      { en: { name: 'Example Co.' } },
      {
        org_type: 'LocalBusiness',
        org: {
          name: 'Acme </script><script>alert(1)</script>',
          street: '1 Main St',
          locality: 'Springfield',
          postal_code: '12345',
          country: 'US',
          phone: '+1 555 0100',
          email: '',
          lat: 10.5,
          lng: 106.7,
          opening_hours: [{ dayOfWeek: 'Monday', opens: '08:00', closes: '17:00' }],
          same_as: ['https://social.example/acme'],
        },
      },
    )

    const html = (await main.render('/services')).html
    expect(html).toContain('"name":"Acme \\u003c/script>\\u003cscript>alert(1)\\u003c/script>"')
    expect(html).not.toContain('</script><script>alert')
    expect(ofType(html, 'LocalBusiness')).toEqual({
      '@context': 'https://schema.org',
      '@type': 'LocalBusiness',
      name: 'Acme </script><script>alert(1)</script>',
      url: 'https://example.test/',
      telephone: '+1 555 0100',
      sameAs: ['https://social.example/acme'],
      address: {
        '@type': 'PostalAddress',
        streetAddress: '1 Main St',
        addressLocality: 'Springfield',
        postalCode: '12345',
        addressCountry: 'US',
      },
      geo: { '@type': 'GeoCoordinates', latitude: 10.5, longitude: 106.7 },
      openingHoursSpecification: [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: 'Monday',
          opens: '08:00',
          closes: '17:00',
        },
      ],
    })
  })

  it('describes an Organization named after the site by default', async () => {
    await setSite({ en: { name: 'Example Co.' } }, { org: { street: '1 Main St', lat: 10.5 } })
    expect(ofType((await main.render('/services')).html, 'Organization')).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'Example Co.',
      url: 'https://example.test/',
    })
  })

  it('describes the WebSite with a SearchAction only when a search route exists', async () => {
    await setSite({ en: { name: 'Example Co.' } })
    expect(ofType((await main.render('/services')).html, 'WebSite')).toEqual({
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'Example Co.',
      url: 'https://example.test/',
      potentialAction: {
        '@type': 'SearchAction',
        target: {
          '@type': 'EntryPoint',
          urlTemplate: 'https://example.test/search?q={search_term_string}',
        },
        'query-input': 'required name=search_term_string',
      },
    })
    const vi = ofType((await main.render('/vi/dich-vu')).html, 'WebSite')
    expect(JSON.stringify(vi)).toContain('https://example.test/vi/search?q={search_term_string}')

    const plain = siteFor(testTheme)
    expect(ofType((await plain.render('/services')).html, 'WebSite')).toEqual({
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'Example Co.',
      url: 'https://example.test/',
    })
  })

  it('describes an entry as an Article, by its schema mapping, and its breadcrumbs', async () => {
    const withLd = siteFor(
      defineTheme({
        ...theme,
        routes: {
          ...theme.routes,
          'projects:item': {
            view: ({ ctx, data }) => {
              const entry = data.entry as EntryView
              return (
                <article>
                  {ctx.jsonLd.article(ctx, entry)}
                  {ctx.jsonLd.fromSchema(ctx, entry)}
                  {ctx.jsonLd.breadcrumbs(ctx, [
                    { name: 'Home', url: ctx.url('home') },
                    { name: '', url: '/skipped' },
                    { name: 'Projects', url: ctx.url('projects:list') },
                  ])}
                </article>
              )
            },
          },
        },
      }),
    )
    await project({
      en: { title: 'Hello', body: { doc: paragraphs('A kitchen <for> a café.') }, seo: {} },
    })
    const view = await new DataLoader(repo, main.config, () => false, HOST).get('projects', {
      slug: 'hello',
    })

    const html = (await withLd.render('/projects/hello')).html
    expect(ofType(html, 'Article')).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Article',
      headline: 'Hello',
      datePublished: view?.publishedAt,
      dateModified: view?.updatedAt,
      url: 'https://example.test/projects/hello',
    })
    expect(ofType(html, 'CreativeWork')).toEqual({
      '@context': 'https://schema.org',
      '@type': 'CreativeWork',
      name: 'Hello',
      abstract: 'A kitchen <for> a café.',
      url: 'https://example.test/projects/hello',
    })
    expect(html).toContain('"abstract":"A kitchen \\u003cfor> a café."')
    expect(ofType(html, 'BreadcrumbList')).toEqual({
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://example.test/' },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Projects',
          item: 'https://example.test/projects',
        },
      ],
    })
  })
})

describe('collection schema mapping', () => {
  const withSchema = (schema: { type: string; map: Record<string, string> }) =>
    resolveConfig({
      site: { url: 'https://example.test', name: 'S' },
      locales: { default: 'en', available: ['en'] },
      collections: [defineCollection('events', { fields: { name: text() }, schema })],
    })

  it('carries the mapping onto the resolved collection', () => {
    const config = withSchema({ type: 'Event', map: { name: 'name' } })
    expect(config.collections.get('events')?.schema).toEqual({
      type: 'Event',
      map: { name: 'name' },
    })
    expect(main.config.collections.get('categories')?.schema).toBeNull()
  })

  it('rejects a mapping to an unknown field or without a type', () => {
    expect(() => withSchema({ type: 'Event', map: { startDate: 'starts' } })).toThrow(ConfigError)
    expect(() => withSchema({ type: 'Event', map: { startDate: 'starts' } })).toThrow(
      'events.schema: "startDate" maps to unknown field "starts"',
    )
    expect(() => withSchema({ type: '', map: {} })).toThrow(ConfigError)
  })
})
