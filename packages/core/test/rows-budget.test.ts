import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE, SessionStore } from '../src/auth/sessions'
import { TokenStore } from '../src/auth/tokens'
import { UserStore } from '../src/auth/users'
import { defineCollection, defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import type { EntryView, ListQuery } from '../src/content/types'
import { boolean, images, relation, text } from '../src/fields/builders'
import { defineForm } from '../src/forms/define'
import { usageStatements } from '../src/media/usage'
import { extendTheme } from '../src/site/extend-theme'
import { COLLAPSE_ABOVE, PurgeService } from '../src/site/purge'
import { FREE_LIST_MAX_PAGE } from '../src/site/theme'
import { ENDPOINT_CLASSES, type EndpointClassId } from '../src/system/contract'
import type { JobName } from '../src/system/jobs'
import { RECOUNT_BATCH, readTickState } from '../src/system/jobs'
import { createScheduledHandler } from '../src/system/scheduled'
import { newId } from '../src/util/id'
import { boundedRequests, openRequests, type RowsRequest, rowsReport } from './helpers/bounded'
import { countedEnv } from './helpers/count-env'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

/**
 * The D1 rows each endpoint class that reads lists or counts reads at 1,000 entries in two
 * locales (real D1 `meta.rows_read`, summed over every call of the request, after-response
 * work included) stay within the class's `rowsReadMax`. A query that reads every entry for
 * each row it returns (or every entry at all, where a page would do) fails here.
 */
const SITE = 'https://example.test'
const ENTRIES = 1_000
/** Entries with a draft over their live version, and of those, entries in review. */
const DRAFTED = 30
const IN_REVIEW = 5
/** Entries created and never published. */
const NEVER_PUBLISHED = 10
const SUBMISSIONS = 1_000
const AUDIT_ROWS = 2_000

/**
 * The worst-case item: entry `WORST` has a category, a 12-image gallery and relates to the
 * `relationsPerPage` entries before it, each with a cover of its own, a category, two tags and
 * two related entries.
 */
const WORST = 990
const RELATED = 20

const theme = extendTheme(testTheme, {
  routes: {
    search: { path: '/search', view: () => 'search' },
    // The item page shows its category and the titles of its related projects (one call).
    'projects:item': {
      load: async (q, ctx) => {
        const id = ctx.entry?.fields.category
        const ids = ctx.entry?.fields.related
        return {
          category: typeof id === 'string' ? await q.get('categories', { id }) : null,
          related: Array.isArray(ids) ? await q.getMany('projects', ids as string[]) : [],
        }
      },
      view: ({ data }) =>
        [data.category as EntryView | null, ...(data.related as EntryView[])]
          .map((e) => String(e?.fields.name ?? e?.fields.title ?? ''))
          .join(),
    },
  },
  feed: { collection: 'projects' },
})
/** The test fixture with related projects: a many-relation from projects to projects. */
const collections = (testConfig.collections ?? []).map((c) =>
  c.name === 'projects'
    ? defineCollection('projects', {
        ...c,
        fields: {
          ...c.fields,
          featured: boolean({ filterable: true }),
          related: relation('projects', { many: true }),
          gallery: images({ max: 12 }),
        },
      })
    : c,
)
const input = defineConfig({
  ...testConfig,
  collections,
  theme,
  forms: [
    defineForm('contact', {
      fields: { email: text({ required: true }) },
      statuses: { open: 'Open', done: 'Done' },
    }),
  ],
})
/** The same site with projects falling back to the default locale. */
const fallbackInput = {
  ...input,
  collections: collections.map((c) =>
    c.name === 'projects' ? { ...c, fallback: 'default' as const } : c,
  ),
}
const config = resolveConfig(input)
const db = env.DB

const T0 = Date.parse('2026-11-28T00:00:00.000Z')
let clock = T0
const now = () => new Date(++clock).toISOString()

/**
 * A body of about 4 KB (its JSON just under `limits.richTextBytes` on Free): `s`, then paragraphs
 * of plain words, none of them "oak".
 */
const longDoc = (s: string) => ({
  doc: {
    type: 'doc',
    content: [s, ...Array.from({ length: 17 }, (_, n) => `${PARAGRAPH} (${n})`)].map((text) => ({
      type: 'paragraph',
      content: [{ type: 'text', text }],
    })),
  },
})
const PARAGRAPH =
  'The walls were opened, the wiring was renewed and the floors were laid again in pale ' +
  'stone, with new windows, doors and fittings throughout the rooms of the house'

let session: string
let token: string
let projectIds: string[] = []

/**
 * `ENTRIES` published projects in en and vi (one in ten titled "Oak …", one in fifty featured),
 * each with a category, two tags, a cover of its own and about 4 KB of body per locale;
 * `DRAFTED` of them with a draft, `IN_REVIEW` of those in review; `NEVER_PUBLISHED` drafts; the
 * path index; `SUBMISSIONS` contact form submissions; `AUDIT_ROWS` old audit rows; the site
 * settings.
 */
async function seed(): Promise<void> {
  await resetContent(db, config)
  await new RoleStore(db, now).seedBuiltins()
  const owner = await new UserStore(db, config.auth, now).create({
    email: 'owner@example.test',
    roles: ['owner'],
  })
  session = (await new SessionStore(db, config.auth, now).create(owner.id)).token
  token = (
    await new TokenStore(db, now).create(owner.id, { name: 'CI', permissions: ['projects.read'] })
  ).token
  const repo = new ContentRepo(db, config, {
    now,
    extraStatements: (w) => usageStatements(db, config, w.event, w.live, w.draft),
  })
  const image = async () => {
    const id = newId()
    const at = now()
    await db
      .prepare(
        'INSERT INTO np_media (id, kind, mime, filename, size, width, height, variants, ' +
          "file_key, alt, search, created_by, created_at, updated_at) VALUES (?, 'image', " +
          "'image/webp', 'x.webp', 10, 800, 600, '[]', NULL, '{}', 'x', NULL, ?, ?)",
      )
      .bind(id, at, at)
      .run()
    return id
  }
  // A cover of its own for every entry, as a real site has.
  const covers = Array.from(
    { length: ENTRIES + NEVER_PUBLISHED },
    (_, i) => `c${String(i).padStart(11, '0')}`,
  )
  for (let i = 0; i < covers.length; i += 500) {
    await db
      .prepare(
        'INSERT INTO np_media (id, kind, mime, filename, size, width, height, variants, ' +
          "file_key, alt, search, created_by, created_at, updated_at) SELECT value, 'image', " +
          "'image/webp', 'x.webp', 10, 800, 600, '[]', NULL, '{}', 'x', NULL, ?, ? " +
          'FROM json_each(?)',
      )
      .bind(now(), now(), JSON.stringify(covers.slice(i, i + 500)))
      .run()
  }
  const categories: string[] = []
  for (let i = 0; i < 3; i++) {
    const cat = await repo.create(
      'categories',
      { locales: { en: { name: `Category ${i}`, slug: `category-${i}` } } },
      null,
    )
    categories.push(cat.id)
  }
  projectIds = []
  for (let i = 0; i < ENTRIES + NEVER_PUBLISHED; i++) {
    const title = i % 10 === 0 ? `Oak project ${i}` : `Project ${i}`
    // The worst-case item's related entries each have a cover and two related entries.
    const related = i >= WORST - RELATED && i < WORST
    const created = await repo.create(
      'projects',
      {
        data: {
          featured: i % 50 === 0,
          category: categories[i % 3],
          tags: [categories[(i + 1) % 3], categories[(i + 2) % 3]],
          cover: related ? await image() : covers[i],
          ...(related ? { related: projectIds.slice(i - 2, i) } : {}),
          // The worst-case item keeps its category and has a full gallery; its other relations are
          // related projects: no tags.
          ...(i === WORST
            ? {
                tags: [],
                related: projectIds.slice(WORST - RELATED, WORST),
                gallery: await Promise.all(Array.from({ length: 12 }, image)),
              }
            : {}),
        },
        locales: {
          en: { title, slug: `project-${i}`, body: longDoc(`Body ${i}`) },
          vi: { title: `Du an ${i}`, slug: `vi-project-${i}`, body: longDoc(`Noi dung ${i}`) },
        },
      },
      null,
    )
    if (i < ENTRIES) await repo.publish('projects', created.id, 'all', null)
    projectIds.push(created.id)
  }
  for (let i = 0; i < DRAFTED; i++) {
    const id = projectIds[i * 7] as string
    const doc0 = await repo.getDocument('projects', id)
    await repo.update(
      'projects',
      id,
      { locales: { en: { title: `Changed ${i}` } }, expectedUpdatedAt: doc0?.updatedAt ?? '' },
      null,
    )
    if (i < IN_REVIEW) await repo.requestReview('projects', id, null)
  }
  await repo.update(
    'site',
    '_',
    { locales: { en: { name: 'Example Co.' }, vi: { name: 'Example Co. (vi)' } } },
    null,
  )
  await repo.publish('site', '_', 'all', null)
  // The path index, as publishing through the app fills it.
  await db
    .prepare(
      'INSERT INTO np_entry_paths (collection, entry_id, locale, path, noindex, updated_at) ' +
        "SELECT 'projects', entry_id, locale, CASE locale WHEN 'en' THEN '/projects/' " +
        "ELSE '/vi/du-an/' END || slug, 0, updated_at FROM c_projects_locales",
    )
    .run()
  await db
    .prepare(
      'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ' +
        'INSERT INTO f_contact (id, created_at, status, email) SELECT printf(?, i), ' +
        "strftime('%Y-%m-%dT%H:%M:%fZ', '2026-11-01', printf('+%d seconds', i)), " +
        "CASE WHEN i % 4 = 0 THEN 'done' ELSE 'open' END, 'pat@example.com' FROM n",
    )
    .bind(SUBMISSIONS - 1, 's%05d')
    .run()
  await db
    .prepare(
      'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ' +
        'INSERT INTO np_audit_log (id, at, actor, action, target_type, target_id, summary) ' +
        "SELECT printf('a%05d', i), strftime('%Y-%m-%dT%H:%M:%fZ', '2025-01-01', " +
        "printf('+%d seconds', i)), NULL, 'entry.saved', 'entry', 'x', NULL FROM n",
    )
    .bind(AUDIT_ROWS - 1)
    .run()
}

/** `db` with the rows of every statement it answers kept (`rows()`), for what a page read. */
function keptResults(db: D1Database) {
  const rows: Record<string, unknown>[] = []
  const keep = <T extends D1Result | D1Result[]>(results: T): T => {
    for (const r of Array.isArray(results) ? results : [results]) {
      rows.push(...((r.results ?? []) as Record<string, unknown>[]))
    }
    return results
  }
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => keep(await target.batch(stmts))
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { db: wrapped, rows: () => [...rows] }
}

let counted: ReturnType<typeof countedEnv>
let app: ReturnType<typeof createApp>
let caches_n = 0

beforeAll(async () => {
  await seed()
}, 600_000)

beforeEach(async () => {
  counted = countedEnv(env)
  caches_n += 1
  app = createApp(input, {
    now,
    purgeClient: counted.purgeClient,
    cache: await caches.open(`rows-budget-${caches_n}`),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

/**
 * A request through the app with the counted bindings, signed in with the owner's session (`true`)
 * or an API token; after-response work has finished.
 */
async function send(path: string, auth?: boolean | 'token'): Promise<Response> {
  const headers: Record<string, string> = {}
  if (auth === true) headers.cookie = `${SESSION_COOKIE}=${session}`
  if (auth === 'token') headers.authorization = `Bearer ${token}`
  const ctx = createExecutionContext()
  const res = await app.request(`${SITE}${path}`, { headers }, counted.env, ctx)
  await res.clone().arrayBuffer()
  await waitOnExecutionContext(ctx)
  return res
}

/** `path` within the caps of `cls` (and under `rowsBelow` rows read), answering `status`. */
async function expectRows(
  cls: EndpointClassId,
  path: string,
  opts: { auth?: boolean | 'token'; status?: number; rowsBelow?: number } = {},
): Promise<Response> {
  const { res, counts } = await counted.expectWithin(cls, () => send(path, opts.auth))
  expect(res.status, path).toBe(opts.status ?? 200)
  if (opts.rowsBelow !== undefined) expect(counts.rowsRead, path).toBeLessThan(opts.rowsBelow)
  return res
}

/** A first page of 20 entries reads its page and at most its total, not every entry's summary. */
const FIRST_PAGE_ROWS = 3_000

/** The requests of `helpers/bounded.ts` for the seeded site. */
async function requests(of: typeof boundedRequests): Promise<RowsRequest[]> {
  const next = async (sort: string) => {
    const path = `/api/v1/collections/projects?limit=1&offset=${ENTRIES / 2}&sort=${sort}`
    return ((await (await send(path)).json()) as { next: string }).next
  }
  return of({
    ids: projectIds.slice(0, 100),
    live: projectIds[500] as string,
    drafted: projectIds[7] as string,
    cursors: {
      '-created_at': await next('-created_at'),
      '-published_at': await next('-published_at'),
    },
  })
}

/** Every bounded request of `cls` stays within its caps; prints the rows of each. */
async function expectBounded(cls: EndpointClassId): Promise<void> {
  const measured: (RowsRequest & { rows: number })[] = []
  for (const request of (await requests(boundedRequests)).filter((q) => q.cls === cls)) {
    app = createApp(request.fallback === true ? fallbackInput : input, {
      now,
      purgeClient: counted.purgeClient,
      cache: await caches.open(`rows-budget-bounded-${request.fallback === true}`),
    })
    const { res, counts } = await counted.expectWithin(cls, () => send(request.path, request.auth))
    expect(res.status, request.path).toBe(200)
    measured.push({ ...request, rows: counts.rowsRead })
  }
  console.log(`rows read by the bounded requests\n${rowsReport(measured)}`)
}

describe(`rows read at ${ENTRIES} entries in two locales`, () => {
  it('the seed is in place', async () => {
    const n = await db
      .prepare('SELECT COUNT(*) AS n FROM c_projects_locales')
      .first<{ n: number }>()
    expect(n?.n).toBe(2 * ENTRIES)
  })

  it('page.static: the home page (a filtered list with its total)', async () => {
    await expectRows('page.static', '/')
  })

  // The deepest page the site shows on Free: a page past it answers 404 without its list.
  for (const page of [1, 2, FREE_LIST_MAX_PAGE]) {
    it(`page.list: page ${page}`, async () => {
      await expectRows('page.list', `/projects?page=${page}`)
    })
  }

  /**
   * Page 2 reads entries 1 to 2 × perPage + 1 in the page's one statement, with each shown
   * entry's locale row and the media it uses: about 10 rows per entry shown, whatever the
   * collection's size. A total would add about 2 rows for every entry of the collection.
   */
  it('page.list reads O(perPage) rows at 1,000 entries', async () => {
    // The list route shows the most entries a page may show on this platform.
    const perPage = config.limits.listPageSize
    app = createApp(
      {
        ...input,
        theme: extendTheme(theme, { routes: { 'projects:list': { perPage } } }),
      },
      { now, purgeClient: counted.purgeClient, cache: await caches.open('rows-budget-list') },
    )
    const { res, counts } = await counted.expectWithin('page.list', () => send('/projects?page=2'))
    expect(res.status).toBe(200)
    expect(counts.rowsRead).toBeLessThanOrEqual(12 * perPage + 100)
  })

  it('page.search', async () => {
    await expectRows('page.search', '/search?q=oak')
    await expectRows('page.search', '/search?q=nothing-matches')
  })

  /**
   * A list page, search results and the feed read their entries as summaries: one statement
   * selects the page with each entry's locale row (no rich-text HTML, and no body but the one
   * the feed describes an entry with) and the media it uses, and no relation rows. A whole read
   * selected the page again for the locale rows and again for the relation rows. With a cover
   * of its own and about 4 KB of body per locale on every entry, each stays within its class's
   * caps and under the rows that reading the same page whole (with its media) costs.
   */
  it('feed, search and list page 2 with covers and bodies stay within their caps', async () => {
    const perPage = config.limits.listPageSize
    app = createApp(
      { ...input, theme: extendTheme(theme, { routes: { 'projects:list': { perPage } } }) },
      { now, purgeClient: counted.purgeClient, cache: await caches.open('rows-budget-summary') },
    )
    const page = { locale: 'en', version: 'live', count: false, peek: true } as const
    const cases: [EndpointClassId, string, ListQuery][] = [
      ['page.list', '/projects?page=2', { ...page, limit: perPage, offset: perPage }],
      ['page.search', '/search?q=oak', { ...page, q: 'oak', limit: config.limits.searchResults }],
      ['crawl.feed', '/feed.xml', { ...page, sort: '-published_at', limit: 20 }],
    ]
    for (const [cls, path, query] of cases) {
      const kept = keptResults(counted.env.DB)
      const { res, counts } = await counted.expectWithin(cls, async () => {
        const ctx = createExecutionContext()
        const res = await app.request(`${SITE}${path}`, {}, { ...counted.env, DB: kept.db }, ctx)
        await res.clone().arrayBuffer()
        await waitOnExecutionContext(ctx)
        return res
      })
      expect(res.status, path).toBe(200)
      const text = await res.text()
      // No rich-text HTML; a body only where the feed describes the entry with it.
      const rows = kept.rows()
      // The page's entries were read (and the page past them): the checks below see real rows.
      const limit = query.limit ?? 0
      expect(rows.length, path).toBeGreaterThan(limit)
      expect(rows.filter((row) => Object.hasOwn(row, 'title')).length, path).toBeGreaterThanOrEqual(
        limit,
      )
      expect(
        rows.filter((row) => Object.hasOwn(row, 'body__html')),
        path,
      ).toEqual([])
      const bodies = rows.filter((row) => Object.hasOwn(row, 'body'))
      if (cls === 'crawl.feed') {
        // Its 20 entries and the one read past them, without a text field before the body.
        expect(bodies, path).toHaveLength(21)
        expect(text).toContain(`<summary>Body ${ENTRIES - 1}`)
      } else {
        expect(bodies, path).toEqual([])
      }
      // The same page read whole, with its media, as the page read it before.
      counted.reset()
      const whole = await new ContentRepo(counted.env.DB, config).listWithMedia('projects', query)
      expect(whole.items.length, path).toBeGreaterThan(0)
      // At most half the rows of the whole read (measured: about a third).
      expect(counts.rowsRead * 2, path).toBeLessThan(counted.rowsRead())
    }
  })

  /**
   * The worst-case item has a category, a 12-image gallery and 20 related entries (the page reads
   * `relationsPerPage` relations, the category's among them), each related entry as a related
   * view in the page's one batch: one statement selects them from the item's relation rows (about
   * 2 rows a relation) and reads each with its locale row and the media it uses, about 5 rows a
   * related entry, where a whole view (with its relation rows) read about 38. Its rows (250
   * measured) are held to the class's `rowsReadMax` and call caps.
   */
  it(`page.item (worst) stays within the class caps at ${RELATED} relations`, async () => {
    expect(config.limits.relationsPerPage).toBe(RELATED)
    counted.reset()
    const res = await send(`/projects/project-${WORST}`)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain(`Project ${WORST - 19}`)
    expect(text).toContain(`Project ${WORST - 2}`)
    // The cut is deliberate: the category takes one of the `relationsPerPage` places, so the
    // page shows 19 of the 20 related projects, and the last one is not read.
    expect(text).not.toContain(`Project ${WORST - 1}`)
    const caps = ENDPOINT_CLASSES.find((c) => c.id === 'page.item')
    expect(counted.d1()).toBeLessThanOrEqual(caps?.d1Max ?? 0)
    expect(counted.rowsRead()).toBeLessThanOrEqual(caps?.rowsReadMax ?? 0)
  })

  /**
   * The item's hreflang alternates read each live locale's slug and `seo.noindex`, in one
   * statement of the page's batch (`liveLocaleRowsRead`): not the entry's whole live view in
   * every locale, which read every locale row with its body and the entry's main and relation
   * rows again (about 60 rows here). Only the page's own locale row carries a body.
   */
  it('page.item (worst) reads no body for its alternates', async () => {
    const kept = keptResults(counted.env.DB)
    counted.reset()
    const ctx = createExecutionContext()
    const res = await app.request(
      `${SITE}/projects/project-${WORST}`,
      {},
      { ...counted.env, DB: kept.db },
      ctx,
    )
    await res.arrayBuffer()
    await waitOnExecutionContext(ctx)
    expect(res.status).toBe(200)
    expect(counted.d1()).toBe(1)
    const bodies = kept.rows().filter((row) => Object.hasOwn(row, 'body'))
    expect(bodies.map((row) => [row.entry_id, row.locale])).toEqual([[projectIds[WORST], 'en']])
    expect(counted.rowsRead()).toBeLessThanOrEqual(
      ENDPOINT_CLASSES.find((c) => c.id === 'page.item')?.rowsReadMax ?? 0,
    )
  })

  it('page.item and page.notFound', async () => {
    await expectRows('page.item', '/projects/project-500')
    await expectRows('page.item', '/vi/du-an/vi-project-501')
    await expectRows('page.notFound', '/no-such-page', { status: 404 })
  })

  it('crawl.sitemap: the index, a chunk per locale and the last chunk', async () => {
    await expectRows('crawl.sitemap', '/sitemap.xml')
    await expectRows('crawl.sitemap', '/sitemap-projects-en-1.xml')
    await expectRows('crawl.sitemap', '/sitemap-projects-vi-1.xml')
    await expectRows('crawl.sitemap', '/sitemap-projects-en-4.xml')
  })

  /**
   * Chunk 2 skips the first chunk's paths in the index and reads its own paths, each with its
   * entry's paths in every locale: a few rows per URL, whatever the collection's size.
   */
  it('a sitemap chunk reads O(chunk) rows at 1,000 entries', async () => {
    const chunk = 250
    expect(config.limits.sitemapChunk).toBe(chunk)
    const { res, counts } = await counted.expectWithin('crawl.sitemap', () =>
      send('/sitemap-projects-en-2.xml'),
    )
    expect(res.status).toBe(200)
    expect((await res.text()).match(/<loc>/g)).toHaveLength(chunk)
    expect(counts.rowsRead).toBeLessThanOrEqual(4 * chunk + 50)
  })

  it('crawl.feed', async () => {
    await expectRows('crawl.feed', '/feed.xml')
  })

  /**
   * An anonymous list is bounded by the rules of the API (`checkAnonymousList`): the widest page
   * at the deepest offset, with a filter that most entries pass, reads the most.
   */
  it('api.read: bounded requests stay within the class cap', async () => {
    await expectBounded('api.read')
  })

  it('admin.read: the first page of a list reads its page, not the whole collection', async () => {
    for (const path of [
      '/api/v1/collections/projects?limit=20&version=draft',
      '/api/v1/collections/projects?locale=*',
    ]) {
      await expectRows('admin.read', path, { auth: true, rowsBelow: FIRST_PAGE_ROWS })
    }
  })

  it('admin.read: bounded requests stay within the class cap', async () => {
    await expectBounded('admin.read')
    for (const path of [
      '/api/v1/forms/contact/submissions?status=open&limit=100',
      '/api/v1/forms/contact/submissions?limit=100',
    ]) {
      await expectRows('admin.read', path, { auth: true })
    }
  })

  /**
   * Requests that read in proportion to the collection or to what matches: a search (anonymous
   * too), what the rules leave open to signed-in requests, and the counts of a form, which read
   * every submission. No cap holds them; their rows are printed, to compare with the ones the
   * documentation gives.
   */
  it('requests that read in proportion to the site or to the matches are measured, not capped', async () => {
    const measured: (RowsRequest & { rows: number })[] = []
    const open: RowsRequest[] = [
      ...(await requests(openRequests)),
      { cls: 'admin.read', path: '/api/v1/forms/contact/counts', auth: true },
    ]
    for (const request of open) {
      counted.reset()
      const res = await send(request.path, request.auth)
      expect(res.status, request.path).toBe(200)
      measured.push({ ...request, rows: counted.rowsRead() })
    }
    console.log(`rows read by the requests no cap holds\n${rowsReport(measured)}`)
  })

  it('admin.dashboard', async () => {
    const res = await expectRows('admin.dashboard', '/api/v1/admin/dashboard', { auth: true })
    const body = (await res.json()) as {
      reviews: { total: number; items: unknown[] }
      notLive: { items: unknown[] }
      recent: { items: unknown[] }
    }
    expect(body.reviews.total).toBe(IN_REVIEW)
    expect(body.notLive.items).toHaveLength(5)
    expect(body.recent.items).toHaveLength(8)
  })

  it('export.page: the first page, the next one, and a status', async () => {
    const path = '/api/v1/forms/contact/export.csv'
    const first = await expectRows('export.page', path, { auth: true })
    const cursor = first.headers.get('x-nilpress-next-cursor')
    expect(cursor).not.toBeNull()
    await expectRows('export.page', `${path}?cursor=${encodeURIComponent(cursor ?? '')}`, {
      auth: true,
    })
    await expectRows('export.page', `${path}?status=done`, { auth: true })
  })

  it('a cron tick with 5,000 queued deliveries reads at most 100 rows of the queue', async () => {
    const seedDeliveries = async (n: number) => {
      await db.prepare('DELETE FROM np_deliveries').run()
      await db
        .prepare(
          'INSERT INTO np_deliveries (id, event, enqueued_at, attempts) ' +
            "SELECT 'd' || value, '{}', 'x', 0 FROM json_each(?)",
        )
        .bind(JSON.stringify(Array.from({ length: n }, (_, i) => i)))
        .run()
    }
    const stateRows = async (n: number) => {
      await seedDeliveries(n)
      counted.reset()
      const state = await readTickState(counted.env.DB, config.limits.deliveriesPerTick)
      return { rows: counted.rowsRead(), state }
    }
    const baseline = await stateRows(0)
    const full = await stateRows(5_000)
    await db.prepare('DELETE FROM np_deliveries').run()
    expect(full.state.deliveries).toBeGreaterThan(0)
    expect(full.rows - baseline.rows).toBeLessThanOrEqual(100)
  })

  it('enqueueing a purge at a 500-tag queue reads at most 600 rows', async () => {
    const ALL = 'example.test:all'
    const queue = async (tags: number) => {
      await db.prepare('DELETE FROM np_purge_queue').run()
      await db
        .prepare(
          'INSERT INTO np_purge_queue (tag, enqueued_at, attempts) SELECT value, ?, 1 FROM json_each(?)',
        )
        .bind(
          now(),
          JSON.stringify(Array.from({ length: tags }, (_, i) => `example.test:e:projects:${i}`)),
        )
        .run()
    }
    const enqueue = async () => {
      counted.reset()
      // A refused purge request leaves the queue as it is, so the test sees the collapse.
      counted.purgeResults.push({ ok: false, retryable: true, status: 429, rateLimited: true })
      const service = new PurgeService(counted.env.DB, counted.purgeClient, now, counted.env.DB, {
        allTag: ALL,
      })
      await service.purge(['example.test:c:projects', 'example.test:s:contact-info'])
      // The collapse's own DELETE reads every row it removes, whatever the condition costs: the
      // bound is on the reads that decide whether to collapse.
      return counted
        .log()
        .flatMap((c) =>
          c.binding === 'd1' ? c.sql.map((q, k) => [q, c.statementRowsRead[k]]) : [],
        )
        .filter(([q]) => !String(q).startsWith('DELETE FROM np_purge_queue'))
        .reduce((n, [, r]) => n + Number(r ?? 0), 0)
    }
    const tags = async () =>
      (await db.prepare('SELECT tag FROM np_purge_queue').all<{ tag: string }>()).results
    await queue(499)
    const collapsedRows = await enqueue()
    expect(await tags()).toEqual([{ tag: ALL }])
    expect(collapsedRows).toBeLessThanOrEqual(600)
    // At the limit, not past it: 498 queued and 2 enqueued make 500, which stays as it is.
    await queue(COLLAPSE_ABOVE - 2)
    expect(await enqueue()).toBeLessThanOrEqual(600)
    const atLimit = await tags()
    expect(atLimit.length).toBe(COLLAPSE_ABOVE)
    expect(atLimit).not.toContainEqual({ tag: ALL })
    await queue(100)
    const plainRows = await enqueue()
    expect((await tags()).length).toBe(102)
    expect(plainRows).toBeLessThanOrEqual(600)
    // A queue far past the limit (a flush in flight can leave one) is not read in full either.
    await queue(5_000)
    expect(await enqueue()).toBeLessThanOrEqual(600)
    expect(await tags()).toEqual([{ tag: ALL }])
    await db.prepare('DELETE FROM np_purge_queue').run()
  })

  describe('cron.tick', () => {
    const AT = '2026-11-28T03:05:00.000Z'
    const JOB_NAMES: JobName[] = [
      'purge.flush',
      'deliveries',
      'auth.cleanup',
      'audit.prune',
      'uploads.sweep',
      'counters.recount',
    ]

    /**
     * One tick at `AT` with only `job` due: a purge flush with a full queue (500 tags, where it
     * collapses), a delivery queued.
     */
    async function tick(job: JobName): Promise<void> {
      await db.batch([
        db.prepare('DELETE FROM np_jobs'),
        ...JOB_NAMES.filter((n) => n !== job && n !== 'purge.flush').map((n) =>
          db.prepare('INSERT INTO np_jobs (name, last_run_at, more) VALUES (?, ?, 0)').bind(n, AT),
        ),
        db.prepare('DELETE FROM np_purge_queue'),
        db.prepare('DELETE FROM np_deliveries'),
      ])
      if (job === 'purge.flush') {
        const tags = Array.from(
          { length: COLLAPSE_ABOVE },
          (_, i) => `example.test:e:projects:${i}`,
        )
        await db
          .prepare(
            'INSERT INTO np_purge_queue (tag, enqueued_at, attempts) SELECT value, ?, 1 FROM json_each(?)',
          )
          .bind(now(), JSON.stringify(tags))
          .run()
      }
      if (job === 'deliveries') {
        await db
          .prepare(
            "INSERT INTO np_deliveries (id, event, enqueued_at, attempts) VALUES ('d1', ?, ?, 0)",
          )
          .bind(JSON.stringify({ type: 'form.submitted', form: 'contact', id: 'x' }), now())
          .run()
      }
      const handler = createScheduledHandler(input, {
        now: () => AT,
        purgeClient: counted.purgeClient,
      })
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      await counted.expectTickWithin(async () => {
        const ctx = createExecutionContext()
        await handler(
          createScheduledController({ scheduledTime: Date.parse(AT) }),
          counted.env,
          ctx,
        )
        await waitOnExecutionContext(ctx)
      })
      expect(log.mock.calls.map((c) => c[0]).join('\n')).toContain(`"job":"${job}"`)
    }

    for (const job of JOB_NAMES) {
      it(job, async () => {
        await tick(job)
      })
    }

    /**
     * The dearest entries to count: each one live and with a draft, in both locales. This changes
     * the seed, so it is the last test of the file.
     */
    it('counters.recount at a full batch reads at most half the row cap', async () => {
      const MAIN = 'id, created_at, updated_at'
      const LOCALE = 'entry_id, locale, updated_at'
      const copy = (to: string, from: string, columns: string) =>
        db.prepare(`INSERT OR IGNORE INTO ${to} (${columns}) SELECT ${columns} FROM ${from}`)
      await db.batch([
        copy('c_projects', 'c_projects__draft', MAIN),
        copy('c_projects__draft', 'c_projects', MAIN),
        copy('c_projects_locales', 'c_projects_locales__draft', LOCALE),
        copy('c_projects_locales__draft', 'c_projects_locales', LOCALE),
        db.prepare("UPDATE c_projects__draft SET review_requested_at = 'x'"),
      ])
      const ids = [...projectIds].sort()
      const max = (ENDPOINT_CLASSES.find((c) => c.id === 'cron.tick')?.rowsReadMax ?? 0) / 2
      const run = async (cursor: string | undefined) => {
        await db.batch([
          db.prepare('DELETE FROM np_jobs'),
          db.prepare('DELETE FROM np_purge_queue'),
          db.prepare('DELETE FROM np_deliveries'),
          ...JOB_NAMES.slice(2).map((n) =>
            db
              .prepare('INSERT INTO np_jobs (name, last_run_at, more) VALUES (?, ?, ?)')
              .bind(n, AT, n === 'counters.recount' ? 1 : 0),
          ),
          db
            .prepare("INSERT OR REPLACE INTO np_counter_recounts VALUES ('projects', ?)")
            .bind(cursor),
        ])
        const handler = createScheduledHandler(input, { now: () => AT })
        vi.spyOn(console, 'log').mockImplementation(() => {})
        const counts = await counted.expectTickWithin(async () => {
          const ctx = createExecutionContext()
          await handler(
            createScheduledController({ scheduledTime: Date.parse(AT) }),
            counted.env,
            ctx,
          )
          await waitOnExecutionContext(ctx)
        })
        const row = await db.prepare('SELECT cursor FROM np_counter_recounts').first()
        return { ...counts, cursor: row?.cursor ?? null }
      }
      const middle = await run(ids[499])
      expect(middle.cursor).toBe(ids[499 + RECOUNT_BATCH])
      // Measured: 2,927 rows, and 2,950 with the last batch.
      expect(middle.rowsRead).toBeLessThan(max)
      // The last full batch, which also puts the numbers in the place of the counters.
      await run(ids.at(-1 - 2 * RECOUNT_BATCH))
      const last = await run(ids.at(-1 - RECOUNT_BATCH))
      expect(last.cursor).toBeNull()
      expect(last.rowsRead).toBeLessThan(max)
      const n = await db
        .prepare("SELECT n FROM np_counters WHERE collection = 'projects' AND key = 'total'")
        .first<{ n: number }>()
      // Every entry the three ticks counted.
      expect(n?.n).toBe(3 * RECOUNT_BATCH)
    })
  })
})
