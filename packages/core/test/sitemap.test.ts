import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { type ResolvedConfig, resolveConfig } from '../src/content/resolve'
import { type AlternateRow, PathIndex } from '../src/site/paths'
import { buildRouteTable } from '../src/site/router'
import { collectionSitemap, parseCollectionSitemap, sitemapIndex } from '../src/site/sitemap'
import { themeRouteData } from '../src/site/theme'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const config = {
  site: { origin: 'https://www.example.com' },
  // The default locale is not the first one: x-default follows the default, links follow this order.
  locales: { default: 'en', available: ['vi', 'en', 'fr'] },
  limits: { sitemapChunk: 250 },
} as unknown as ResolvedConfig

/** A path index whose chunk holds `rows` (as `listAlternateRows` reads them), recording the read. */
function index(rows: AlternateRow[]) {
  const reads: unknown[] = []
  const paths = {
    async listAlternateRows(...args: unknown[]) {
      reads.push(args)
      return rows
    },
  } as unknown as PathIndex
  return { paths, reads }
}

/** A row of `path` with its entry's path in each locale (`alt_<i>`, in `available` order). */
const row = (
  path: string,
  alternates: { vi?: string; en?: string; fr?: string },
  updated_at = '2026-11-28T10:00:00.000Z',
) =>
  ({
    path,
    updated_at,
    alt_0: alternates.vi ?? null,
    alt_1: alternates.en ?? null,
    alt_2: alternates.fr ?? null,
  }) satisfies AlternateRow

describe('collectionSitemap', () => {
  it('writes each path once with its lastmod and its alternates in configured order', async () => {
    const { paths, reads } = index([
      row('/a&b', { en: '/a&b', fr: '/fr/a-b', vi: '/vi/a-b' }),
      // Only in English: no alternates.
      row('/solo', { en: '/solo' }, 'not a date'),
      row('/z', { en: '/z' }),
    ])
    const xml = await collectionSitemap(config, paths, {
      collection: 'projects',
      locale: 'en',
      n: 2,
    })
    expect(reads).toEqual([['projects', 'en', { offset: 250, limit: 250 }]])
    const link = (hreflang: string, path: string) =>
      `<xhtml:link rel="alternate" hreflang="${hreflang}" href="https://www.example.com${path}"/>`
    expect(xml).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">' +
        '<url><loc>https://www.example.com/a&amp;b</loc><lastmod>2026-11-28</lastmod>' +
        `${link('vi', '/vi/a-b')}${link('en', '/a&amp;b')}${link('fr', '/fr/a-b')}${link('x-default', '/a&amp;b')}</url>\n` +
        '<url><loc>https://www.example.com/solo</loc></url>\n' +
        '<url><loc>https://www.example.com/z</loc><lastmod>2026-11-28</lastmod></url>' +
        '</urlset>\n',
    )
  })

  it('leaves out x-default when the default locale has no path', async () => {
    const { paths } = index([row('/vi/x', { fr: '/fr/x', vi: '/vi/x' })])
    const xml = await collectionSitemap(config, paths, {
      collection: 'projects',
      locale: 'vi',
      n: 1,
    })
    expect(xml).toContain(
      '<loc>https://www.example.com/vi/x</loc><lastmod>2026-11-28</lastmod>' +
        '<xhtml:link rel="alternate" hreflang="vi" href="https://www.example.com/vi/x"/>' +
        '<xhtml:link rel="alternate" hreflang="fr" href="https://www.example.com/fr/x"/></url>',
    )
  })

  it('is null past the last chunk, and an empty urlset for chunk 1', async () => {
    const { paths } = index([])
    expect(
      await collectionSitemap(config, paths, { collection: 'projects', locale: 'en', n: 2 }),
    ).toBeNull()
    expect(
      await collectionSitemap(config, paths, { collection: 'projects', locale: 'en', n: 1 }),
    ).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"></urlset>')
  })
})

/** Every `<loc>` of a sitemap or a sitemap index. */
const locs = (xml: string) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1] as string)

describe('collection sitemaps on a path index', () => {
  it('every indexable path appears once across the chunks at 250 per chunk', async () => {
    const db = env.DB
    const real = resolveConfig(testConfig)
    expect(real.limits.sitemapChunk).toBe(250)
    await resetContent(db, real)
    // 1,000 entries in en and vi; one in 25 is noindex in en, one in 40 in vi.
    const rows: { id: string; locale: string; path: string; noindex: number }[] = []
    for (let i = 0; i < 1_000; i++) {
      const id = `e${i}`
      rows.push({ id, locale: 'en', path: `/projects/p-${i}`, noindex: i % 25 === 0 ? 1 : 0 })
      rows.push({ id, locale: 'vi', path: `/vi/du-an/p-${i}`, noindex: i % 40 === 0 ? 1 : 0 })
    }
    await db
      .prepare(
        'INSERT INTO np_entry_paths (collection, entry_id, locale, path, noindex, updated_at) ' +
          "SELECT 'projects', value ->> 'id', value ->> 'locale', value ->> 'path', " +
          "value ->> 'noindex', '2026-11-28T00:00:00.000Z' FROM json_each(?)",
      )
      .bind(JSON.stringify(rows))
      .run()
    const indexable = new Set(
      rows.filter((r) => r.noindex === 0).map((r) => `${real.site.origin}${r.path}`),
    )
    const table = buildRouteTable(real, themeRouteData(testTheme))
    const paths = new PathIndex(db, real, table, () => '2026-11-28T00:00:00.000Z')

    const chunks = locs(await sitemapIndex(real, table, paths)).filter((l) =>
      l.includes('/sitemap-projects-'),
    )
    for (const locale of ['en', 'vi']) {
      expect(chunks.filter((l) => l.includes(`-projects-${locale}-`))).toEqual(
        [1, 2, 3, 4].map((n) => `${real.site.origin}/sitemap-projects-${locale}-${n}.xml`),
      )
    }
    const listed: string[] = []
    const xmls = new Map<string, string>()
    for (const chunk of chunks) {
      const ref = parseCollectionSitemap(real, table, new URL(chunk).pathname)
      expect(ref, chunk).not.toBeNull()
      const xml = await collectionSitemap(real, paths, ref as NonNullable<typeof ref>)
      expect(xml, chunk).not.toBeNull()
      const urls = locs(xml as string)
      expect(urls.length, chunk).toBeLessThanOrEqual(250)
      // Each chunk lists its paths in order, as the offsets of the next chunks assume.
      expect(urls, chunk).toEqual([...urls].sort())
      listed.push(...urls)
      xmls.set(chunk, xml as string)
    }
    expect(listed).toHaveLength(indexable.size)
    expect(new Set(listed)).toEqual(indexable)

    // An entry's alternates are its indexable paths: one noindex in vi has no vi alternate.
    const first = xmls.get(`${real.site.origin}/sitemap-projects-en-1.xml`) as string
    const urlOf = (i: number) => {
      const loc = `<loc>${real.site.origin}/projects/p-${i}</loc>`
      return [...first.matchAll(/<url>.*?<\/url>/g)].map((m) => m[0]).find((u) => u.includes(loc))
    }
    const hreflang = (locale: string, path: string) =>
      `hreflang="${locale}" href="${real.site.origin}${path}"`
    const bothIndexable = urlOf(1)
    expect(bothIndexable).toContain(hreflang('en', '/projects/p-1'))
    expect(bothIndexable).toContain(hreflang('vi', '/vi/du-an/p-1'))
    // p-120 is noindex in vi only (120 is a multiple of 40, not of 25): listed, no vi alternate.
    const noindexInVi = urlOf(120)
    expect(noindexInVi).toBeDefined()
    expect(noindexInVi).not.toContain('hreflang="vi"')
  })
})
