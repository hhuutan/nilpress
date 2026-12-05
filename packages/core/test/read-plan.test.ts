import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context } from 'hono'
import { html } from 'hono/html'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineCollection, defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { relationTargetsRead, runRead } from '../src/content/repo-read'
import { type ResolvedCollection, resolveConfig } from '../src/content/resolve'
import type { Row } from '../src/content/rows'
import type { EntryView } from '../src/content/types'
import { image, relation, text } from '../src/fields/builders'
import { usageStatements } from '../src/media/usage'
import { extendTheme } from '../src/site/extend-theme'
import { DataLoader } from '../src/site/loader'
import {
  discoverReads,
  discoverTargets,
  type PageReads,
  planPageReads,
  runPagePlan,
} from '../src/site/read-plan'
import { buildRouteTable, matchRoute } from '../src/site/router'
import {
  createRenderContext,
  type MediaRef,
  type ThemeRoute,
  themeRouteData,
} from '../src/site/theme'
import { countDb } from './helpers/count-db'
import { countedEnv } from './helpers/count-env'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const SITE = 'https://example.test'
const db = env.DB

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
/** Every collection and singleton in preview. */
const PREVIEW_ALL = ['projects', 'categories', 'contact-info', 'site', 'theme']
  .map((name) => `${name}.update`)
  .join(',')
const isRef = (v: unknown): v is MediaRef => typeof v === 'object' && v !== null && 'url' in v

/**
 * The test theme with theme options, a home page and an item page whose `load` reads like the
 * starter theme's (a singleton, a featured list, the item's related entries), a list page of
 * two per page and a search page.
 */
const theme = extendTheme(testTheme, {
  options: {
    tagline: text({ localized: true, default: 'Built to last' }),
    logo: image(),
  },
  routes: {
    home: {
      load: async (q) => {
        const contact = await q.singleton('contact-info')
        const { items } = await q.list('projects', {
          where: { featured: true },
          limit: 3,
          count: false,
        })
        return { contact, featured: items }
      },
      view: ({ ctx, data }) => {
        const contact = data.contact as EntryView | null
        const logo = ctx.options.logo
        return html`<section class="home">
          <p class="tagline">${str(ctx.options.tagline)}</p>
          ${isRef(logo) ? ctx.img(logo, { sizes: '10rem' }) : ''}
          <p class="phone">${str(contact?.fields.phone)}</p>
          <ul>
            ${(data.featured as EntryView[]).map((p) => {
              const cover = p.fields.cover
              return html`<li>
                <a href="${ctx.url('projects:item', { slug: str(p.fields.slug) })}"
                  >${str(p.fields.title)}</a
                >${isRef(cover) ? ctx.img(cover, { sizes: '50vw' }) : ''}
              </li>`
            })}
          </ul>
        </section>`
      },
    },
    'projects:item': {
      load: async (q, ctx) => {
        const contact = await q.singleton('contact-info')
        const entry = ctx.entry
        const categoryId = entry?.fields.category
        const tagIds = Array.isArray(entry?.fields.tags) ? (entry.fields.tags as string[]) : []
        const [category, tags] = await Promise.all([
          typeof categoryId === 'string' ? q.get('categories', { id: categoryId }) : null,
          tagIds.length > 0 ? q.getMany('categories', tagIds) : [],
        ])
        return { contact, category, tags }
      },
      view: ({ ctx, data }) => {
        const entry = data.entry as EntryView
        const category = data.category as EntryView | null
        const cover = entry.fields.cover
        return html`<article>
          <h1>${str(entry.fields.title)}</h1>
          ${category === null ? '' : html`<p class="category">${str(category.fields.name)}</p>`}
          <ul class="tags">
            ${(data.tags as EntryView[]).map((t) => html`<li>${str(t.fields.name)}</li>`)}
          </ul>
          ${isRef(cover) ? ctx.img(cover, { sizes: '100vw', priority: true }) : ''}
          <div class="body">${ctx.richText(entry.fields.body)}</div>
          <p class="phone">${str((data.contact as EntryView | null)?.fields.phone)}</p>
        </article>`
      },
    },
    'projects:list': { perPage: 2 },
    search: {
      path: { en: '/search', vi: '/tim-kiem' },
      view: ({ ctx, data }) => html`<section class="search">
        <h1>${str(data.q)}</h1>
        <ul>
          ${(data.results as (EntryView & { url: string })[]).map(
            (r) => html`<li><a href="${r.url}">${str(r.fields.title)}</a></li>`,
          )}
        </ul>
        <p>${ctx.locale}</p>
      </section>`,
    },
  },
})

/**
 * The test fixture with categories that fall back to the default locale, and projects with a
 * localized single relation (`lead`) and related projects (`related`), which the test theme
 * does not show: the reads of the relation targets cover every kind of relation field. As in
 * the starter, `related` follows `category`.
 */
const collections = (testConfig.collections ?? []).map((c) => {
  if (c.name === 'categories') return defineCollection('categories', { ...c, fallback: 'default' })
  if (c.name !== 'projects') return c
  const { tags, cover, ...first } = c.fields
  if (tags === undefined || cover === undefined) throw new Error('the fixture changed')
  return defineCollection('projects', {
    ...c,
    fields: {
      ...first,
      related: relation('projects', { many: true }),
      tags,
      cover,
      lead: relation('categories', { localized: true }),
    },
  })
})

const input = defineConfig({
  ...testConfig,
  collections,
  locales: { default: 'en', available: ['en', 'vi', 'fr'] },
  theme,
})
const config = resolveConfig(input)
const table = buildRouteTable(config, themeRouteData(theme))
const HOST = 'example.test'

let clock = Date.parse('2026-11-28T00:00:00.000Z')
const now = () => new Date(++clock).toISOString()

/** Media with fixed ids, so the HTML is the same on every run. */
const MEDIA = ['cover0000001', 'cover0000002', 'cover0000003', 'inline000001', 'logo00000001']

async function insertImage(id: string, alt: string): Promise<void> {
  const at = now()
  await db
    .prepare(
      'INSERT INTO np_media (id, kind, mime, filename, size, width, height, variants, ' +
        "file_key, alt, search, created_by, created_at, updated_at) VALUES (?, 'image', " +
        "'image/webp', 'x.webp', 10, 800, 600, ?, NULL, ?, 'x', NULL, ?, ?)",
    )
    .bind(
      id,
      JSON.stringify([
        { width: 400, height: 300, key: `media/${id}/w400.webp`, size: 5, mime: 'image/webp' },
        { width: 800, height: 600, key: `media/${id}/w800.webp`, size: 10, mime: 'image/webp' },
      ]),
      JSON.stringify({ en: `${alt} (en)`, vi: `${alt} (vi)` }),
      at,
      at,
    )
    .run()
}

const doc = (s: string, mediaId?: string) => ({
  doc: {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: s }] },
      ...(mediaId === undefined ? [] : [{ type: 'image', mediaId }]),
    ],
  },
})

/** Entry ids are random: the HTML names them by their order of creation instead. */
const ids: string[] = []

/**
 * Site settings, theme options and contact details in two locales, three categories and seven
 * projects: three featured, some with an English-only body, one hidden from search engines in
 * Vietnamese, all with a category and two tags, the first three with a cover. The first has a
 * lead category in English; the last a lead category in each of its locales and every other
 * project as related projects. The second has a draft: another title, category and tags.
 */
async function seed(): Promise<void> {
  await resetContent(db, config)
  for (const [i, id] of MEDIA.entries()) await insertImage(id, `Image ${i}`)
  const repo = new ContentRepo(db, config, {
    now,
    extraStatements: (w) => usageStatements(db, config, w.event, w.live, w.draft),
  })
  const publish = async (collection: string, id: string) =>
    repo.publish(collection, id, 'all', null)

  const singleton = async (name: string, input: Parameters<ContentRepo['update']>[2]) => {
    await repo.update(name, '_', input, null)
    await publish(name, '_')
  }
  await singleton('site', {
    data: { share_image: MEDIA[0], org: { name: 'Example Co.', phone: '+1 555 0100' } },
    locales: { en: { name: 'Example Co.' }, vi: { name: 'Công ty Ví Dụ' } },
  })
  await singleton('theme', { data: { logo: MEDIA[4] }, locales: { vi: { tagline: 'Bền vững' } } })
  await singleton('contact-info', {
    data: { phone: '+1 555 0199' },
    locales: { en: { address: '1 Example Street' } },
  })

  const categories: string[] = []
  for (const name of ['Kitchens', 'Bathrooms', 'Gardens']) {
    const cat = await repo.create(
      'categories',
      {
        locales: {
          en: { name, slug: name.toLowerCase() },
          vi: { name: `${name} (vi)`, slug: `${name.toLowerCase()}-vi` },
        },
      },
      null,
    )
    categories.push(cat.id)
    ids.push(cat.id)
  }
  for (let i = 0; i < 7; i++) {
    const created = await repo.create(
      'projects',
      {
        data: {
          featured: i < 3,
          category: categories[i % 3],
          tags: [categories[(i + 1) % 3], categories[(i + 2) % 3]],
          ...(i < 3 ? { cover: MEDIA[i] } : {}),
          ...(i === 6 ? { related: ids.slice(3) } : {}),
        },
        locales: {
          en: {
            title: `Oak project ${i}`,
            slug: `oak-project-${i}`,
            body: doc(`Body ${i}`, i === 0 ? MEDIA[3] : undefined),
            ...(i === 0 || i === 6 ? { lead: categories[1] } : {}),
          },
          ...(i % 2 === 0
            ? {
                vi: {
                  title: `Dự án gỗ sồi ${i}`,
                  slug: `du-an-${i}`,
                  body: doc(`Nội dung ${i}`),
                  ...(i === 2 ? { seo: { noindex: true } } : {}),
                  ...(i === 6 ? { lead: categories[2] } : {}),
                },
              }
            : {}),
          ...(i === 0 ? { fr: { title: 'Projet en chêne 0', slug: 'projet-0' } } : {}),
        },
      },
      null,
    )
    await publish('projects', created.id)
    ids.push(created.id)
  }
  await repo.update(
    'projects',
    ids[4] as string,
    {
      data: { category: categories[2], tags: [categories[0]] },
      locales: { en: { title: 'Oak project 1 (draft)' } },
    },
    null,
  )
}

/** The principal of header `x-test-perms` (a comma-separated permission list), or anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  return { kind: 'user', id: 'user-1', permissions: new Set(header.split(',').filter(Boolean)) }
}

let app: ReturnType<typeof createApp>

/** No edge cache: every request renders. */
const noCache = {
  match: async () => undefined,
  put: async () => {},
  delete: async () => false,
} as unknown as Cache

/** The HTML of `path`, with entry ids replaced by `{id:N}` (N in order of creation). */
async function page(
  path: string,
  bindings: object = env,
  perms?: string,
  target = app,
): Promise<{ status: number; html: string }> {
  const ctx = createExecutionContext()
  const headers: Record<string, string> = perms === undefined ? {} : { 'x-test-perms': perms }
  const res = await target.request(`${SITE}${path}`, { headers }, bindings, ctx)
  const body = await res.text()
  await waitOnExecutionContext(ctx)
  let out = body
  for (const [n, id] of ids.entries()) out = out.replaceAll(id, `{id:${n}}`)
  return { status: res.status, html: out }
}

beforeAll(async () => {
  await seed()
  app = createApp(input, {
    now,
    cache: noCache,
    resolvePrincipal: async (c) => principalFromHeader(c),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** The plan of the live page at `path`, without the reads of its `load`. */
function planFor(path: string) {
  const match = matchRoute(table, config, path)
  if (match === null) throw new Error(`No route matches ${path}`)
  return planPageReads({
    config,
    precomputed: app.precomputed,
    match,
    locale: match.locale,
    draftFor: () => false,
    query: {},
  })
}

/** What a loader seeded with `reads` serves without D1, its media aside. */
function served(reads: PageReads) {
  const sorted = <T>(map: Map<string, T>) =>
    [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return {
    views: sorted(reads.views),
    related: sorted(reads.related),
    lists: sorted(reads.lists),
    liveLocaleRows: sorted(reads.liveLocaleRows).map(([key, rows]) => [key, [...rows]]),
    redirect: reads.redirect,
  }
}

/** The media rows of `reads` by media id: the item's id, or `null` when it is gone. */
const mediaOf = (reads: PageReads) =>
  new Map(reads.media.map((row) => [String(row.media_id), row.id ?? null]))

/** The plan of the live page at `path` with the reads of its `load`, under `cfg`. */
async function fullPlanFor(path: string, cfg = config) {
  const match = matchRoute(table, config, path.split('?')[0] as string)
  if (match === null) throw new Error(`No route matches ${path}`)
  const load = theme.routes[match.route.key]?.load
  const ctx = createRenderContext({ config: cfg, table, theme, match, media: new Map() })
  return planPageReads({
    config: cfg,
    precomputed: app.precomputed,
    match,
    locale: match.locale,
    draftFor: () => false,
    query: path.endsWith('?page=2') ? { page: '2' } : path.includes('?q=') ? { q: 'oak' } : {},
    extra: load === undefined ? [] : await discoverReads(load, ctx),
  })
}

type Load = NonNullable<ThemeRoute['load']>

/** The string ids of `value`, a many-relation. */
const idsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []

/** The starter theme's item `load`: the category and the first three related projects. */
const firstRelated: Load = async (q, ctx) => {
  const categoryId = ctx.entry?.fields.category
  const relatedIds = idsOf(ctx.entry?.fields.related)
  const [category, related] = await Promise.all([
    typeof categoryId === 'string' ? q.get('categories', { id: categoryId }) : null,
    relatedIds.length > 0 ? q.getMany('projects', relatedIds.slice(0, 3)) : [],
  ])
  return { category, related }
}

/** An app whose item page shows what `load` returns: a category and related projects. */
function appWith(load: Load): ReturnType<typeof createApp> {
  const withLoad = extendTheme(theme, {
    routes: {
      'projects:item': {
        load,
        view: ({ data }) => html`<article>
          <h1>${str((data.entry as EntryView).fields.title)}</h1>
          <p class="category">${str((data.category as EntryView | null)?.fields.name)}</p>
          <ul>
            ${(data.related as EntryView[]).map((p) => html`<li>${str(p.fields.title)}</li>`)}
          </ul>
        </article>`,
      },
    },
  })
  return createApp(
    { ...input, theme: withLoad },
    { now, cache: noCache, resolvePrincipal: async (c) => principalFromHeader(c) },
  )
}

/** `inner` counted, keeping the SQL and rows of each statement of each batch. */
function keptBatches(inner: D1Database) {
  const counted = countDb(inner)
  const batches: { sql: string; rows: Row[] }[][] = []
  const db = new Proxy(counted.db, {
    get(target, prop) {
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          const results = await target.batch<Row>(stmts)
          batches.push(
            stmts.map((stmt, i) => ({
              sql: (stmt as unknown as { sql: string }).sql,
              rows: results[i]?.results ?? [],
            })),
          )
          return results
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { db, calls: counted.calls, batches: () => batches }
}

/**
 * The item page at `path` from `target`: its HTML, its D1 calls, and the projects its first
 * batch read as relation targets, by order of creation.
 */
async function itemPage(target: ReturnType<typeof createApp>, path: string, perms?: string) {
  const kept = keptBatches(db)
  const got = await page(path, { ...env, DB: kept.db }, perms, target)
  const projects = new Set(ids.slice(3))
  const read = new Set<string>()
  for (const { sql, rows } of kept.batches()[0] ?? []) {
    if (!sql.includes('FROM ids j')) continue
    for (const row of rows) if (projects.has(String(row.id))) read.add(String(row.id))
  }
  return {
    ...got,
    calls: kept.calls(),
    targets: ids.flatMap((id, n) => (read.has(id) ? [n] : [])),
  }
}

/** The relation targets `load` reads on a project's page (`discoverTargets`), by collection. */
async function targetsOf(load: Load, collection = 'projects', cfg = config) {
  const match = matchRoute(table, config, '/projects/oak-project-6')
  if (match === null) throw new Error('no item route')
  const ctx = createRenderContext({ config: cfg, table, theme, match, media: new Map() })
  const limits = await discoverTargets(load, ctx, cfg, collection)
  return limits === null ? null : Object.fromEntries(limits)
}

describe('read plan', () => {
  it('a published item page is one batch', async () => {
    const counted = countDb(db)
    const reads = await runPagePlan(counted.db, planFor('/projects/oak-project-0'))
    expect(counted.log().map((call) => call.method)).toEqual(['batch'])
    // The entry, its live slug and noindex in every locale, its relation targets and the media
    // they use.
    expect(reads.liveLocaleRows.size).toBe(1)
    const [view] = reads.views.values()
    if (view == null) throw new Error('no entry read')
    const targets = [view.fields.category, ...(view.fields.tags as string[])] as string[]
    for (const id of targets) {
      expect(reads.related.get(`categories\nlive\nen\nid:${id}`)?.id).toBe(id)
    }
    expect(mediaOf(reads).get('cover0000001')).toBe('cover0000001')
    expect(mediaOf(reads).get('inline000001')).toBe('inline000001')
  })

  it('seeded reads hit no database', async () => {
    const reads = await runPagePlan(db, planFor('/projects/oak-project-0'))
    const counted = countDb(db)
    const loader = new DataLoader(new ContentRepo(counted.db, config), config, () => false, HOST)
    loader.seed(reads)
    const view = await loader.get('projects', { slug: 'oak-project-0' })
    expect(view?.fields.title).toBe('Oak project 0')
    expect(counted.calls()).toBe(0)
    expect(loader.tags()).toEqual([`${HOST}:e:projects:${view?.id}`])

    // Its relation targets, its live slug and noindex in every locale, the settings and their
    // media.
    const ids = view?.fields.tags as string[]
    const tags = await loader.getMany('categories', ids)
    expect(tags.map((t) => t.fields.name)).toEqual(['Bathrooms', 'Gardens'])
    await loader.get('categories', { id: view?.fields.category as string })
    expect([...(await loader.liveLocaleRows('projects', view?.id as string)).keys()]).toEqual([
      'en',
      'vi',
      'fr',
    ])
    expect((await loader.singleton('site'))?.fields.name).toBe('Example Co.')
    expect(isRef(view?.fields.cover)).toBe(true)
    expect(counted.calls()).toBe(0)

    // A read the plan did not make goes to D1: the entry, then its cover.
    await loader.get('projects', { slug: 'oak-project-1' })
    expect(counted.calls()).toBe(2)
  })

  it("finds the reads a route's load makes up front", async () => {
    const match = matchRoute(table, config, '/')
    if (match === null) throw new Error('no home route')
    const ctx = createRenderContext({ config, table, theme, match, media: new Map() })
    const load = theme.routes.home?.load
    if (load === undefined) throw new Error('no home load')
    expect(await discoverReads(load, ctx)).toEqual([
      { kind: 'singleton', name: 'contact-info' },
      {
        kind: 'list',
        collection: 'projects',
        query: { where: { featured: true }, limit: 3, count: false },
      },
    ])
  })

  it('a page and its load read in one batch', async () => {
    const counted = countedEnv(env)
    for (const path of [
      '/',
      '/vi',
      '/projects/oak-project-0',
      '/projects?page=2',
      '/search?q=oak',
    ]) {
      counted.reset()
      expect((await page(path, counted.env)).status).toBe(200)
      expect(counted.d1(), path).toBe(1)
    }
    counted.reset()
    expect((await page('/no-such-page', counted.env)).status).toBe(404)
    expect(counted.d1()).toBe(1)
  })

  /**
   * The fixtures were rendered by the two-round reads (round 2: the relation targets and the
   * media), before pages read in one batch: a published item, an item and a home page in a
   * locale whose categories, settings and options fall back to the default one, and a draft
   * preview, which still reads in two rounds.
   */
  it('one batch renders the item, draft preview and fallback locale byte-for-byte as two rounds did', async () => {
    const counted = countedEnv(env)
    const pages: [string, string, number, string?][] = [
      ['item', '/projects/oak-project-0', 1],
      ['item-related', '/projects/oak-project-6', 1],
      ['item-vi', '/vi/du-an/du-an-2', 1],
      ['item-fr', '/fr/projects/projet-0', 1],
      ['home-fr', '/fr', 1],
      ['list-2', '/projects?page=2', 1],
      ['item-preview', '/projects/oak-project-1?preview=1', 2, 'projects.update'],
      ['item-preview-all', '/projects/oak-project-0?preview=1', 2, PREVIEW_ALL],
    ]
    for (const [name, path, batches, perms] of pages) {
      counted.reset()
      const got = await page(path, counted.env, perms)
      expect(got.status, path).toBe(200)
      await expect(got.html).toMatchFileSnapshot(`./fixtures/read-plan/${name}.html`)
      expect(counted.d1(), path).toBe(batches)
    }
  })

  it('one batch reads what two rounds read, relation targets cut alike', async () => {
    const paths = [
      '/projects/oak-project-0',
      '/projects/oak-project-6',
      '/vi/du-an/du-an-6',
      '/fr/projects/projet-0',
      '/vi/du-an/du-an-2',
      '/projects/no-such-project',
      '/',
      '/fr',
      '/projects?page=2',
      '/search?q=oak',
    ]
    // 150 is past the 100 distinct ids a collection's targets are cut to.
    for (const relationsPerPage of [1, 2, 3, 4, 5, 8, config.limits.relationsPerPage, 150]) {
      const cfg = { ...config, limits: { ...config.limits, relationsPerPage } }
      for (const path of paths) {
        const plan = await fullPlanFor(path, cfg)
        const counted = countDb(db)
        const one = await runPagePlan(counted.db, plan)
        expect(counted.calls(), path).toBe(1)
        const two = await runPagePlan(db, { ...plan, rounds: 2 })
        const at = `${path} at ${relationsPerPage}`
        expect(served(one), at).toEqual(served(two))
        // Every media item two rounds read is read, found or gone alike.
        const media = mediaOf(one)
        for (const [id, found] of mediaOf(two)) expect(media.get(id), `${at}: ${id}`).toBe(found)
        // The relation targets read are exactly those two rounds read, none more (an id in two
        // fields is read twice).
        const match = matchRoute(table, config, path)
        if (match?.route.kind !== 'item') continue
        const ctx = {
          db,
          locales: cfg.locales,
          collection: (name: string) => cfg.collections.get(name) as ResolvedCollection,
        }
        for (const to of ['categories', 'projects']) {
          const ref = { slug: match.params.slug ?? '' }
          const read = relationTargetsRead(ctx, 'projects', ref, match.locale, to, relationsPerPage)
          const { views } = await runRead(db, read)
          const prefix = `${to}\nlive\n${match.locale}\n`
          const expected = [...two.related].flatMap(([key, view]) =>
            key.startsWith(prefix) && view !== null ? [view.id] : [],
          )
          const got = [...new Set(views.map((view) => view.id))]
          expect(got.sort(), `${at}: ${to}`).toEqual(expected.sort())
        }
      }
    }
  })

  it('the HTML is unchanged', async () => {
    const pages: [string, string, number][] = [
      ['home', '/', 200],
      ['home-vi', '/vi', 200],
      ['home-fr', '/fr', 200],
      ['item', '/projects/oak-project-0', 200],
      ['item-vi', '/vi/du-an/du-an-2', 200],
      ['list-2', '/projects?page=2', 200],
      ['search-oak', '/search?q=oak', 200],
      ['not-found', '/no-such-page', 404],
    ]
    for (const [name, path, status] of pages) {
      const got = await page(path)
      expect(got.status, path).toBe(status)
      await expect(got.html).toMatchFileSnapshot(`./fixtures/read-plan/${name}.html`)
    }
  })
  /**
   * Project 6 relates to six projects (made 3 to 8); a page that shows the first three reads
   * those three in its one batch, with its category. The fixture is the page as it rendered
   * when every related project was read.
   */
  it('an item whose theme reads 3 related entries plans 3 targets, not relationsPerPage', async () => {
    expect(config.limits.relationsPerPage).toBeGreaterThan(6)
    const got = await itemPage(appWith(firstRelated), '/projects/oak-project-6')
    expect(got.status).toBe(200)
    await expect(got.html).toMatchFileSnapshot('./fixtures/read-plan/item-first-related.html')
    expect(got.targets).toEqual([3, 4, 5])
    expect(got.calls).toBe(1)
  })

  /**
   * Relation fields in order: `category`, `related` (20 places), `tags` (20), `lead`. A field
   * read at its first `n` places needs the places of the fields before it and those `n`.
   */
  it('plans the relation targets a load reads, in field order', async () => {
    const R = config.limits.relationsPerPage
    expect(R).toBe(20)
    expect(await targetsOf(firstRelated)).toEqual({ categories: 1, projects: 4 })
    // The test theme's own: the category and every tag (past `related`, so all of them).
    const own = theme.routes['projects:item']?.load as Load
    expect(await targetsOf(own)).toEqual({ categories: R, projects: 0 })
    // Every related project: as many as before.
    const all: Load = async (q, ctx) => ({
      related: await q.getMany('projects', idsOf(ctx.entry?.fields.related)),
    })
    expect(await targetsOf(all)).toEqual({ categories: 0, projects: R })
    const first: Load = async (q, ctx) => ({
      related: await q.getMany('projects', idsOf(ctx.entry?.fields.related).slice(0, 1)),
    })
    expect(await targetsOf(first)).toEqual({ categories: 0, projects: 2 })
    // A single relation after two many-relations.
    const lead: Load = async (q, ctx) => {
      const id = ctx.entry?.fields.lead
      return { lead: typeof id === 'string' ? await q.get('categories', { id }) : null }
    }
    expect(await targetsOf(lead)).toEqual({ categories: R, projects: 0 })
    // Under a smaller limit, the cut follows it.
    const cfg = { ...config, limits: { ...config.limits, relationsPerPage: 3 } }
    expect(await targetsOf(firstRelated, 'projects', cfg)).toEqual({ categories: 1, projects: 3 })
  })

  it('falls back to relationsPerPage targets when it cannot tell what a load reads', async () => {
    const related = (ctx: Parameters<Load>[1]) => idsOf(ctx.entry?.fields.related)
    const loads: [string, Load][] = [
      [
        'throws',
        async (q, ctx) => {
          await q.getMany('projects', related(ctx).slice(0, 3))
          throw new Error('no')
        },
      ],
      ['reads no target', async (q) => ({ contact: await q.singleton('contact-info') })],
      [
        'reads places past the first',
        async (q, ctx) => ({ related: await q.getMany('projects', related(ctx).slice(1, 4)) }),
      ],
      [
        'sorts the ids',
        async (q, ctx) => ({
          related: await q.getMany('projects', [...related(ctx)].sort().slice(0, 3)),
        }),
      ],
      [
        'reads the last ids',
        async (q, ctx) => ({ related: await q.getMany('projects', related(ctx).slice(-3)) }),
      ],
      [
        'reads an id the entry does not hold',
        async (q, ctx) => ({
          related: await q.getMany('projects', [...related(ctx).slice(0, 3), ids[9] as string]),
        }),
      ],
      [
        'reads an id in another collection',
        async (q, ctx) => ({ related: await q.getMany('categories', related(ctx).slice(0, 3)) }),
      ],
      [
        'lists the ids',
        async (q, ctx) => ({
          related: (await q.list('projects', { ids: related(ctx).slice(0, 3) })).items,
        }),
      ],
      [
        'reads a field that is not a relation',
        async (q, ctx) => ({
          related: await q.getMany(
            'projects',
            related(ctx).slice(0, ctx.entry?.fields.featured === true ? 6 : 3),
          ),
        }),
      ],
      [
        'lists the fields',
        async (q, ctx) => ({
          keys: Object.keys(ctx.entry?.fields ?? {}),
          related: await q.getMany('projects', related(ctx).slice(0, 3)),
        }),
      ],
      [
        'reads the theme options',
        async (q, ctx) => ({
          related: await q.getMany('projects', related(ctx).slice(0, ctx.options.n === 6 ? 6 : 3)),
        }),
      ],
      [
        'reads the site settings',
        async (q, ctx) => ({
          site: ctx.site,
          related: await q.getMany('projects', related(ctx).slice(0, 3)),
        }),
      ],
      [
        'reads the alternates',
        async (q, ctx) => ({
          related: await q.getMany(
            'projects',
            related(ctx).slice(0, Object.keys(ctx.alternates).length > 1 ? 6 : 3),
          ),
        }),
      ],
    ]
    for (const [name, load] of loads) expect(await targetsOf(load), name).toBeNull()
    // A collection without relation fields: nothing to plan.
    expect(await targetsOf(firstRelated, 'categories')).toBeNull()

    // On the page, every related project is read again, in the one batch.
    const options: Load = async (q, ctx) => {
      if (ctx.options.related === false) return { category: null, related: [] }
      return firstRelated(q, ctx)
    }
    const got = await itemPage(appWith(options), '/projects/oak-project-6')
    expect(got.targets).toEqual([3, 4, 5, 6, 7, 8])
    expect(got.calls).toBe(1)
    await expect(got.html).toMatchFileSnapshot('./fixtures/read-plan/item-first-related.html')
  })

  /**
   * A load can read more targets for real than in discovery in ways discovery cannot see
   * (what another read returns): the targets outside the plan are read with a query of their
   * own, and the page is the same as when every target was read.
   */
  it('a target outside the plan is read with a query of its own, the page unchanged', async () => {
    const more: Load = async (q, ctx) => {
      // `null` in discovery, the contact details for real.
      const contact = await q.singleton('contact-info')
      const categoryId = ctx.entry?.fields.category
      const relatedIds = idsOf(ctx.entry?.fields.related)
      return {
        category:
          typeof categoryId === 'string' ? await q.get('categories', { id: categoryId }) : null,
        related: await q.getMany('projects', relatedIds.slice(0, contact === null ? 3 : 5)),
      }
    }
    const got = await itemPage(appWith(more), '/projects/oak-project-6')
    expect(got.targets).toEqual([3, 4, 5])
    expect(got.calls).toBe(2)
    // The same load, every target read (it reads the options, so it falls back).
    const all: Load = async (q, ctx) => (ctx.options.related === false ? {} : more(q, ctx))
    const expected = await itemPage(appWith(all), '/projects/oak-project-6')
    expect(expected.targets).toEqual([3, 4, 5, 6, 7, 8])
    expect(expected.calls).toBe(1)
    expect(got.html).toBe(expected.html)
    expect(got.html).toContain('Oak project 4')
  })

  it('a preview reads the planned targets in its second round, the page unchanged', async () => {
    const options: Load = async (q, ctx) =>
      ctx.options.related === false ? {} : firstRelated(q, ctx)
    const path = '/projects/oak-project-6?preview=1'
    const planned = await itemPage(appWith(firstRelated), path, PREVIEW_ALL)
    const all = await itemPage(appWith(options), path, PREVIEW_ALL)
    expect(planned.calls).toBe(2)
    expect(all.calls).toBe(2)
    expect(planned.html).toBe(all.html)
    expect(planned.html).toContain('Oak project 2')
  })

  it('one batch and two rounds cut the targets a load reads alike', async () => {
    const loads: Load[] = [
      firstRelated,
      theme.routes['projects:item']?.load as Load,
      async (q, ctx) => {
        const id = ctx.entry?.fields.lead
        return { lead: typeof id === 'string' ? await q.get('categories', { id }) : null }
      },
    ]
    const paths = ['/projects/oak-project-0', '/projects/oak-project-6', '/vi/du-an/du-an-6']
    for (const relationsPerPage of [1, 2, 3, 5, config.limits.relationsPerPage]) {
      const cfg = { ...config, limits: { ...config.limits, relationsPerPage } }
      for (const load of loads) {
        const targetLimits = await targetsOf(load, 'projects', cfg)
        expect(targetLimits).not.toBeNull()
        for (const path of paths) {
          const plan = {
            ...(await fullPlanFor(path, cfg)),
            targetLimits: new Map(Object.entries(targetLimits ?? {})),
          }
          const counted = countDb(db)
          const one = await runPagePlan(counted.db, plan)
          expect(counted.calls(), path).toBe(1)
          const two = await runPagePlan(db, { ...plan, rounds: 2 })
          expect(served(one), `${path} at ${relationsPerPage}`).toEqual(served(two))
        }
      }
    }
  })
})

describe('a media item gone from the library', () => {
  /**
   * An entry can still name an item that is gone, with its usage row: a forced delete removes
   * the row, and the entry's next save writes it again. The page's batch reads the id as looked
   * up (null columns), so rendering the card makes no D1 call of its own. (Project 1's cover is
   * used by nothing else the page reads.)
   */
  it('a list or search page showing an entry that uses it reads in one batch', async () => {
    await db.prepare('DELETE FROM np_media WHERE id = ?').bind(MEDIA[1]).run()
    try {
      const counted = countedEnv(env)
      let shown = 0
      for (const path of [1, 2, 3, 4].map((n) => `/projects?page=${n}`).concat('/search?q=oak')) {
        counted.reset()
        const { status, html } = await page(path, counted.env)
        expect(status, path).toBe(200)
        expect(counted.d1(), path).toBe(1)
        if (html.includes('>Oak project 1<')) shown++
      }
      // On its list page and in the search results.
      expect(shown).toBe(2)
    } finally {
      await insertImage(MEDIA[1] as string, 'Image 1')
    }
  })
})
