import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { html } from 'hono/html'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { type Cursor, decodeCursor, encodeCursor } from '../src/content/cursor'
import { defineCollection, defineConfig, defineSingleton } from '../src/content/define'
import { ftsQuery } from '../src/content/fts'
import { ContentRepo } from '../src/content/repo'
import {
  type LiveEntry,
  listRead,
  liveLocaleRowsRead,
  MAX_TARGET_FIELDS,
  relationTargetsRead,
  runRead,
  type Summary,
  summaryFields,
} from '../src/content/repo-read'
import { type ResolvedCollection, resolveConfig } from '../src/content/resolve'
import { summaryStatement } from '../src/content/summaries'
import { type ListQuery, RepoError } from '../src/content/types'
import {
  group,
  image,
  images,
  number,
  relation,
  richText,
  slug,
  text,
  textarea,
} from '../src/fields/builders'
import type { RichTextDoc } from '../src/richtext/types'
import { entryDescription, groupOf } from '../src/site/seo'
import { defineTheme } from '../src/site/theme'
import { newId } from '../src/util/id'
import { countDb } from './helpers/count-db'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

vi.mock('../src/util/id', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/util/id')>()
  return { newId: vi.fn(mod.newId) }
})

const config = resolveConfig(testConfig)
const C1 = 'cat000000001'
const C2 = 'cat000000002'
const T0 = Date.UTC(2026, 10, 27)

/** A collection sorted by a shared text field, which may hold long values. */
const notesConfig = resolveConfig(
  defineConfig({
    site: { url: 'https://example.test', name: 'Test Site' },
    locales: { default: 'en', available: ['en', 'vi'] },
    collections: [
      defineCollection('notes', {
        fields: { title: text({ required: true, localized: true }), label: text() },
      }),
    ],
  }),
)

const pagesConfig = resolveConfig(
  defineConfig({
    site: { url: 'https://example.test', name: 'Test Site' },
    locales: { default: 'en', available: ['en', 'vi'] },
    collections: [
      defineCollection('pages', {
        fallback: 'default',
        fields: {
          title: text({ required: true, localized: true, searchable: true }),
          slug: slug({ localized: true, from: 'title' }),
          weight: number({ integer: true }),
        },
      }),
    ],
  }),
)

/** Nothing is localized: every entry shows the same content in every locale. */
const sharedConfig = resolveConfig(
  defineConfig({
    site: { url: 'https://example.test', name: 'Test Site' },
    locales: { default: 'en', available: ['en', 'vi'] },
    collections: [
      defineCollection('partners', {
        fields: { name: text({ required: true, searchable: true }), url: text() },
      }),
      defineCollection('logos', {
        drafts: true,
        fallback: 'default',
        fields: { name: text({ required: true, searchable: true }) },
      }),
    ],
    singletons: [defineSingleton('settings', { drafts: true, fields: { email: text() } })],
  }),
)

const doc: RichTextDoc = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body text' }] }],
}

function clock(): () => string {
  let t = T0
  return () => {
    t += 1000
    return new Date(t).toISOString()
  }
}

/** The n-th timestamp handed out by `clock()`. */
const tick = (n: number) => new Date(T0 + n * 1000).toISOString()

const setup = () => new ContentRepo(env.DB, config, { now: clock() })

async function rejection(p: Promise<unknown>): Promise<RepoError> {
  try {
    await p
  } catch (e) {
    if (e instanceof RepoError) return e
    throw e
  }
  throw new Error('expected the promise to reject')
}

/** Create a project and publish the given locales. */
async function project(
  repo: ContentRepo,
  locales: Record<string, Record<string, unknown>>,
  data: Record<string, unknown> = {},
  publish: string[] = Object.keys(locales),
): Promise<string> {
  const created = await repo.create('projects', { data, locales }, null)
  if (publish.length > 0) await repo.publish('projects', created.id, publish, null)
  return created.id
}

const ids = (r: { items: { id: string }[] }) => r.items.map((i) => i.id)

const live = (extra: Partial<ListQuery> = {}): ListQuery => ({
  locale: 'en',
  version: 'live',
  ...extra,
})

beforeEach(async () => {
  await resetContent(env.DB, config)
})

describe('ContentRepo.getView', () => {
  it('reads the live and draft views of an entry with en published and vi draft only', async () => {
    const repo = setup()
    const created = await repo.create(
      'projects',
      {
        data: { featured: true, category: C1, tags: [C1, C2] },
        locales: { en: { title: 'Hello', body: { doc } }, vi: { title: 'Xin chào' } },
      },
      null,
    )
    const id = created.id
    await repo.publish('projects', id, ['en'], null)

    expect(await repo.getView('projects', { id }, 'vi', 'live')).toBeNull()

    const en = await repo.getView('projects', { id }, 'en', 'live')
    expect(en).toEqual({
      id,
      locale: 'en',
      updatedAt: tick(2),
      publishedAt: tick(2),
      fields: {
        title: 'Hello',
        slug: 'hello',
        body: { doc, html: '<p>Body text</p>' },
        featured: true,
        seo: null,
        category: C1,
        tags: [C1, C2],
        cover: null,
      },
    })

    const bySlug = await repo.getView('projects', { slug: 'hello' }, 'en', 'live')
    expect(bySlug?.id).toBe(id)

    const vi = await repo.getView('projects', { id }, 'vi', 'draft')
    expect(vi).toMatchObject({
      id,
      locale: 'vi',
      publishedAt: tick(2),
      fields: { title: 'Xin chào', slug: 'xin-chao', featured: true, tags: [C1, C2] },
    })
    expect((await repo.getView('projects', { slug: 'xin-chao' }, 'vi', 'draft'))?.id).toBe(id)
    expect(await repo.getView('projects', { slug: 'xin-chao' }, 'vi', 'live')).toBeNull()
    expect(await repo.getView('projects', { slug: 'hello' }, 'vi', 'live')).toBeNull()
  })

  it('overlays draft rows on live rows for the draft view only', async () => {
    const repo = setup()
    const id = await project(repo, { en: { title: 'Old' } }, { tags: [C1] })
    await repo.update(
      'projects',
      id,
      { data: { tags: [C2], featured: true }, locales: { en: { title: 'New' } } },
      null,
    )

    const liveView = await repo.getView('projects', { id }, 'en', 'live')
    expect(liveView?.fields).toMatchObject({ title: 'Old', tags: [C1], featured: null })
    const draftView = await repo.getView('projects', { id }, 'en', 'draft')
    expect(draftView?.fields).toMatchObject({ title: 'New', tags: [C2], featured: true })
    expect(draftView?.updatedAt).toBe(tick(3))
    expect(draftView?.publishedAt).toBe(tick(2))
  })

  it('returns null for a missing entry, and a draft-only entry has no publishedAt', async () => {
    const repo = setup()
    const id = await project(repo, { en: { title: 'Draft' } }, {}, [])
    expect(await repo.getView('projects', { id }, 'en', 'live')).toBeNull()
    expect(await repo.getView('projects', { id: 'nope00000000' }, 'en', 'draft')).toBeNull()
    expect(await repo.getView('projects', { id }, 'en', 'draft')).toMatchObject({
      id,
      publishedAt: null,
    })
  })

  it('rejects an unknown locale or version', async () => {
    const repo = setup()
    expect((await rejection(repo.getView('projects', { id: 'x' }, 'fr', 'live'))).code).toBe(
      'bad_request',
    )
    const version = 'old' as 'live'
    expect((await rejection(repo.getView('projects', { id: 'x' }, 'en', version))).code).toBe(
      'bad_request',
    )
  })
})

describe("fallback: 'default'", () => {
  beforeEach(async () => {
    await resetContent(env.DB, pagesConfig)
  })

  it('falls back to the default locale for a missing translation', async () => {
    const repo = new ContentRepo(env.DB, pagesConfig, { now: clock() })
    const a = await repo.create('pages', { locales: { en: { title: 'About' } } }, null)
    const b = await repo.create(
      'pages',
      { locales: { en: { title: 'Contact' }, vi: { title: 'Liên hệ' } } },
      null,
    )

    const view = await repo.getView('pages', { id: a.id }, 'vi', 'live')
    expect(view).toMatchObject({ id: a.id, locale: 'en', fields: { title: 'About' } })
    expect((await repo.getView('pages', { slug: 'about' }, 'vi', 'live'))?.locale).toBe('en')
    expect((await repo.getView('pages', { slug: 'lien-he' }, 'vi', 'live'))?.id).toBe(b.id)

    const listed = await repo.list('pages', { locale: 'vi', version: 'live', sort: 'created_at' })
    expect(listed.total).toBe(2)
    expect(listed.items.map((i) => [i.id, i.locale, i.fields.title])).toEqual([
      [a.id, 'en', 'About'],
      [b.id, 'vi', 'Liên hệ'],
    ])

    const found = await repo.list('pages', { locale: 'vi', version: 'live', q: 'about' })
    expect(ids(found)).toEqual([a.id])
    // b has a vi translation, so its en row does not stand in for it.
    const notFound = await repo.list('pages', { locale: 'vi', version: 'live', q: 'contact' })
    expect(notFound).toEqual({ items: [], total: 0, hasNext: false, next: null })
  })

  it('filters and sorts by a number field, and reads live rows as the draft version', async () => {
    const repo = new ContentRepo(env.DB, pagesConfig, { now: clock() })
    const page = async (title: string, weight: number | null) =>
      (await repo.create('pages', { data: { weight }, locales: { en: { title } } }, null)).id
    const a = await page('A', 2)
    const b = await page('B', 1)
    const c = await page('C', null)
    const d = await page('D', 2)
    const en = (q: Partial<ListQuery>) =>
      repo.list('pages', { locale: 'en', version: 'live', ...q }).then(ids)
    // Equal values fall back to the id, in the same direction.
    const [lo, hi] = [a, d].sort()
    expect(await en({ sort: 'weight' })).toEqual([b, lo, hi, c])
    expect(await en({ sort: '-weight' })).toEqual([hi, lo, b, c])
    expect(await en({ where: { weight: 2 }, sort: 'created_at' })).toEqual([a, d])
    expect(await en({ version: 'draft', sort: 'created_at' })).toEqual([a, b, c, d])
  })
})

describe('collections without localized fields', () => {
  beforeEach(async () => {
    await resetContent(env.DB, sharedConfig)
  })

  it('lists, reads and searches entries in every locale', async () => {
    const repo = new ContentRepo(env.DB, sharedConfig, { now: clock() })
    const a = await repo.create('partners', { data: { name: 'Acme', url: 'https://a.test' } }, null)
    const fields = { name: 'Acme', url: 'https://a.test' }

    for (const version of ['live', 'draft'] as const) {
      const listed = await repo.list('partners', { locale: 'vi', version })
      expect(listed).toEqual({
        items: [{ id: a.id, locale: 'vi', updatedAt: tick(1), publishedAt: tick(1), fields }],
        total: 1,
        hasNext: false,
        next: null,
      })
      const view = await repo.getView('partners', { id: a.id }, 'vi', version)
      expect(view).toMatchObject({ id: a.id, locale: 'vi', fields })
      const found = await repo.list('partners', { locale: 'vi', version, q: 'acme' })
      expect(ids(found)).toEqual([a.id])
    }
  })

  it('shows drafts and published entries with fallback in every locale', async () => {
    const repo = new ContentRepo(env.DB, sharedConfig, { now: clock() })
    const a = await repo.create('logos', { data: { name: 'Draft logo' } }, null)
    const b = await repo.create('logos', { data: { name: 'Live logo' } }, null)
    await repo.publish('logos', b.id, ['en'], null)

    const vi = (version: 'live' | 'draft', q?: string) =>
      repo.list('logos', { locale: 'vi', version, sort: 'created_at', ...(q ? { q } : {}) })
    expect((await vi('live')).items.map((i) => [i.id, i.locale])).toEqual([[b.id, 'vi']])
    expect(ids(await vi('draft'))).toEqual([a.id, b.id])
    expect(ids(await vi('draft', 'logo'))).toEqual([a.id, b.id])
    expect(ids(await vi('live', 'logo'))).toEqual([b.id])
  })

  it('reads a singleton without localized fields in every locale', async () => {
    const repo = new ContentRepo(env.DB, sharedConfig, { now: clock() })
    await repo.update('settings', '_', { data: { email: 'hi@example.test' } }, null)
    expect(await repo.getView('settings', { id: '_' }, 'vi', 'live')).toBeNull()
    expect(await repo.getView('settings', { id: '_' }, 'vi', 'draft')).toMatchObject({
      locale: 'vi',
      fields: { email: 'hi@example.test' },
    })
    await repo.publish('settings', '_', ['en'], null)
    expect(await repo.getView('settings', { id: '_' }, 'vi', 'live')).toMatchObject({
      id: '_',
      locale: 'vi',
      fields: { email: 'hi@example.test' },
    })
  })
})

describe('ContentRepo.list', () => {
  it('filters by a shared field and counts the matches', async () => {
    const repo = setup()
    const a = await project(repo, { en: { title: 'A' } }, { featured: true })
    await project(repo, { en: { title: 'B' } }, { featured: false })
    const c = await project(repo, { en: { title: 'C' } }, { featured: true }, [])

    const featured = await repo.list('projects', live({ where: { featured: true } }))
    expect(ids(featured)).toEqual([a])
    expect(featured.total).toBe(1)
    expect(featured.items[0]?.fields.featured).toBe(true)

    const drafts = await repo.list('projects', {
      locale: 'en',
      version: 'draft',
      where: { featured: true },
    })
    expect(ids(drafts)).toEqual([c, a])
    expect(drafts.total).toBe(2)

    const uncategorised = await repo.list('projects', live({ where: { category: null } }))
    expect(uncategorised.total).toBe(2)
  })

  it('sorts, paginates and hides entries without the locale', async () => {
    const repo = setup()
    const a = await project(repo, { en: { title: 'A' } }, { category: C2 })
    const b = await project(repo, { en: { title: 'B' } }, { category: C1 })
    const c = await project(repo, { en: { title: 'C' } })
    await project(repo, { vi: { title: 'Chỉ tiếng Việt' } })

    expect(ids(await repo.list('projects', live()))).toEqual([c, b, a])
    expect(ids(await repo.list('projects', live({ sort: 'created_at' })))).toEqual([a, b, c])
    expect(ids(await repo.list('projects', live({ sort: 'category' })))).toEqual([b, a, c])
    expect(await repo.list('projects', live({ limit: 1, offset: 1 }))).toMatchObject({
      items: [{ id: b }],
      total: 3,
    })
    expect((await repo.list('projects', { locale: 'vi', version: 'live' })).total).toBe(1)
  })

  it('tells whether entries follow the page: from the total, or by peeking one entry past it', async () => {
    const repo = setup()
    const a = await project(repo, { en: { title: 'A' } })
    const b = await project(repo, { en: { title: 'B' } })
    const c = await project(repo, { en: { title: 'C' } })

    const peek = (offset: number) => live({ limit: 2, offset, count: false, peek: true })
    expect(await repo.list('projects', peek(0))).toMatchObject({ total: null, hasNext: true })
    expect(ids(await repo.list('projects', peek(0)))).toEqual([c, b])
    expect(await repo.list('projects', peek(1))).toMatchObject({ total: null, hasNext: false })
    expect(ids(await repo.list('projects', peek(1)))).toEqual([b, a])
    expect(await repo.list('projects', peek(3))).toEqual({
      items: [],
      total: null,
      hasNext: false,
      next: null,
    })

    const counted = (offset: number) => live({ limit: 2, offset })
    expect(await repo.list('projects', counted(0))).toMatchObject({ total: 3, hasNext: true })
    expect(await repo.list('projects', counted(1))).toMatchObject({ total: 3, hasNext: false })
    // Neither counted nor peeked: nothing tells.
    const plain = await repo.list('projects', live({ limit: 2, count: false }))
    expect(plain).toMatchObject({ total: null, hasNext: null })
    expect(ids(plain)).toEqual([c, b])
  })

  it('sorts by published_at with never-published entries last', async () => {
    const repo = setup()
    const a = await project(repo, { en: { title: 'A' } })
    const b = await project(repo, { en: { title: 'B' } }, {}, [])
    const c = await project(repo, { en: { title: 'C' } })
    const draft = (sort: string) =>
      repo.list('projects', { locale: 'en', version: 'draft', sort }).then(ids)
    expect(await draft('published_at')).toEqual([a, c, b])
    expect(await draft('-published_at')).toEqual([c, a, b])
  })

  it('rejects invalid queries', async () => {
    const repo = setup()
    const bad = async (q: Partial<ListQuery>) =>
      (await rejection(repo.list('projects', live(q)))).code
    expect(await bad({ sort: 'title' })).toBe('bad_request')
    expect(await bad({ sort: '-nope' })).toBe('bad_request')
    expect(await bad({ sort: 'tags' })).toBe('bad_request')
    expect(await bad({ where: { 'x; drop table': 1 } })).toBe('bad_request')
    expect(await bad({ where: { title: 'A' } })).toBe('bad_request')
    expect(await bad({ where: { cover: 'm1' } })).toBe('bad_request')
    expect(await bad({ where: { tags: C1 } })).toBe('bad_request')
    expect(await bad({ where: { toString: 1 } })).toBe('bad_request')
    expect(await bad({ limit: 0 })).toBe('bad_request')
    expect(await bad({ limit: 101 })).toBe('bad_request')
    expect(await bad({ limit: 1.5 })).toBe('bad_request')
    expect(await bad({ offset: -1 })).toBe('bad_request')
    expect(await bad({ locale: 'fr' })).toBe('bad_request')
  })
})

describe('a list in a sparse locale', () => {
  /**
   * 30 projects, created in id order; `vi` on every third one. Entry 9's `vi` stays a draft and
   * entry 12's is taken offline again, so 8 entries are live in `vi`. Entries are published in
   * another order than they were created, so the newest-published order is not the newest-created
   * one; every second entry is featured.
   */
  async function seedSparse(repo: ContentRepo): Promise<void> {
    const pid = (i: number) => `sp${String(i).padStart(10, '0')}`
    const queue = Array.from({ length: 30 }, (_, i) => pid(i))
    vi.mocked(newId).mockImplementation(() => queue.shift() as string)
    try {
      for (let i = 0; i < 30; i++) {
        const locales: Record<string, Record<string, unknown>> = { en: { title: `P${i}` } }
        if (i % 3 === 0) locales.vi = { title: `Du an ${i}` }
        await repo.create('projects', { data: { featured: i % 2 === 0 }, locales }, null)
      }
    } finally {
      vi.mocked(newId).mockRestore()
    }
    for (let k = 0; k < 30; k++) {
      const i = (k * 7) % 30
      await repo.publish('projects', pid(i), i === 9 ? ['en'] : 'all', null)
    }
    await repo.unpublish('projects', pid(12), ['vi'], null)
  }

  /** The pages of the `vi` list as the build before the locale sort copies answered them. */
  it('a list in a sparse locale returns the same pages as before', async () => {
    const repo = setup()
    await seedSparse(repo)
    const vi = (extra: Partial<ListQuery> = {}) => ({
      locale: 'vi',
      version: 'live' as const,
      ...extra,
    })
    const pages = {
      first: await repo.list('projects', vi({ limit: 3 })),
      third: await repo.list('projects', vi({ limit: 3, offset: 6 })),
      published: await repo.list('projects', vi({ sort: '-published_at' })),
      publishedAsc: await repo.list('projects', vi({ sort: 'published_at' })),
      createdAsc: await repo.list('projects', vi({ sort: 'created_at', limit: 5 })),
      featured: await repo.list('projects', vi({ where: { featured: true } })),
      peek: await repo.list('projects', vi({ limit: 4, offset: 4, count: false, peek: true })),
      summaries: await repo.list('projects', vi({ limit: 5, offset: 2 }), 'described'),
    }
    const got = Object.fromEntries(
      Object.entries(pages).map(([k, p]) => [
        k,
        { ids: ids(p), total: p.total, hasNext: p.hasNext },
      ]),
    )
    const p = (...n: number[]) => n.map((i) => `sp${String(i).padStart(10, '0')}`)
    expect(got).toEqual({
      first: { ids: p(27, 24, 21), total: 8, hasNext: true },
      third: { ids: p(3, 0), total: 8, hasNext: false },
      published: { ids: p(18, 27, 6, 15, 24, 3, 21, 0), total: 8, hasNext: false },
      publishedAsc: { ids: p(0, 21, 3, 24, 15, 6, 27, 18), total: 8, hasNext: false },
      createdAsc: { ids: p(0, 3, 6, 15, 18), total: 8, hasNext: true },
      featured: { ids: p(24, 18, 6, 0), total: 4, hasNext: false },
      peek: { ids: p(15, 6, 3, 0), total: null, hasNext: false },
      summaries: { ids: p(21, 18, 15, 6, 3), total: 8, hasNext: true },
    })
  })
})

describe('a page at an offset', () => {
  /**
   * For each query, the pages at an offset (selected through the index of the sort, ids first)
   * equal the slices of the whole list read from offset 0, as whole views and as summaries.
   */
  async function expectSlices(
    repo: ContentRepo,
    collection: string,
    queries: Partial<ListQuery>[],
  ): Promise<void> {
    for (const q of queries) {
      const base = { locale: 'en', version: 'live' as const, ...q }
      const label = JSON.stringify(q)
      for (const summary of [undefined, 'related'] as const) {
        const whole = await repo.list(collection, { ...base, limit: 100 }, summary)
        expect(whole.items.length, label).toBeGreaterThan(4)
        for (const offset of [1, 3, whole.items.length - 2]) {
          const page = await repo.list(collection, { ...base, limit: 3, offset }, summary)
          const at = `${label} at ${offset}${summary === undefined ? '' : ` (${summary})`}`
          expect(page.items, at).toEqual(whole.items.slice(offset, offset + 3))
          expect(page.total, at).toBe(whole.total)
          expect(page.hasNext, at).toBe(offset + 3 < whole.items.length)
        }
      }
    }
  }

  it('equals the slice of the whole list, for every sort, filter, search and locale', async () => {
    const repo = setup()
    const created: string[] = []
    for (let i = 0; i < 20; i++) {
      const locales: Record<string, Record<string, unknown>> = {
        en: { title: i % 5 === 4 ? `Pine ${i}` : `Oak ${i}` },
      }
      if (i % 2 === 0) locales.vi = { title: `Oak vi ${i}` }
      const doc = await repo.create('projects', { data: { featured: i % 3 === 0 }, locales }, null)
      created.push(doc.id)
    }
    // Published in another order than created, so the two dates order the entries differently.
    for (let k = 0; k < 20; k++) {
      await repo.publish('projects', created[(k * 7) % 20] as string, 'all', null)
    }
    await expectSlices(repo, 'projects', [
      {},
      { sort: 'created_at' },
      { sort: 'published_at' },
      { sort: '-published_at' },
      { sort: 'updated_at' },
      { where: { featured: true } },
      { where: { featured: true }, sort: 'published_at' },
      { q: 'oak' },
      { q: 'oak', sort: 'created_at' },
      { locale: 'vi', sort: 'created_at' },
      { locale: 'vi', where: { featured: false }, sort: '-published_at' },
    ])
  })

  it('equals the slice of the whole list in a locale that falls back to the default one', async () => {
    await resetContent(env.DB, pagesConfig)
    const repo = new ContentRepo(env.DB, pagesConfig, { now: clock() })
    for (let i = 0; i < 20; i++) {
      const locales: Record<string, Record<string, unknown>> = { en: { title: `Oak ${i}` } }
      if (i % 3 === 0) locales.vi = { title: i % 2 === 0 ? `Oak vi ${i}` : `Trang ${i}` }
      await repo.create('pages', { data: { weight: i % 4 }, locales }, null)
    }
    await expectSlices(
      repo,
      'pages',
      [
        {},
        { sort: 'created_at' },
        { sort: '-published_at' },
        { sort: 'weight' },
        { sort: '-weight' },
        { where: { weight: 2 } },
        { q: 'oak' },
      ].map((q) => ({ ...q, locale: 'vi' })),
    )
  })
})

describe('cursors', () => {
  const readerOf = (cfg: typeof config) => ({
    db: env.DB,
    locales: cfg.locales,
    collection: (name: string) => cfg.collections.get(name) as ResolvedCollection,
  })

  /**
   * For each query, a walk by `after` from the first page, 7 entries at a time, gives the pages
   * read by offset (0, 7, 14…): the same entries, total and `hasNext`, with a `next` on each
   * page but the last. As whole views and as summaries, and again with each cursor re-encoded
   * without its key (as a cursor too long with it is), so that the list reads the key by id.
   * Returns the cursors the walks were given.
   */
  async function expectWalks(
    cfg: typeof config,
    collection: string,
    queries: ListQuery[],
  ): Promise<Cursor[]> {
    const reader = readerOf(cfg)
    const read = (q: ListQuery, summary?: Summary) =>
      runRead(env.DB, listRead(reader, collection, q, summary === undefined ? {} : { summary }))
    const given: Cursor[] = []
    for (const q of queries) {
      for (const summary of [undefined, 'related'] as const) {
        for (const keyless of [false, true]) {
          const label =
            `${JSON.stringify(q)}${summary === undefined ? '' : ` (${summary})`}` +
            `${keyless ? ' without keys' : ''}`
          const whole = await read({ ...q, limit: 100 }, summary)
          expect(whole.items.length, label).toBeGreaterThan(14)
          let after: string | undefined
          for (let offset = 0; offset < whole.items.length; offset += 7) {
            const at = `${label} at ${offset}`
            const byOffset = await read({ ...q, limit: 7, offset }, summary)
            const page = await read(
              { ...q, limit: 7, ...(after === undefined ? {} : { after }) },
              summary,
            )
            expect(page.items, at).toEqual(byOffset.items)
            expect(page.total, at).toBe(whole.total)
            expect(page.hasNext, at).toBe(offset + 7 < whole.items.length)
            expect(page.next === null, at).toBe(offset + 7 >= whole.items.length)
            // A page read by offset points at the same next page.
            expect(byOffset.next, at).toBe(page.next)
            if (page.next === null) break
            const cursor = decodeCursor(page.next)
            given.push(cursor)
            after = keyless ? encodeCursor({ sort: cursor.sort, id: cursor.id }) : page.next
          }
        }
      }
    }
    return given
  }

  /**
   * 30 projects in en, created one second apart, every second one in vi too. Each third has no
   * category, the others one of two (ties, broken by id). Every fourth is never published; the
   * others are published in another order than they were created, and each fifth of them has
   * a draft over its live version.
   */
  async function seedProjects(repo: ContentRepo): Promise<string[]> {
    const created: string[] = []
    for (let i = 0; i < 30; i++) {
      const locales: Record<string, Record<string, unknown>> = { en: { title: `Oak ${i}` } }
      if (i % 2 === 0) locales.vi = { title: `Oak vi ${i}` }
      const category = i % 3 === 0 ? null : i % 3 === 1 ? C1 : C2
      const doc = await repo.create('projects', { data: { category }, locales }, null)
      created.push(doc.id)
    }
    for (let k = 0; k < 30; k++) {
      const i = (k * 7) % 30
      if (i % 4 === 3) continue
      await repo.publish('projects', created[i] as string, 'all', null)
      if (i % 5 === 0) {
        await repo.update(
          'projects',
          created[i] as string,
          { locales: { en: { title: `Pine ${i}` } } },
          null,
        )
      }
    }
    return created
  }

  const sorts = ['-created_at', 'created_at', '-published_at', 'category']

  it('a cursor walk visits every entry once, in offset order', async () => {
    const repo = setup()
    await seedProjects(repo)
    const variants: Omit<ListQuery, 'sort'>[] = [
      { locale: 'en', version: 'live' },
      { locale: 'vi', version: 'live' },
      { locale: 'en', version: 'draft' },
    ]
    await expectWalks(
      config,
      'projects',
      variants.flatMap((v) => sorts.map((sort) => ({ ...v, sort }))),
    )
  })

  it('a cursor walk follows the offset order where some locale rows lack their sort copies', async () => {
    const repo = setup()
    const created = await seedProjects(repo)
    // Rows a Worker of the previous version wrote: no copies until the entry's next live write.
    // Eight in each locale, so that pages end on a NULL key and on one after it, either way.
    const stale = created.filter((_, i) => i % 4 === 0)
    const locales = (config.collections.get('projects') as ResolvedCollection).tables.locales
    await env.DB.prepare(
      `UPDATE ${locales} SET main__created_at = NULL, main__published_at = NULL ` +
        'WHERE entry_id IN (SELECT value FROM json_each(?))',
    )
      .bind(JSON.stringify(stale))
      .run()
    const queries = ['en', 'vi'].flatMap((locale) =>
      ['-created_at', 'created_at', '-published_at', 'published_at'].map((sort) => ({
        locale,
        version: 'live' as const,
        sort,
      })),
    )
    await expectWalks(config, 'projects', queries)
  })

  it('a cursor walk in a locale that falls back to the default one follows the offset order', async () => {
    await resetContent(env.DB, pagesConfig)
    const repo = new ContentRepo(env.DB, pagesConfig, { now: clock() })
    for (let i = 0; i < 20; i++) {
      const locales: Record<string, Record<string, unknown>> = { en: { title: `Oak ${i}` } }
      if (i % 3 === 0) locales.vi = { title: `Trang ${i}` }
      await repo.create('pages', { data: { weight: i % 4 === 0 ? null : i % 3 }, locales }, null)
    }
    await expectWalks(
      pagesConfig,
      'pages',
      ['-created_at', 'created_at', '-published_at', 'weight', '-weight'].map((sort) => ({
        locale: 'vi',
        version: 'live' as const,
        sort,
      })),
    )
  })

  it('a cursor walk by a text field equals the offset pages, with keys too long for a cursor', async () => {
    await resetContent(env.DB, notesConfig)
    const repo = new ContentRepo(env.DB, notesConfig, { now: clock() })
    // Ties, empty labels, and labels of 400 ASCII characters and more, and of multi-byte ones.
    const labels = [
      null,
      'short',
      null,
      'a'.repeat(400),
      'a'.repeat(450),
      'ể'.repeat(150),
      '😀'.repeat(120),
      `${'b'.repeat(420)}é`,
    ]
    for (let i = 0; i < 28; i++) {
      const locales: Record<string, Record<string, unknown>> = { en: { title: `Note ${i}` } }
      if (i % 4 !== 3) locales.vi = { title: `Ghi chú ${i}` }
      await repo.create('notes', { data: { label: labels[i % labels.length] }, locales }, null)
    }
    const given = await expectWalks(
      notesConfig,
      'notes',
      ['en', 'vi'].flatMap((locale) =>
        ['label', '-label'].map((sort) => ({ locale, version: 'live' as const, sort })),
      ),
    )
    // Some pages ended on a label too long for a cursor, which was then given without it.
    expect(given.some((c) => c.key === undefined)).toBe(true)
    expect(given.some((c) => typeof c.key === 'string' && c.key.length >= 400)).toBe(false)
    expect(given.some((c) => c.key === null)).toBe(true)
  })

  it('refuses a cursor without its key once its entry is gone', async () => {
    await resetContent(env.DB, notesConfig)
    const repo = new ContentRepo(env.DB, notesConfig, { now: clock() })
    const made: string[] = []
    for (let i = 0; i < 5; i++) {
      const label = `${'a'.repeat(400)}${i}`
      made.push(
        (await repo.create('notes', { data: { label }, locales: { en: { title: `N${i}` } } }, null))
          .id,
      )
    }
    const reader = readerOf(notesConfig)
    const read = async (q: Partial<ListQuery>) =>
      runRead(env.DB, listRead(reader, 'notes', { ...live(), sort: 'label', limit: 2, ...q }))
    const first = await read({})
    const next = first.next as string
    expect(decodeCursor(next).key).toBeUndefined()
    expect(ids(await read({ after: next }))).toEqual(made.slice(2, 4))
    await repo.delete('notes', made[1] as string, null)
    const e = await rejection(read({ after: next }))
    expect(e.code).toBe('bad_request')
    expect(e.message).toBe(
      'The entry this cursor points at is no longer in the list: read it again from the first page',
    )
  })

  it('refuses a cursor of another sort, and one with an offset or ids', async () => {
    const repo = setup()
    const created = await seedProjects(repo)
    const reader = readerOf(config)
    const read = async (q: Partial<ListQuery>) =>
      runRead(env.DB, listRead(reader, 'projects', { ...live(), ...q }))
    const next = (await read({ limit: 3 })).next as string
    expect(typeof next).toBe('string')
    const refused = async (q: Partial<ListQuery>) => {
      const e = await rejection(read(q))
      expect(e.code).toBe('bad_request')
      return e.message
    }
    expect(await refused({ after: next, sort: 'created_at' })).toBe(
      'This cursor belongs to sort "-created_at", not "created_at"',
    )
    expect(await refused({ after: next, offset: 3 })).toBe(
      'after cannot be combined with offset or ids',
    )
    // offset 0 is no offset.
    expect((await read({ after: next, offset: 0, limit: 3 })).items).toEqual(
      (await read({ offset: 3, limit: 3 })).items,
    )
    expect(await refused({ after: next, ids: ['a'] })).toBe(
      'after cannot be combined with offset or ids',
    )
    expect(await refused({ after: 'abc' })).toBe('Malformed cursor')
    // An ids list follows its ids, not a sort: it has no next page to point at.
    const byIds = await read({ ids: created.slice(0, 3), limit: 1 })
    expect(byIds.hasNext).toBe(true)
    expect(byIds.next).toBeNull()
  })
})

describe('a list of ids', () => {
  /** Ids that a match by text could mix up: one a prefix or an end of another, SQL and JSON marks. */
  const AWKWARD = ['ab', 'abc', 'b', 'a%', 'a_', 'a"b', 'a\\b', 'a\nb', '\\', '"', 'É', 'AB']

  /** Entries with the ids `AWKWARD`, then a few usual ones: some live, some drafted over. */
  async function seedIds(repo: ContentRepo): Promise<string[]> {
    const made: string[] = []
    for (const id of [...AWKWARD, 'id0000000001', 'id0000000002', 'id0000000003']) {
      vi.mocked(newId).mockReturnValueOnce(id)
      const n = made.length
      // Every third has no Vietnamese row; every fourth is never published.
      const locales = {
        en: { title: `Lamp ${n}`, slug: `lamp-${n}` },
        ...(n % 3 === 0 ? {} : { vi: { title: `Den ${n}`, slug: `den-${n}` } }),
      }
      const data = { featured: n % 2 === 0 }
      made.push(await project(repo, locales, data, n % 4 === 3 ? [] : Object.keys(locales)))
      if (n % 4 === 1) {
        await repo.update('projects', id, { locales: { en: { title: `Lamp ${n} new` } } }, null)
      }
    }
    expect(made.slice(0, AWKWARD.length)).toEqual(AWKWARD)
    return made
  }

  it('follows the order of the ids, whatever they hold, in every version, locale and page', async () => {
    await resetContent(env.DB, config)
    const repo = setup()
    const made = await seedIds(repo)
    // Unknown ids, some of which hold a known one with a mark of the JSON list around it.
    const unknown = ['"b', 'b"', '","b","', '\\"abc', 'nope', 'a', '', ',', '%', '[', ']']
    const asked: string[][] = [
      made,
      [...made].reverse(),
      [...unknown, ...made.slice(5), ...made.slice(0, 5)],
      made.flatMap((id, i) => [unknown[i % unknown.length] as string, id]).reverse(),
      // Repeats count once, at their first place.
      ['abc', 'ab', 'abc', 'b', 'ab', 'nope', 'nope', '"', '\\'],
      ['id0000000003', 'id0000000001', 'id0000000002'],
    ]
    const filters: Partial<ListQuery>[] = [{}, { where: { featured: true } }, { q: 'lamp' }]
    for (const locale of ['en', 'vi']) {
      for (const version of ['live', 'draft'] as const) {
        for (const filter of filters) {
          // What the list shows without ids, so what it may show with them.
          const all = await repo.list('projects', { locale, version, ...filter, limit: 100 })
          const shown = new Set(ids(all))
          for (const list of asked) {
            const label = JSON.stringify({ locale, version, filter, list })
            const expected = [...new Set(list)].filter((id) => shown.has(id))
            const query = { locale, version, ...filter, ids: list }
            for (const summary of [undefined, 'related'] as (Summary | undefined)[]) {
              const whole = await repo.list('projects', query, summary)
              expect(ids(whole), label).toEqual(expected)
              expect(whole.total, label).toBe(expected.length)
              const page = await repo.list('projects', { ...query, limit: 3, offset: 2 }, summary)
              expect(ids(page), label).toEqual(expected.slice(2, 5))
              expect(page.hasNext, label).toBe(expected.length > 5)
            }
            if (Object.keys(filter).length === 0) {
              const views = await repo.getViews('projects', list, locale, version)
              expect(
                views.map((v) => v.id),
                label,
              ).toEqual(expected)
            }
          }
        }
      }
    }
    // The admin list, of every entry.
    for (const list of asked) {
      const expected = [...new Set(list)].filter((id) => made.includes(id))
      expect(ids(await repo.listSummaries('projects', { ids: list }))).toEqual(expected)
      const page = await repo.listSummaries('projects', { ids: list, limit: 4, offset: 1 })
      expect(ids(page)).toEqual(expected.slice(1, 5))
      expect(page.total).toBe(expected.length)
      const published = await repo.listSummaries('projects', { ids: list, status: 'published' })
      expect(ids(published)).toEqual(
        expected.filter((id) => made.indexOf(id) % 4 === 0 || made.indexOf(id) % 4 === 2),
      )
    }
  })
})

/**
 * The draft view of one entry is the view the draft list shows of it, whether it is asked for by
 * its id or by its slug.
 */
describe('the draft view of one entry', () => {
  it('is the one the draft list shows, by id and by slug', async () => {
    await resetContent(env.DB, config)
    const repo = setup()
    const both = (n: string) => ({
      en: { title: n, slug: n },
      vi: { title: `${n} vi`, slug: `${n}-vi` },
    })
    const live = await project(repo, both('live'), { tags: [C1, C2] })
    const moved = await project(repo, both('moved'), { tags: [C1] })
    await repo.update(
      'projects',
      moved,
      { data: { tags: [C2] }, locales: { en: { title: 'Moved', slug: 'renamed' } } },
      null,
    )
    const draft = await project(repo, both('draft'), {}, [])
    const partly = await project(repo, both('partly'), {}, ['en'])
    const all = [live, moved, draft, partly]
    for (const locale of ['en', 'vi']) {
      const listed = await repo.list('projects', { locale, version: 'draft', sort: 'created_at' })
      expect(ids(listed)).toEqual(all)
      expect(await repo.getViews('projects', all, locale, 'draft')).toEqual(listed.items)
      for (const view of listed.items) {
        expect(await repo.getView('projects', { id: view.id }, locale, 'draft')).toEqual(view)
        const slug = String(view.fields.slug)
        expect(await repo.getView('projects', { slug }, locale, 'draft'), slug).toEqual(view)
      }
    }
    // The slug a draft replaced names no entry; one of the other locale does not either.
    expect(await repo.getView('projects', { slug: 'moved' }, 'en', 'draft')).toBeNull()
    expect(await repo.getView('projects', { slug: 'live-vi' }, 'en', 'draft')).toBeNull()
    // A draft that takes the slug of a live entry comes before it.
    await env.DB.prepare("UPDATE c_projects_locales__draft SET slug = 'live' WHERE entry_id = ?")
      .bind(draft)
      .run()
    expect((await repo.getView('projects', { slug: 'live' }, 'en', 'draft'))?.id).toBe(draft)
    expect((await repo.getView('projects', { slug: 'live' }, 'en', 'live'))?.id).toBe(live)
    // Two drafts may hold one slug until one is published: the lower id is shown, whole.
    const twin = await project(repo, both('live'), {}, [])
    const [low] = [draft, twin].sort()
    const view = await repo.getView('projects', { slug: 'live' }, 'en', 'draft')
    expect(view).toMatchObject({ id: low, fields: { slug: 'live' } })
  })

  it('falls back to the default locale, and finds a slug every locale shares', async () => {
    const cfg = resolveConfig(
      defineConfig({
        site: { url: 'https://example.test', name: 'Test Site' },
        locales: { default: 'en', available: ['en', 'vi'] },
        collections: [
          defineCollection('pages', {
            drafts: true,
            fallback: 'default',
            fields: { title: text({ localized: true }), slug: slug({ localized: true }) },
          }),
          defineCollection('events', {
            drafts: true,
            fields: { title: text({ localized: true }), code: slug() },
          }),
        ],
      }),
    )
    await resetContent(env.DB, cfg)
    const repo = new ContentRepo(env.DB, cfg, { now: clock() })
    const page = async (locales: Record<string, Record<string, unknown>>, publish: string[]) => {
      const { id } = await repo.create('pages', { locales }, null)
      if (publish.length > 0) await repo.publish('pages', id, publish, null)
      return id
    }
    const about = await page({ en: { title: 'About', slug: 'about' } }, ['en'])
    const contact = await page(
      { en: { title: 'Contact', slug: 'contact' }, vi: { title: 'Lien he', slug: 'lien-he' } },
      ['en'],
    )
    const found = async (slug: string, locale: string, version: 'live' | 'draft' = 'draft') => {
      const view = await repo.getView('pages', { slug }, locale, version)
      return view === null ? null : [view.id, view.locale]
    }
    expect(await found('about', 'vi')).toEqual([about, 'en'])
    expect(await found('lien-he', 'vi')).toEqual([contact, 'vi'])
    // It has a draft in vi, so its en row does not stand in for it; live, it has none.
    expect(await found('contact', 'vi')).toBeNull()
    expect(await found('contact', 'vi', 'live')).toEqual([contact, 'en'])
    // The requested locale's row comes before the default one's that holds the same slug.
    const other = await page({ vi: { title: 'Gioi thieu', slug: 'about' } }, [])
    expect(await found('about', 'vi')).toEqual([other, 'vi'])
    expect(await found('about', 'en')).toEqual([about, 'en'])

    const event = async (code: string, locales: string[], publish: boolean) => {
      const { id } = await repo.create(
        'events',
        { data: { code }, locales: Object.fromEntries(locales.map((l) => [l, { title: code }])) },
        null,
      )
      if (publish) await repo.publish('events', id, locales, null)
      return id
    }
    const opening = await event('opening', ['en', 'vi'], true)
    const closing = await event('closing', ['en'], false)
    const byCode = async (code: string, locale: string) =>
      (await repo.getView('events', { slug: code }, locale, 'draft'))?.id ?? null
    expect(await byCode('opening', 'vi')).toBe(opening)
    expect(await byCode('closing', 'en')).toBe(closing)
    expect(await byCode('closing', 'vi')).toBeNull()
    await env.DB.prepare("UPDATE c_events__draft SET code = 'opening' WHERE id = ?")
      .bind(closing)
      .run()
    // The draft comes first where it shows, and the live entry where it does not.
    expect(await byCode('opening', 'en')).toBe(closing)
    expect(await byCode('opening', 'vi')).toBe(opening)
  })
})

describe('full-text search', () => {
  it('finds published entries by unaccented words', async () => {
    const repo = setup()
    const id = await project(repo, { en: { title: 'Đảo bếp gỗ sồi' } })
    await project(repo, { en: { title: 'Lát gạch phòng tắm' } })

    const found = await repo.list('projects', live({ q: 'dao bep' }))
    expect(ids(found)).toEqual([id])
    expect(found.total).toBe(1)
    expect(ids(await repo.list('projects', live({ q: 'so' })))).toEqual([id])
    expect((await repo.list('projects', live({ q: 'dao bep', locale: 'vi' }))).total).toBe(0)
    for (const q of ['"', '  ']) {
      expect(await repo.list('projects', live({ q }))).toEqual({
        items: [],
        total: 0,
        hasNext: false,
        next: null,
      })
    }
  })

  it('finds draft content only in the draft version', async () => {
    const repo = setup()
    const draft = await project(repo, { en: { title: 'Đèn nháp' } }, {}, [])
    expect((await repo.list('projects', live({ q: 'den nhap' }))).total).toBe(0)
    const found = await repo.list('projects', { locale: 'en', version: 'draft', q: 'den nhap' })
    expect(ids(found)).toEqual([draft])

    // A published entry with a pending edit: live matches the old title, draft the new one.
    const edited = await project(repo, { en: { title: 'Bảng cũ' } })
    await repo.update('projects', edited, { locales: { en: { title: 'Bảng mới' } } }, null)
    const search = (version: 'live' | 'draft', q: string) =>
      repo.list('projects', { locale: 'en', version, q }).then(ids)
    expect(await search('live', 'bang cu')).toEqual([edited])
    expect(await search('live', 'bang moi')).toEqual([])
    expect(await search('draft', 'bang moi')).toEqual([edited])
    expect(await search('draft', 'bang cu')).toEqual([])
  })

  it('keeps the sort order', async () => {
    const repo = setup()
    const a = await project(repo, { en: { title: 'Đèn một' } })
    const b = await project(repo, { en: { title: 'Đèn hai' } })
    expect(ids(await repo.list('projects', live({ q: 'den' })))).toEqual([b, a])
    expect(ids(await repo.list('projects', live({ q: 'den', sort: 'created_at' })))).toEqual([a, b])
  })
})

describe('ftsQuery', () => {
  it('builds a prefix query from folded tokens', () => {
    expect(ftsQuery('  ')).toBeNull()
    expect(ftsQuery('a "b')).toBe('"a"* "b"*')
    expect(ftsQuery(' Đèn  HỘP ')).toBe('"den"* "hop"*')
    expect(ftsQuery('"')).toBeNull()
    expect(ftsQuery('1 2 3 4 5 6 7 8 9 10')).toBe('"1"* "2"* "3"* "4"* "5"* "6"* "7"* "8"*')
  })
})

describe('live locale rows (hreflang)', () => {
  const ctxOf = (cfg: typeof config) => ({
    db: env.DB,
    locales: cfg.locales,
    collection: (name: string) => cfg.collections.get(name) as ResolvedCollection,
  })
  const rowsOf = async (collection: string, entry: LiveEntry, cfg = config) =>
    runRead(env.DB, liveLocaleRowsRead(ctxOf(cfg), collection, entry))

  /**
   * What the whole live views gave hreflang: each locale whose live view is in that locale
   * itself, with its slug and whether its `seo` group holds `noindex: true`.
   */
  async function fromViews(repo: ContentRepo, collection: string, id: string, cfg = config) {
    const out = new Map<string, { slug: unknown; noindex: boolean }>()
    for (const l of cfg.locales.available) {
      const view = await repo.getView(collection, { id }, l, 'live')
      if (view === null || view.locale !== l) continue
      const slugField = cfg.collections.get(collection)?.slugField
      out.set(l, {
        slug: slugField == null ? null : view.fields[slugField],
        noindex: groupOf(view.fields.seo).noindex === true,
      })
    }
    return out
  }

  it('decides noindex and the slug as the whole live views did, for any stored seo', async () => {
    const repo = setup()
    // Invalid JSON reads as null, with a warning.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Stored `seo` values, as the column holds them, and whether they hide the locale: only a
    // JSON object whose `noindex` is the boolean true does.
    const stored: [string | null, boolean][] = [
      [null, false],
      ['{}', false],
      ['{"noindex":true}', true],
      ['{"noindex":false}', false],
      ['{"title":"T","noindex":true,"canonical":null}', true],
      ['{"noindex":"true"}', false],
      ['{"noindex":1}', false],
      ['{"noindex":null}', false],
      ['{"seo":{"noindex":true}}', false],
      ['[true]', false],
      ['"noindex"', false],
      ['true', false],
      ['{noindex:true}', false],
      ['not json', false],
    ]
    for (const [i, [seo, hides]] of stored.entries()) {
      const locale = i % 2 === 0 ? 'en' : 'vi'
      const id = await project(repo, { en: { title: `En ${i}` }, vi: { title: `Vi ${i}` } })
      await env.DB.prepare(
        'UPDATE c_projects_locales SET seo = ? WHERE entry_id = ? AND locale = ?',
      )
        .bind(seo, id, locale)
        .run()
      const expected = await fromViews(repo, 'projects', id)
      const got = await rowsOf('projects', { id })
      expect(got.id, String(seo)).toBe(id)
      expect(got.rows, String(seo)).toEqual(expected)
      const hidden = [...got.rows].filter(([, row]) => row.noindex).map(([l]) => l)
      expect(hidden, String(seo)).toEqual(hides ? [locale] : [])
    }
    warn.mockRestore()
  })

  it('lists only the locales published themselves, and picks the entry as getView does', async () => {
    const repo = setup()
    // English live; Vietnamese a draft only.
    const id = await project(repo, { en: { title: 'Hello' }, vi: { title: 'Xin chao' } }, {}, [
      'en',
    ])
    // A newer draft renames the live slug: the live one is read.
    await repo.update('projects', id, { locales: { en: { slug: 'renamed' } } }, null)
    const expected = new Map([['en', { slug: 'hello', noindex: false }]])
    expect(await fromViews(repo, 'projects', id)).toEqual(expected)
    expect((await rowsOf('projects', { id })).rows).toEqual(expected)
    // Picked by its live slug, or by its draft slug in the draft version (a preview).
    for (const entry of [
      { ref: { slug: 'hello' }, locale: 'en', version: 'live' },
      { ref: { slug: 'renamed' }, locale: 'en', version: 'draft' },
      { ref: { slug: 'xin-chao' }, locale: 'vi', version: 'draft' },
    ] as const) {
      expect(await rowsOf('projects', entry)).toEqual({ id, rows: expected })
    }
    // Missing in the live version, and a draft-only entry: no live row.
    expect(
      await rowsOf('projects', { ref: { slug: 'xin-chao' }, locale: 'vi', version: 'live' }),
    ).toEqual({ id: null, rows: new Map() })
    const draft = (await repo.create('projects', { locales: { en: { title: 'Draft' } } }, null)).id
    expect(await rowsOf('projects', { id: draft })).toEqual({ id: null, rows: new Map() })
    expect(
      await rowsOf('projects', { ref: { slug: 'draft' }, locale: 'en', version: 'draft' }),
    ).toEqual({ id: null, rows: new Map() })
  })

  it('lists every locale for a collection without localized fields', async () => {
    await resetContent(env.DB, sharedConfig)
    const repo = new ContentRepo(env.DB, sharedConfig, { now: clock() })
    const a = await repo.create('partners', { data: { name: 'Acme' } }, null)
    const expected = new Map([
      ['en', { slug: null, noindex: false }],
      ['vi', { slug: null, noindex: false }],
    ])
    expect(await fromViews(repo, 'partners', a.id, sharedConfig)).toEqual(expected)
    expect(await rowsOf('partners', { id: a.id }, sharedConfig)).toEqual({
      id: a.id,
      rows: expected,
    })
  })
})

describe('summary lists', () => {
  /**
   * Posts with drafts and locale fallback: a shared textarea before one rich text and a
   * localized one before another, relations, an image and a sortable number.
   */
  const postsConfig = resolveConfig(
    defineConfig({
      site: { url: 'https://example.test', name: 'Test Site' },
      locales: { default: 'en', available: ['en', 'vi', 'fr'] },
      collections: [
        defineCollection('posts', {
          drafts: true,
          fallback: 'default',
          fields: {
            title: text({ required: true, localized: true, searchable: true }),
            slug: slug({ localized: true, from: 'title' }),
            note: textarea(),
            intro: richText({ localized: true }),
            summary: textarea({ localized: true }),
            body: richText({ localized: true, searchable: true }),
            cover: image(),
            weight: number({ integer: true }),
            topic: relation('posts'),
            related: relation('posts', { many: true }),
          },
        }),
      ],
    }),
  )
  const col = postsConfig.collections.get('posts') as ResolvedCollection
  const para = (text: string) => ({
    doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  })
  /** Summaries that `entryDescription` takes, or skips for the next field. */
  const SUMMARIES = [undefined, '', '  ', 'Plain words.', '　数据', ' 　', ' x ']

  it('a summary list is the whole list, in its order, with only its summary fields', async () => {
    await resetContent(env.DB, postsConfig)
    const repo = new ContentRepo(env.DB, postsConfig, { now: clock() })
    const created: string[] = []
    for (let i = 0; i < 21; i++) {
      const summary = SUMMARIES[i % SUMMARIES.length]
      const en = {
        title: `Post ${i}`,
        ...(i % 3 === 0 ? { intro: para(`Intro ${i}.`) } : {}),
        ...(summary === undefined ? {} : { summary }),
        body: para(`Story ${i}, told at length.`),
      }
      // Some in Vietnamese too; French always falls back to English.
      const locales = i % 2 === 0 ? { en, vi: { title: `Bai ${i}`, body: para('Chuyen') } } : { en }
      const post = await repo.create(
        'posts',
        {
          data: {
            weight: i % 4,
            ...(i % 5 === 0 ? { note: `Note ${i}` } : {}),
            ...(created.length > 0 ? { topic: created[0], related: created.slice(-2) } : {}),
          },
          locales,
        },
        null,
      )
      created.push(post.id)
      // Every seventh is never published; every fourth gets a draft over its live rows.
      if (i % 7 !== 6) await repo.publish('posts', post.id, 'all', null)
      if (i % 4 === 1) {
        await repo.update('posts', post.id, { locales: { en: { title: `Draft ${i}` } } }, null)
      }
    }

    const queries: Partial<ListQuery>[] = [
      {},
      { sort: 'created_at', limit: 5, offset: 5 },
      { sort: '-weight', limit: 4, offset: 8, count: false, peek: true },
      { sort: 'published_at', limit: 3, count: false },
      { where: { weight: 2 } },
      { q: 'story', limit: 6, count: false, peek: true },
      { ids: [created[3], created[0], created[12], created[6]] as string[] },
    ]
    const pick = (fields: Record<string, unknown>, names: string[]) =>
      Object.fromEntries(names.filter((n) => Object.hasOwn(fields, n)).map((n) => [n, fields[n]]))
    for (const locale of ['en', 'vi', 'fr']) {
      for (const version of ['live', 'draft'] as const) {
        for (const extra of queries) {
          const query: ListQuery = { locale, version, ...extra }
          const label = JSON.stringify(query)
          const whole = await repo.list('posts', query)
          expect(whole.items.length, label).toBeGreaterThan(0)
          for (const summary of ['related', 'described'] as Summary[]) {
            const names = summaryFields(col, summary)
            const read = await repo.list('posts', query, summary)
            expect(read.total, label).toBe(whole.total)
            expect(read.hasNext, label).toBe(whole.hasNext)
            if (summary === 'related') {
              const expected = whole.items.map((v) => ({ ...v, fields: pick(v.fields, names) }))
              expect(read.items, label).toEqual(expected)
              continue
            }
            // The rich text a description may use, as its document; the rest as related.
            expect(
              read.items.map((v) => [v.id, v.locale, entryDescription(col, v.fields)]),
              label,
            ).toEqual(whole.items.map((v) => [v.id, v.locale, entryDescription(col, v.fields)]))
            const plain = names.filter((n) => col.fields[n]?.kind !== 'richText')
            expect(
              read.items.map((v) => pick(v.fields, plain)),
              label,
            ).toEqual(whole.items.map((v) => pick(v.fields, plain)))
          }
        }
      }
    }
  })

  it('reads no relation row, and no rich-text HTML', async () => {
    await resetContent(env.DB, postsConfig)
    const repo = new ContentRepo(env.DB, postsConfig, { now: clock() })
    const a = await repo.create(
      'posts',
      { locales: { en: { title: 'A', body: para('A.') } } },
      null,
    )
    await repo.publish('posts', a.id, 'all', null)
    const sql: string[] = []
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (q: string) => {
            sql.push(q)
            return target.prepare(q)
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const counted = new ContentRepo(db, postsConfig, { now: clock() })
    for (const summary of ['related', 'described'] as Summary[]) {
      sql.length = 0
      const { items } = await counted.list('posts', { locale: 'en', version: 'live' }, summary)
      expect(items.map((v) => v.id)).toEqual([a.id])
      // The page and its locale rows in one statement, then the total.
      expect(sql).toHaveLength(2)
      expect(sql.join('\n')).not.toContain('__html')
      expect(sql.join('\n')).not.toContain('r_posts__related')
    }
  })
})

describe("relations within D1's compound limit", () => {
  const cat = (n: number) => `cat${String(n).padStart(9, '0')}`

  /** A drafted collection with `n` many-relation fields `r0`…`r{n-1}`. */
  /**
   * A drafted collection with `n` many-relation fields `r0`…`r{n-1}`; with `single`, `panels`
   * with localized single relations instead, both collections falling back to the default
   * locale.
   */
  function relationsConfig(n: number, single = false) {
    const fields: Record<string, ReturnType<typeof relation> | ReturnType<typeof text>> = {
      title: text({ required: true, localized: true }),
    }
    for (let i = 0; i < n; i++) {
      fields[`r${i}`] = relation('categories', single ? { localized: true } : { many: true })
    }
    const fallback = single ? 'default' : 'hide'
    return resolveConfig(
      defineConfig({
        site: { url: 'https://example.test', name: 'Test Site' },
        locales: { default: 'en', available: ['en', 'vi'] },
        collections: [
          defineCollection(single ? 'panels' : 'boards', { drafts: true, fallback, fields }),
          defineCollection('categories', { fallback, fields: { name: text({ localized: true }) } }),
        ],
      }),
    )
  }

  /** Relation values for entry `e` (`shift` changes them for a draft): distinct, out of order. */
  function relations(n: number, e: number, shift = 0): Record<string, string[]> {
    const data: Record<string, string[]> = {}
    for (let i = 0; i < n; i++) {
      const base = e * 100 + i * 10 + shift
      data[`r${i}`] = [cat(base + 3), cat(base + 1), cat(base + 2)]
    }
    return data
  }

  it('refuses a summary statement of more parts than D1 allows', () => {
    const col = config.collections.get('projects')
    if (col === undefined) throw new Error('missing projects')
    const ctx = { db: env.DB, locales: config.locales, collection: () => col }
    const part = { where: { sql: [], params: [] }, order: 'm.id', limit: 1 }
    expect(() => summaryStatement(ctx, col, Array(5).fill(part))).not.toThrow()
    expect(() => summaryStatement(ctx, col, Array(6).fill(part))).toThrow(/at most 5 parts/)
  })

  for (const n of [3, 6]) {
    it(`reads ${n} relation fields of live and draft entries`, async () => {
      const cfg = relationsConfig(n)
      await resetContent(env.DB, cfg)
      const repo = new ContentRepo(env.DB, cfg, { now: clock() })
      const create = async (e: number) =>
        (
          await repo.create(
            'boards',
            { data: relations(n, e), locales: { en: { title: `B${e}` } } },
            null,
          )
        ).id
      // Published; published with a pending draft; and two draft-only entries.
      const published = await create(1)
      await repo.publish('boards', published, ['en'], null)
      const drafted = await create(2)
      await repo.publish('boards', drafted, ['en'], null)
      await repo.update('boards', drafted, { data: relations(n, 2, 5) }, null)
      const draftOnly = [await create(3), await create(4)]

      const expected = new Map([
        [published, relations(n, 1)],
        [drafted, relations(n, 2, 5)],
        [draftOnly[0], relations(n, 3)],
        [draftOnly[1], relations(n, 4)],
      ])
      const draftList = await repo.list('boards', {
        locale: 'en',
        version: 'draft',
        sort: 'created_at',
      })
      expect(ids(draftList)).toEqual([published, drafted, ...draftOnly])
      for (const item of draftList.items) {
        expect(item.fields).toMatchObject(expected.get(item.id) as Record<string, string[]>)
      }

      const liveList = await repo.list('boards', {
        locale: 'en',
        version: 'live',
        sort: 'created_at',
      })
      expect(ids(liveList)).toEqual([published, drafted])
      expect(liveList.items[0]?.fields).toMatchObject(relations(n, 1))
      expect(liveList.items[1]?.fields).toMatchObject(relations(n, 2))

      const view = await repo.getView('boards', { id: drafted }, 'en', 'draft')
      expect(view?.fields).toMatchObject(relations(n, 2, 5))
    })
  }

  for (const n of [3, 6, MAX_TARGET_FIELDS]) {
    it(`reads the relation targets of ${n} relation fields in one statement, cut in field order`, async () => {
      const cfg = relationsConfig(n)
      await resetContent(env.DB, cfg)
      const repo = new ContentRepo(env.DB, cfg, { now: clock() })
      const cats: string[] = []
      for (let i = 0; i < 4; i++) {
        const created = await repo.create(
          'categories',
          { locales: { en: { name: `C${i}` } } },
          null,
        )
        cats.push(created.id)
      }
      // Field i holds two categories, the second one repeated by the next field.
      const data: Record<string, string[]> = {}
      for (let i = 0; i < n; i++) data[`r${i}`] = [cats[i % 4], cats[(i + 1) % 4]] as string[]
      const board = await repo.create('boards', { data, locales: { en: { title: 'B' } } }, null)
      await repo.publish('boards', board.id, ['en'], null)
      const ctx = {
        db: env.DB,
        locales: cfg.locales,
        collection: (c: string) => cfg.collections.get(c) as ResolvedCollection,
      }
      const order = Object.values(data).flat()
      for (const limit of [1, 2, 3, 5, 2 * n, 150]) {
        const read = relationTargetsRead(ctx, 'boards', { id: board.id }, 'en', 'categories', limit)
        const { views } = await runRead(env.DB, read)
        const got = [...new Set(views.map((v) => v.id))].sort()
        expect(got, `${limit}`).toEqual([...new Set(order.slice(0, limit))].sort())
      }
    })
  }

  it(`reads the localized single relations of ${MAX_TARGET_FIELDS} fields in a fallback locale`, async () => {
    const cfg = relationsConfig(MAX_TARGET_FIELDS, true)
    await resetContent(env.DB, cfg)
    const repo = new ContentRepo(env.DB, cfg, { now: clock() })
    const cats: string[] = []
    for (let i = 0; i < 4; i++) {
      const created = await repo.create('categories', { locales: { en: { name: `C${i}` } } }, null)
      cats.push(created.id)
    }
    const en: Record<string, string> = { title: 'B' }
    for (let i = 0; i < MAX_TARGET_FIELDS; i++) en[`r${i}`] = cats[i % 4] as string
    const panel = await repo.create('panels', { locales: { en } }, null)
    await repo.publish('panels', panel.id, ['en'], null)
    const ctx = {
      db: env.DB,
      locales: cfg.locales,
      collection: (c: string) => cfg.collections.get(c) as ResolvedCollection,
    }
    const order = Object.values(en).slice(1)
    for (const limit of [1, 3, 5]) {
      // Vietnamese falls back to the English row, and its relations.
      const read = relationTargetsRead(ctx, 'panels', { id: panel.id }, 'vi', 'categories', limit)
      const { views } = await runRead(env.DB, read)
      const got = [...new Set(views.map((v) => v.id))].sort()
      expect(got, `${limit}`).toEqual([...new Set(order.slice(0, limit))].sort())
    }
  })

  it(`refuses the relation targets of more than ${MAX_TARGET_FIELDS} relation fields in one statement`, () => {
    const cfg = relationsConfig(MAX_TARGET_FIELDS + 1)
    const ctx = {
      db: env.DB,
      locales: cfg.locales,
      collection: (c: string) => cfg.collections.get(c) as ResolvedCollection,
    }
    expect(() => relationTargetsRead(ctx, 'boards', { id: 'x' }, 'en', 'categories', 5)).toThrow(
      /At most 10 relation fields/,
    )
  })

  /**
   * The deepest statement a page batch holds on real D1: an item whose collection has
   * `MAX_TARGET_FIELDS` relation fields of every kind (many, shared single, localized single),
   * the last of them the only one that points at `kinds`, read in a locale both the item and
   * its targets fall back from. D1 refuses a statement nested much deeper ("VIEWs and/or
   * subqueries nested too deep"); a test double would not.
   */
  it(`renders an item with ${MAX_TARGET_FIELDS} relation fields, the last a localized single relation, in one D1 batch`, async () => {
    const str = (v: unknown) => (typeof v === 'string' ? v : '')
    const theme = defineTheme({
      layout: ({ children }) => children,
      routes: {
        'cards:item': {
          load: async (q, ctx) => {
            const last = ctx.entry?.fields.r9
            const first = ctx.entry?.fields.r0
            return {
              last: typeof last === 'string' ? await q.get('kinds', { id: last }) : null,
              first: Array.isArray(first) ? await q.getMany('labels', first as string[]) : [],
            }
          },
          view: ({ data }) =>
            html`<p class="last">${str((data.last as { fields: { name?: unknown } } | null)?.fields.name)}</p>
              <ul>
                ${(data.first as { fields: { name?: unknown } }[]).map(
                  (t) => html`<li>${str(t.fields.name)}</li>`,
                )}
              </ul>`,
        },
      },
      notFound: () => null,
    })
    const fields = {
      title: text({ required: true, localized: true }),
      slug: slug({ localized: true, from: 'title' }),
      r0: relation('labels', { many: true }),
      r1: relation('labels', { many: true }),
      r2: relation('labels'),
      r3: relation('labels'),
      r4: relation('labels', { localized: true }),
      r5: relation('labels', { localized: true }),
      r6: relation('labels', { localized: true }),
      r7: relation('labels', { many: true }),
      r8: relation('labels', { localized: true }),
      r9: relation('kinds', { localized: true }),
    }
    const input = defineConfig({
      site: { url: 'https://example.test', name: 'Test Site' },
      locales: { default: 'en', available: ['en', 'vi'] },
      collections: [
        defineCollection('cards', {
          fallback: 'default',
          access: { read: 'public' },
          routes: { item: '/cards/:slug' },
          fields,
        }),
        defineCollection('labels', {
          fallback: 'default',
          fields: { name: text({ localized: true }) },
        }),
        defineCollection('kinds', {
          fallback: 'default',
          fields: { name: text({ localized: true }) },
        }),
      ],
      theme,
    })
    const cfg = resolveConfig(input)
    const relationFields = Object.values(cfg.collections.get('cards')?.fields ?? {}).filter(
      (def) => def.kind === 'relation',
    )
    expect(relationFields).toHaveLength(MAX_TARGET_FIELDS)
    await resetContent(env.DB, cfg)
    const repo = new ContentRepo(env.DB, cfg, { now: clock() })
    const named = async (collection: string, name: string) =>
      (await repo.create(collection, { locales: { en: { name } } }, null)).id
    const labels: string[] = []
    for (let i = 0; i < 4; i++) labels.push(await named('labels', `Label ${i}`))
    const kind = await named('kinds', 'The kind')
    // English only: Vietnamese falls back to it, its localized relations included.
    const card = await repo.create(
      'cards',
      {
        data: {
          r0: [labels[1], labels[0]],
          r1: [labels[2]],
          r2: labels[3],
          r3: labels[0],
          r7: [labels[1]],
        },
        locales: {
          en: {
            title: 'Deep card',
            slug: 'deep-card',
            r4: labels[0],
            r5: labels[1],
            r6: labels[2],
            r8: labels[3],
            r9: kind,
          },
        },
      },
      null,
    )
    // Collections without drafts are live as saved.
    expect(card.id).toBeTruthy()

    const noCache = {
      match: async () => undefined,
      put: async () => {},
      delete: async () => false,
    } as unknown as Cache
    const app = createApp(input, { now: clock(), cache: noCache })
    for (const path of ['/cards/deep-card', '/vi/cards/deep-card']) {
      const counted = countDb(env.DB)
      const ctx = createExecutionContext()
      const res = await app.request(
        `https://example.test${path}`,
        {},
        { ...env, DB: counted.db },
        ctx,
      )
      const body = await res.text()
      await waitOnExecutionContext(ctx)
      expect(res.status, path).toBe(200)
      expect(body, path).toContain('<p class="last">The kind</p>')
      expect(body.match(/<li>[^<]*<\/li>/g), path).toEqual(['<li>Label 1</li>', '<li>Label 0</li>'])
      // One batch, and in it the read of the targets of all ten fields (`f` 0 to 9).
      expect(
        counted.log().map((call) => call.method),
        path,
      ).toEqual(['batch'])
      const sql = counted.log()[0]?.sql ?? []
      expect(
        sql.some((s) => s.includes('SELECT 9 AS f') && s.includes('SELECT 0 AS f')),
        path,
      ).toBe(true)
    }
  })
})

describe('the media of a summary list', () => {
  const mediaConfig = resolveConfig(
    defineConfig({
      site: { url: 'https://example.test', name: 'Test Site' },
      locales: { default: 'en', available: ['en', 'vi', 'fr'] },
      collections: [
        defineCollection('summedia', {
          drafts: true,
          fallback: 'default',
          fields: {
            title: text({ required: true, localized: true }),
            cover: image(),
            badge: image({ localized: true }),
            gallery: images(),
            meta: group({ logo: image(), pics: images(), deep: group({ icon: image() }) }),
            body: richText({ localized: true }),
          },
        }),
      ],
    }),
  )
  const m = (n: number) => `med${String(n).padStart(9, '0')}`

  /**
   * Only the media a summary's own fields hold, in the read's version and the locale its view
   * uses (the default locale's, for a locale the entry has no row in): not the body's images,
   * the other version's cover or the other locale's badge, though the entry's usage rows list
   * them all. An id that names no item gives a row with null columns, as the usage rows did, so
   * the resolver takes it as looked up and reads nothing more.
   */
  it('reads only the media its fields hold, in its version and locale', async () => {
    await resetContent(env.DB, mediaConfig)
    for (let n = 1; n <= 10; n++) {
      await env.DB.prepare(
        'INSERT INTO np_media (id, kind, mime, filename, size, width, height, variants, ' +
          "file_key, alt, search, created_by, created_at, updated_at) VALUES (?, 'image', " +
          "'image/webp', 'x.webp', 10, 800, 600, '[]', NULL, '{}', 'x', NULL, ?, ?)",
      )
        .bind(m(n), tick(0), tick(0))
        .run()
    }
    const repo = new ContentRepo(env.DB, mediaConfig, { now: clock() })
    const body = {
      doc: {
        type: 'doc',
        content: [{ type: 'image', mediaId: m(7) }],
      },
    } as unknown as { doc: RichTextDoc }
    const entry = await repo.create(
      'summedia',
      {
        data: {
          cover: m(1),
          gallery: [m(4), m(11)],
          meta: { logo: m(5), pics: [m(6)], deep: { icon: m(10) } },
        },
        locales: { en: { title: 'A', badge: m(2), body }, vi: { title: 'A', badge: m(3) } },
      },
      null,
    )
    await repo.publish('summedia', entry.id, 'all', null)
    await repo.update('summedia', entry.id, { data: { cover: m(8) } }, null)
    await env.DB.prepare(
      'INSERT INTO np_media_usage (media_id, collection, entry_id) ' +
        "SELECT value, 'summedia', ? FROM json_each(?)",
    )
      .bind(entry.id, JSON.stringify(Array.from({ length: 10 }, (_, n) => m(n + 1))))
      .run()
    const ctx = {
      db: env.DB,
      locales: mediaConfig.locales,
      collection: (name: string) => mediaConfig.collections.get(name) as ResolvedCollection,
    }
    const read = async (locale: string, version: 'live' | 'draft') => {
      const page = await runRead(
        env.DB,
        listRead(ctx, 'summedia', { locale, version }, { summary: 'related', media: true }),
      )
      expect(page.items.map((v) => v.id)).toEqual([entry.id])
      const rows = page.media?.rows ?? []
      // Each row is the item's record, as the resolver's own lookup gives it (null columns for
      // the id that names no item).
      for (const row of rows) expect(row.id).toBe(row.media_id === m(11) ? null : row.media_id)
      return rows.map((row) => String(row.media_id)).sort()
    }
    const shared = [m(4), m(5), m(6), m(10), m(11)]
    expect(await read('en', 'live')).toEqual([m(1), m(2), ...shared].sort())
    expect(await read('vi', 'live')).toEqual([m(1), m(3), ...shared].sort())
    // No fr row: the view falls back to en, and so do its media.
    expect(await read('fr', 'live')).toEqual([m(1), m(2), ...shared].sort())
    expect(await read('en', 'draft')).toEqual([m(2), ...shared, m(8)].sort())
  })
})
