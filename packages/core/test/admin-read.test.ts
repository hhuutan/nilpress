import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context } from 'hono'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineCollection, defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { type ResolvedCollection, resolveConfig } from '../src/content/resolve'
import { countEntries } from '../src/content/summaries'
import type { CollectionCounts, EntryDocument } from '../src/content/types'
import { images, select, text, textarea } from '../src/fields/builders'
import { attachments, defineForm, phone } from '../src/forms/define'
import { SubmissionStore } from '../src/forms/store'
import * as core from '../src/index'
import * as shared from '../src/shared'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const quote = defineForm('quote', {
  fields: {
    name: text(),
    job: select(['kitchen', 'bathroom']),
    phone: phone(),
    message: textarea(),
    photos: attachments(),
  },
  statuses: { new: 'New', contacted: 'Contacted' },
})

/** The fixture with a theme, a `photos` field on projects and a quote form. */
const input = defineConfig({
  ...testConfig,
  theme: testTheme,
  collections: (testConfig.collections ?? []).map((c) =>
    c.name === 'projects' ? { ...c, fields: { ...c.fields, photos: images() } } : c,
  ),
  forms: [quote],
})
const config = resolveConfig(input)
const noThemeInput = defineConfig({ ...input, theme: undefined })
const form = config.forms.get('quote') as NonNullable<ReturnType<typeof config.forms.get>>

const SITE = 'https://example.test'
const OWNER = '*'
const PUBLISHER = 'projects.*,categories.*,contact-info.*'
const EDITOR = 'projects.read,projects.create,projects.update,categories.update'
const VIEWER = 'projects.read'
const M1 = 'media0000001'
const M2 = 'media0000002'
const C1 = 'categ0000001'

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}
const db = env.DB
const repo = new ContentRepo(db, config, { now })

/** `x-test-perms: a,b` → a user (`x-test-user`, else `user-1`) holding those; else anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  const permissions = new Set(header.split(',').filter((p) => p !== ''))
  return { kind: 'user', id: c.req.header('x-test-user') ?? 'user-1', permissions }
}

let cacheCount = 0
async function appFor(configInput = input) {
  cacheCount += 1
  return createApp(configInput, {
    cache: await caches.open(`admin-read-${cacheCount}`),
    resolvePrincipal: async (c) => principalFromHeader(c),
    now,
  })
}

type Call = { perms?: string; user?: string; body?: unknown; db?: D1Database; app?: App }
type App = Awaited<ReturnType<typeof appFor>>
// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Result = { status: number; body: any }

let app: App

/** A request through the app; after-response work has finished when it returns. */
async function call(method: string, path: string, opts: Call = {}): Promise<Result> {
  const headers: Record<string, string> = { origin: SITE }
  if (opts.perms !== undefined) headers['x-test-perms'] = opts.perms
  if (opts.user !== undefined) headers['x-test-user'] = opts.user
  const body = opts.body === undefined ? null : JSON.stringify(opts.body)
  if (body !== null) headers['content-type'] = 'application/json'
  const bindings = opts.db === undefined ? env : { ...env, DB: opts.db }
  const ctx = createExecutionContext()
  const res = await (opts.app ?? app).request(
    `${SITE}/api/v1${path}`,
    { method, headers, body },
    bindings,
    ctx,
  )
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  return { status: res.status, body: text === '' ? null : JSON.parse(text) }
}

const ids = (items: { id: string }[]) => items.map((i) => i.id)
const sortedIds = (items: { id: string }[]) => ids(items).sort()

async function project(
  locales: Record<string, Record<string, unknown>>,
  actor = 'user-1',
  data: Record<string, unknown> = {},
): Promise<EntryDocument> {
  return repo.create('projects', { locales, data }, actor)
}

beforeEach(async () => {
  await resetContent(db, config)
  app = await appFor()
})

describe('EntryDocument', () => {
  it('names the shared fields changed since the last publish', async () => {
    const created = await project({ en: { title: 'Lamp', slug: 'lamp' } }, 'u1', {
      photos: [M1],
    })
    expect(created.sharedChangedFields).toEqual([])
    const published = await repo.publish('projects', created.id, ['en'], 'u1')
    expect(published.sharedChangedFields).toEqual([])

    const localeOnly = await repo.update(
      'projects',
      created.id,
      { locales: { en: { title: 'Lamp 2' } } },
      'u1',
    )
    expect(localeOnly.sharedChangedFields).toEqual([])
    expect(localeOnly.sharedChanged).toBe(false)
    expect(await repo.getDocument('projects', created.id)).toEqual(localeOnly)

    const photos = await repo.update('projects', created.id, { data: { photos: [M1, M2] } }, 'u1')
    expect(photos.sharedChangedFields).toEqual(['photos'])
    expect(photos.sharedChanged).toBe(true)
    expect(await repo.getDocument('projects', created.id)).toEqual(photos)

    const tags = await repo.update('projects', created.id, { data: { tags: [C1] } }, 'u1')
    expect(tags.sharedChangedFields).toEqual(['tags', 'photos'])

    const reverted = await repo.update(
      'projects',
      created.id,
      { data: { photos: [M1], tags: [] } },
      'u1',
    )
    expect(reverted.sharedChangedFields).toEqual([])
    expect(reverted.sharedChanged).toBe(false)
    expect(await repo.getDocument('projects', created.id)).toEqual(reverted)
  })

  it('gives each locale its dates, the last publish and who asked for review', async () => {
    const created = await project({ en: { title: 'Lamp', slug: 'lamp' } }, 'writer')
    expect(created.lastPublish).toBeNull()
    expect(created.reviewRequestedBy).toBeNull()
    const published = await repo.publish('projects', created.id, ['en'], 'publisher')
    const publishedAt = published.localeDates.en?.publishedAt
    expect(publishedAt).toEqual(expect.any(String))

    const doc = await repo.update(
      'projects',
      created.id,
      { locales: { vi: { title: 'Đèn', slug: 'den' } } },
      'writer',
    )
    expect(doc.localeDates).toEqual({
      en: { publishedAt, draftUpdatedAt: null },
      vi: { publishedAt: null, draftUpdatedAt: doc.updatedAt },
    })
    expect(doc.lastPublish).toEqual({ at: published.updatedAt, by: 'publisher' })

    const reviewed = await repo.requestReview('projects', created.id, 'writer')
    expect(reviewed.reviewRequestedBy).toBe('writer')
    expect(await repo.getDocument('projects', created.id)).toEqual(reviewed)
  })
})

/** Four entries: never published, published, published then edited, and `vi` only. */
async function fourEntries() {
  const draftOnly = await project({ en: { title: 'Draft only', slug: 'draft-only' } })
  const published = await project({ en: { title: 'Published', slug: 'published' } })
  await repo.publish('projects', published.id, ['en'], 'user-1')
  const changed = await project({ en: { title: 'Changed', slug: 'changed' } })
  await repo.publish('projects', changed.id, ['en'], 'user-1')
  await repo.update('projects', changed.id, { locales: { en: { title: 'Changed 2' } } }, 'user-1')
  const viOnly = await project({ vi: { title: 'Chỉ tiếng Việt', slug: 'chi-tieng-viet' } })
  return { draftOnly, published, changed, viOnly }
}

describe('GET /collections/:c?locale=*', () => {
  it('needs an editor', async () => {
    expect((await call('GET', '/collections/projects?locale=*')).status).toBe(401)
    expect((await call('GET', '/collections/projects?locale=*', { perms: VIEWER })).status).toBe(
      403,
    )
  })

  it('gives every entry the status of its document', async () => {
    const e = await fourEntries()
    const res = await call('GET', '/collections/projects?locale=*', { perms: EDITOR })
    expect(res.status).toBe(200)
    expect(res.body.total).toBe(4)
    expect(res.body.items).toHaveLength(4)
    for (const item of res.body.items) {
      const doc = (await repo.getDocument('projects', item.id)) as EntryDocument
      expect(item.status, item.title).toEqual(doc.status)
      expect(item.sharedChanged).toBe(doc.sharedChanged)
      expect(item.updatedAt).toBe(doc.updatedAt)
    }
    // Newest edit first.
    expect(ids(res.body.items)).toEqual([e.viOnly.id, e.changed.id, e.published.id, e.draftOnly.id])
    const vi = res.body.items[0]
    expect(vi).toEqual({
      id: e.viOnly.id,
      collection: 'projects',
      title: 'Chỉ tiếng Việt',
      slug: 'chi-tieng-viet',
      shared: { featured: null, category: null },
      status: { vi: 'draft' },
      sharedChanged: false,
      updatedAt: e.viOnly.updatedAt,
      updatedBy: 'user-1',
      reviewRequestedAt: null,
      reviewRequestedBy: null,
    })
    expect(res.body.items[1].title).toBe('Changed 2')
  })

  it('marks shared changes as the document does', async () => {
    const C2 = 'categ0000002'
    const e = await project({ en: { title: 'Lamp', slug: 'lamp' } }, 'u1', { tags: [C1, C2] })
    await repo.publish('projects', e.id, ['en'], 'u1')
    const summaryOf = async () => {
      const res = await call('GET', `/collections/projects?locale=*&ids=${e.id}`, { perms: EDITOR })
      return res.body.items[0]
    }
    const check = async (data: Record<string, unknown>, expected: string[]) => {
      const doc = await repo.update('projects', e.id, { data }, 'u1')
      expect(doc.sharedChangedFields).toEqual(expected)
      expect((await summaryOf()).sharedChanged, JSON.stringify(data)).toBe(expected.length > 0)
    }
    await check({ featured: true }, ['featured'])
    await check({ featured: null }, [])
    await check({ tags: [C2, C1] }, ['tags'])
    await check({ tags: [C1] }, ['tags'])
    await check({ tags: [C1, C2] }, [])
    await check({ cover: M1 }, ['cover'])
  })

  it('filters by locale and by status', async () => {
    const e = await fourEntries()
    const list = async (query: string) => {
      const res = await call('GET', `/collections/projects?locale=*&${query}`, { perms: EDITOR })
      expect(res.status, query).toBe(200)
      return sortedIds(res.body.items)
    }
    expect(await list('hasLocale=vi')).toEqual([e.viOnly.id])
    expect(await list('hasLocale=en')).toEqual(
      [e.draftOnly.id, e.published.id, e.changed.id].sort(),
    )
    expect(await list('status=unpublished')).toEqual(
      [e.draftOnly.id, e.changed.id, e.viOnly.id].sort(),
    )
    expect(await list('status=published')).toEqual([e.published.id])
    expect(await list('status=unpublished&hasLocale=en')).toEqual(
      [e.draftOnly.id, e.changed.id].sort(),
    )
    expect(await list('q=changed')).toEqual([e.changed.id])
    expect(await list('q=tieng')).toEqual([e.viOnly.id])
    const bad = await call('GET', '/collections/projects?locale=*&status=nope', { perms: EDITOR })
    expect(bad.status).toBe(400)
    const noSearch = await call('GET', '/collections/categories?locale=*&q=x', { perms: EDITOR })
    expect(noSearch.status).toBe(400)
  })
})

describe('GET /collections/:c/counts', () => {
  const counts = async (path = '/collections/projects/counts') => {
    const res = await call('GET', path, { perms: EDITOR })
    expect(res.status).toBe(200)
    return res.body as CollectionCounts
  }
  const listed = async (query: string) => {
    const res = await call('GET', `/collections/projects?locale=*&count=true&${query}`, {
      perms: EDITOR,
    })
    return res.body.total as number
  }

  it('needs an editor', async () => {
    expect((await call('GET', '/collections/projects/counts')).status).toBe(401)
    expect((await call('GET', '/collections/projects/counts', { perms: VIEWER })).status).toBe(403)
  })

  it('is not for singletons or unknown collections', async () => {
    expect((await call('GET', '/collections/contact-info/counts', { perms: OWNER })).status).toBe(
      404,
    )
    expect((await call('GET', '/collections/nope/counts', { perms: OWNER })).status).toBe(404)
  })

  it('counts an empty collection', async () => {
    expect(await counts()).toEqual({
      total: 0,
      notLive: 0,
      inReview: 0,
      published: 0,
      missing: { en: 0, vi: 0 },
    })
  })

  it('agrees with the filters of the admin list', async () => {
    const e = await fourEntries()
    // A shared-only change on a published entry, and a review request on a draft.
    const sharedOnly = await project({ en: { title: 'Shared', slug: 'shared' } })
    await repo.publish('projects', sharedOnly.id, ['en'], 'user-1')
    await repo.update('projects', sharedOnly.id, { data: { featured: true } }, 'user-1')
    await repo.requestReview('projects', e.draftOnly.id, 'writer')

    const c = await counts()
    expect(c.total).toBe(5)
    expect(c.notLive).toBe(await listed('status=unpublished'))
    expect(c.notLive).toBe(4)
    expect(c.published).toBe(await listed('status=published'))
    expect(c.published).toBe(1)
    expect(c.inReview).toBe(1)
    expect(c.missing.en).toBe(5 - (await listed('hasLocale=en')))
    expect(c.missing.en).toBe(1)
    expect(c.missing.vi).toBe(5 - (await listed('hasLocale=vi')))
    expect(c.missing.vi).toBe(4)
    expect(c.total).toBe(await listed(''))
  })

  it('has a list filter behind every count (the quick view links to them)', async () => {
    const e = await fourEntries()
    await repo.requestReview('projects', e.draftOnly.id, 'writer')
    const c = await counts()
    const list = async (query: string) => {
      const res = await call('GET', `/collections/projects?locale=*&${query}`, { perms: EDITOR })
      expect(res.status, query).toBe(200)
      expect(res.body.total, query).toBe(res.body.items.length)
      return sortedIds(res.body.items)
    }
    expect(await list('review=requested')).toEqual([e.draftOnly.id])
    expect(c.inReview).toBe(1)
    expect(await list('missingLocale=vi')).toEqual(
      [e.draftOnly.id, e.published.id, e.changed.id].sort(),
    )
    expect(c.missing.vi).toBe(3)
    expect(await list('missingLocale=en')).toEqual([e.viOnly.id])
    expect(c.missing.en).toBe(1)
    // They combine with the other filters.
    expect(await list('missingLocale=vi&status=unpublished')).toEqual(
      [e.draftOnly.id, e.changed.id].sort(),
    )
    for (const bad of ['review=yes', 'missingLocale=fr']) {
      const res = await call('GET', `/collections/projects?locale=*&${bad}`, { perms: EDITOR })
      expect(res.status, bad).toBe(400)
    }
  })

  it('has no missing locales for a collection without localized fields', async () => {
    const plain = defineConfig({
      ...input,
      collections: [
        ...(input.collections ?? []),
        defineCollection('notes', { drafts: true, fields: { label: text({ required: true }) } }),
      ],
    })
    const resolved = resolveConfig(plain)
    await resetContent(db, resolved)
    const notes = new ContentRepo(db, resolved, { now })
    const a = await notes.create('notes', { data: { label: 'a' } }, 'user-1')
    await notes.create('notes', { data: { label: 'b' } }, 'user-1')
    await notes.publish('notes', a.id, 'all', 'user-1')
    const planApp = await appFor(plain)
    const res = await call('GET', '/collections/notes/counts', { perms: OWNER, app: planApp })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ total: 2, notLive: 1, inReview: 0, published: 1, missing: {} })
    // Its entries have locale rows but no locale counters: these totals count the matches.
    for (const [query, total] of [
      ['hasLocale=en', 2],
      ['missingLocale=en', 0],
      ['missingLocale=vi', 2],
    ] as const) {
      const list = await call('GET', `/collections/notes?locale=*&${query}`, {
        perms: OWNER,
        app: planApp,
      })
      expect(list.body.total, query).toBe(total)
    }
  })

  it('counts every entry as published in a collection without drafts', async () => {
    await call('POST', '/collections/categories', {
      perms: OWNER,
      body: { locales: { en: { name: 'One', slug: 'one' } } },
    })
    const res = await call('GET', '/collections/categories/counts', { perms: OWNER })
    expect(res.body).toEqual({
      total: 1,
      notLive: 0,
      inReview: 0,
      published: 1,
      missing: { en: 0, vi: 1 },
    })
  })
})

describe('totals from the counters', () => {
  const list = async (query: string) => {
    const res = await call('GET', `/collections/projects?locale=*${query}`, { perms: EDITOR })
    expect(res.status, query).toBe(200)
    return res.body.total as number
  }
  const set = (key: string, n: number) =>
    db
      .prepare("UPDATE np_counters SET n = ? WHERE collection = 'projects' AND key = ?")
      .bind(n, key)

  it('single-filter totals come from the counters, combinations and q from COUNT(*)', async () => {
    const e = await fourEntries()
    await repo.requestReview('projects', e.draftOnly.id, 'writer')
    await db.batch([
      set('total', 90),
      set('notLive', 70),
      set('published', 60),
      set('inReview', 50),
      set('locale:vi', 40),
      // The rows of a recount in progress are not counters.
      db.prepare("INSERT INTO np_counters VALUES ('projects', '~total', 7)"),
    ])

    expect(await list('')).toBe(90)
    expect(await list('&status=unpublished')).toBe(70)
    expect(await list('&status=published')).toBe(60)
    expect(await list('&review=requested')).toBe(50)
    expect(await list('&hasLocale=vi')).toBe(40)
    expect(await list('&missingLocale=vi')).toBe(50)
    const res = await call('GET', '/collections/projects/counts', { perms: EDITOR })
    expect(res.body).toEqual({
      total: 90,
      notLive: 70,
      inReview: 50,
      published: 60,
      missing: { en: 87, vi: 50 },
    })

    expect(await list('&status=published&hasLocale=vi')).toBe(0)
    expect(await list('&status=unpublished&hasLocale=vi')).toBe(1)
    expect(await list('&q=draft')).toBe(1)
    expect(await list(`&ids=${e.draftOnly.id}`)).toBe(1)
  })

  it('lists as unpublished the entries counted as not live, in every state and order', async () => {
    const e = await fourEntries()
    // Published in `en` with a draft in `vi` only.
    const partly = await project({ en: { title: 'Partly', slug: 'partly' } })
    await repo.publish('projects', partly.id, ['en'], 'user-1')
    await repo.update('projects', partly.id, { locales: { vi: { title: 'Một phần' } } }, 'user-1')
    const col = config.collections.get('projects') as ResolvedCollection

    const check = async (expected: string[]) => {
      const counted = await countEntries(
        { db, locales: config.locales, collection: () => col },
        'projects',
      )
      expect(counted.notLive).toBe(expected.length)
      for (const sort of ['-updated_at', '-created_at']) {
        const query = `/collections/projects?locale=*&status=unpublished&sort=${sort}`
        const all = await call('GET', query, { perms: EDITOR })
        expect(sortedIds(all.body.items), sort).toEqual([...expected].sort())
        expect(all.body.total, sort).toBe(expected.length)
        const key = sort === '-updated_at' ? 'updatedAt' : 'createdAt'
        // Pages of two, put together, are the whole list in its order.
        const paged: string[] = []
        for (let offset = 0; offset < expected.length; offset += 2) {
          const page = await call('GET', `${query}&limit=2&offset=${offset}`, { perms: EDITOR })
          paged.push(...ids(page.body.items))
        }
        expect(paged, key).toEqual(ids(all.body.items))
      }
      // Counted from the matches, as a combination of filters is.
      const combined = await call(
        'GET',
        '/collections/projects?locale=*&status=unpublished&missingLocale=vi',
        { perms: EDITOR },
      )
      expect(combined.body.total).toBe(combined.body.items.length)
    }

    await check([e.draftOnly.id, e.changed.id, e.viOnly.id, partly.id])
  })

  it('counts an entry with a draft-only locale row as the list does', async () => {
    const e = await fourEntries()
    await repo.update(
      'projects',
      e.published.id,
      { locales: { vi: { title: 'Đã đăng', slug: 'da-dang' } } },
      'user-1',
    )
    const total = async (query: string) => {
      const res = await call('GET', `/collections/projects?locale=*${query}`, { perms: EDITOR })
      expect(res.body.items, query).toHaveLength(res.body.total)
      return res.body.total as number
    }
    expect(await total('&hasLocale=vi')).toBe(2)
    expect(await total('&missingLocale=vi')).toBe(2)
  })
})

describe('ids and count', () => {
  it('returns entries in the order of ids and leaves unknown ids out', async () => {
    const e = await fourEntries()
    const live = await call(
      'GET',
      `/collections/projects?ids=${e.changed.id},nope,${e.published.id}`,
    )
    expect(live.status).toBe(200)
    expect(ids(live.body.items)).toEqual([e.changed.id, e.published.id])

    const admin = await call(
      'GET',
      `/collections/projects?locale=*&ids=${e.viOnly.id},nope,${e.draftOnly.id}`,
      { perms: EDITOR },
    )
    expect(ids(admin.body.items)).toEqual([e.viOnly.id, e.draftOnly.id])
  })

  it('rejects more than 100 ids', async () => {
    const many = Array.from({ length: 101 }, (_, i) => `id${i}`).join(',')
    expect((await call('GET', `/collections/projects?ids=${many}`)).status).toBe(400)
    const admin = await call('GET', `/collections/projects?locale=*&ids=${many}`, {
      perms: EDITOR,
    })
    expect(admin.status).toBe(400)
  })

  it('skips the count with count=false', async () => {
    await fourEntries()
    const live = await call('GET', '/collections/projects?count=false', {
      perms: 'projects.read',
    })
    expect(live.body).toMatchObject({ total: null })
    expect(live.body.items).toHaveLength(2)
    const admin = await call('GET', '/collections/projects?locale=*&count=false', {
      perms: EDITOR,
    })
    expect(admin.body).toMatchObject({ total: null })
    expect(admin.body.items).toHaveLength(4)
    expect((await repo.list('projects', { locale: 'en', version: 'live' })).total).toBe(2)
  })
})

describe('GET /reviews', () => {
  it('lists review requests to publishers only', async () => {
    const a = await project({ en: { title: 'A', slug: 'a' } }, 'ed-1')
    await repo.requestReview('projects', a.id, 'ed-1')
    await project({ en: { title: 'B', slug: 'b' } }, 'ed-1')

    const res = await call('GET', '/reviews', { perms: PUBLISHER })
    expect(res.status).toBe(200)
    expect(ids(res.body.items)).toEqual([a.id])
    expect(res.body.items[0]).toMatchObject({
      collection: 'projects',
      reviewRequestedBy: 'ed-1',
      reviewRequestedAt: expect.any(String),
    })
    expect((await call('GET', '/reviews', { perms: EDITOR })).body).toEqual({ items: [] })
    expect((await call('GET', '/reviews')).status).toBe(401)
  })
})

describe('GET /admin/people', () => {
  it('names users by name, else by the local part of their email', async () => {
    await db.batch([
      db
        .prepare(
          'INSERT INTO np_users (id, email, name, password_hash, disabled, created_at, updated_at) ' +
            "VALUES (?, ?, ?, 'x', 0, '', '')",
        )
        .bind('u-linh', 'linh@example.test', 'Linh'),
      db
        .prepare(
          'INSERT INTO np_users (id, email, name, password_hash, disabled, created_at, updated_at) ' +
            "VALUES (?, ?, NULL, 'x', 0, '', '')",
        )
        .bind('u-sam', 'sam@example.test'),
    ])
    const res = await call('GET', '/admin/people?ids=u-sam,nobody,u-linh', { perms: VIEWER })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      items: [
        { id: 'u-sam', name: 'sam' },
        { id: 'u-linh', name: 'Linh' },
      ],
    })
    expect((await call('GET', '/admin/people?ids=u-sam')).status).toBe(401)
    const many = Array.from({ length: 101 }, (_, i) => `id${i}`).join(',')
    expect((await call('GET', `/admin/people?ids=${many}`, { perms: VIEWER })).status).toBe(400)
  })
})

describe('preview-url', () => {
  it('gives the draft path to preview and the live path, without an origin', async () => {
    const created = await call('POST', '/collections/projects', {
      perms: PUBLISHER,
      body: { locales: { en: { title: 'Lamp', slug: 'old-slug' } } },
    })
    const id = created.body.id as string
    await call('POST', `/collections/projects/${id}/publish`, {
      perms: PUBLISHER,
      body: { locales: ['en'] },
    })
    await call('PATCH', `/collections/projects/${id}`, {
      perms: PUBLISHER,
      body: { locales: { en: { slug: 'new-slug' }, vi: { title: 'Đèn', slug: 'den' } } },
    })

    const en = await call('GET', `/collections/projects/${id}/preview-url?locale=en`, {
      perms: EDITOR,
    })
    expect(en.status).toBe(200)
    expect(en.body).toEqual({
      path: '/projects/new-slug?preview=1',
      livePath: '/projects/old-slug',
    })
    const vi = await call('GET', `/collections/projects/${id}/preview-url?locale=vi`, {
      perms: EDITOR,
    })
    expect(vi.body).toEqual({ path: '/vi/du-an/den?preview=1', livePath: null })

    const noTheme = await call('GET', `/collections/projects/${id}/preview-url?locale=en`, {
      perms: EDITOR,
      app: await appFor(noThemeInput),
    })
    expect(noTheme.body.path).toBeNull()

    const viewer = await call('GET', `/collections/projects/${id}/preview-url?locale=en`, {
      perms: VIEWER,
    })
    expect(viewer.status).toBe(403)
    const missing = await call('GET', '/collections/projects/nope/preview-url?locale=en', {
      perms: EDITOR,
    })
    expect(missing.status).toBe(404)
  })

  it('gives a singleton the root path of the locale', async () => {
    const perms = PUBLISHER
    const draft = await call('GET', '/singletons/contact-info/preview-url?locale=vi', { perms })
    expect(draft.body).toEqual({ path: '/vi?preview=1', livePath: null })
    await call('PATCH', '/singletons/contact-info', {
      perms,
      body: { data: { phone: '0123' }, locales: { en: { address: 'Main St' } } },
    })
    await call('POST', '/singletons/contact-info/publish', { perms, body: { locales: ['en'] } })
    const en = await call('GET', '/singletons/contact-info/preview-url?locale=en', { perms })
    expect(en.body).toEqual({ path: '/?preview=1', livePath: '/' })
  })
})

/** Counts the database calls of a request: batches (with their sizes) and single queries. */
function countingDb(target: D1Database) {
  const batches: number[] = []
  let single = 0
  const real = new WeakMap<object, D1PreparedStatement>()
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(s, prop) {
        if (prop === 'bind') return (...args: unknown[]) => wrap(s.bind(...args))
        if (prop === 'first' || prop === 'all' || prop === 'run' || prop === 'raw') {
          const fn = Reflect.get(s, prop, s) as (...a: unknown[]) => unknown
          return (...args: unknown[]) => {
            single++
            return fn.apply(s, args)
          }
        }
        const value = Reflect.get(s, prop, s)
        return typeof value === 'function' ? value.bind(s) : value
      },
    })
    real.set(proxy, stmt)
    return proxy
  }
  const proxy = new Proxy(target, {
    get(d, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(d.prepare(sql))
      if (prop === 'batch') {
        return (stmts: D1PreparedStatement[]) => {
          batches.push(stmts.length)
          return d.batch(stmts.map((s) => real.get(s) ?? s))
        }
      }
      const value = Reflect.get(d, prop, d)
      return typeof value === 'function' ? value.bind(d) : value
    },
  })
  return { db: proxy, batches, singles: () => single }
}

describe('GET /admin/dashboard', () => {
  async function seed() {
    const store = new SubmissionStore(db, { now, emit: () => {} })
    const photo = {
      n: 1,
      key: 'forms/quote/x/1-a.jpg',
      mime: 'image/jpeg',
      size: 10,
      filename: 'a.jpg',
    }
    for (let i = 0; i < 6; i++) {
      await store.create(
        form,
        {
          name: `Client ${i}`,
          job: 'kitchen',
          phone: `0912 345 67${i}`,
          message: 'Hello',
          photos: i === 5 ? [photo, { ...photo, n: 2 }] : [],
        },
        { page: '/', country: 'VN' },
      )
    }
    const done = await store.create(form, { name: 'Old' }, { page: '/', country: 'VN' })
    await store.update(form, done.id, { status: 'contacted' }, null)

    // The editor's own draft, sent for review; a colleague's draft; a published entry.
    const mine = await project({ en: { title: 'Mine', slug: 'mine' } }, 'ed-1')
    await repo.requestReview('projects', mine.id, 'ed-1')
    const theirs = await project({ en: { title: 'Theirs', slug: 'theirs' } }, 'ed-2')
    const live = await project({ en: { title: 'Live', slug: 'live' } }, 'ed-2')
    await repo.publish('projects', live.id, ['en'], 'owner-1')
    await repo.create('categories', { locales: { en: { name: 'Kitchens' } } }, 'ed-2')
    return { mine, theirs, live }
  }

  it('gives an owner every block', async () => {
    const e = await seed()
    const counter = countingDb(db)
    const res = await call('GET', '/admin/dashboard', {
      perms: OWNER,
      user: 'owner-1',
      db: counter.db,
    })
    expect(res.status).toBe(200)
    expect(counter.batches).toHaveLength(1)
    expect(counter.batches[0]).toBeLessThanOrEqual(40)
    expect(counter.singles()).toBe(0)

    const d = res.body
    expect(d.truncated).toBe(false)
    expect(d.submissions).toHaveLength(1)
    const inbox = d.submissions[0]
    expect(inbox).toMatchObject({ form: 'quote', initialStatus: 'new', total: 6 })
    expect(inbox.items).toHaveLength(5)
    expect(inbox.items[0]).toEqual({
      id: expect.any(String),
      createdAt: expect.any(String),
      preview: 'Client 5 · kitchen',
      phone: '0912 345 675',
      attachments: 2,
    })
    expect(d.reviews).toEqual({ total: 1, items: [expect.objectContaining({ id: e.mine.id })] })
    expect(d.sentForReview).toEqual({ items: [] })
    expect(sortedIds(d.notLive.items)).toEqual([e.mine.id, e.theirs.id].sort())
    expect(d.recent.items[0].collection).toBe('categories')
    expect(ids(d.recent.items)).toContain(e.live.id)
  })

  it('gives an editor without publish their own requests and drafts', async () => {
    const e = await seed()
    const res = await call('GET', '/admin/dashboard', { perms: EDITOR, user: 'ed-1' })
    expect(res.status).toBe(200)
    const d = res.body
    expect(d.submissions).toBeNull()
    expect(d.reviews).toBeNull()
    expect(ids(d.sentForReview.items)).toEqual([e.mine.id])
    expect(ids(d.notLive.items)).toEqual([e.mine.id])
    // Every edit in the collections they can update: three projects and one category.
    expect(d.recent.items).toHaveLength(4)
    expect(ids(d.recent.items)).toEqual(expect.arrayContaining([e.mine.id, e.theirs.id, e.live.id]))
  })

  it('gives a viewer nothing and a form-only role only the inbox', async () => {
    await seed()
    const viewer = await call('GET', '/admin/dashboard', { perms: VIEWER })
    expect(viewer.body).toEqual({
      submissions: null,
      reviews: null,
      sentForReview: null,
      notLive: null,
      recent: null,
      truncated: false,
    })
    const forms = await call('GET', '/admin/dashboard', { perms: 'forms.quote.read' })
    expect(forms.body).toMatchObject({
      reviews: null,
      sentForReview: null,
      notLive: null,
      recent: null,
    })
    expect(forms.body.submissions[0].items[0]).toMatchObject({
      phone: '0912 345 675',
      attachments: 2,
    })
    expect((await call('GET', '/admin/dashboard')).status).toBe(401)
  })

  it("the dashboard's review total is the counters' inReview", async () => {
    await seed()
    await db.batch([
      db.prepare("UPDATE np_counters SET n = 7 WHERE collection = 'projects' AND key = 'inReview'"),
      db.prepare("INSERT INTO np_counters VALUES ('projects', '~inReview', 30)"),
    ])
    const total = async (perms: string) =>
      (await call('GET', '/admin/dashboard', { perms })).body.reviews.total
    expect(await total(PUBLISHER)).toBe(7)
    // Only the collections the caller can publish.
    expect(await total('contact-info.*')).toBe(0)
    // A singleton has no counters: its request is counted from its row.
    await repo.update('contact-info', '_', { data: { phone: '0900' } }, 'ed-1')
    await repo.requestReview('contact-info', '_', 'ed-1')
    expect(await total(PUBLISHER)).toBe(8)
  })

  it('stops at 40 statements and says the dashboard is truncated', async () => {
    const many = defineConfig({
      ...input,
      collections: [
        ...(input.collections ?? []),
        ...Array.from({ length: 45 }, (_, i) =>
          defineCollection(`extra-${i}`, { fields: { name: text() } }),
        ),
      ],
    })
    await resetContent(db, resolveConfig(many))
    const counter = countingDb(db)
    const res = await call('GET', '/admin/dashboard', {
      perms: OWNER,
      db: counter.db,
      app: await appFor(many),
    })
    expect(res.status).toBe(200)
    expect(res.body.truncated).toBe(true)
    expect(counter.batches).toHaveLength(1)
    expect(counter.batches[0]).toBeLessThanOrEqual(40)
    expect(counter.singles()).toBe(0)
  })
})

describe('@nilpress/core/shared', () => {
  it('exports the same values as the main entry', () => {
    const names = Object.keys(shared)
    expect(names.sort()).toEqual(
      [
        'can',
        'checkPasswordPolicy',
        'CLIENT_KDF',
        'deriveClientKey',
        'foldText',
        'permissionIssue',
        'RICHTEXT_MAX_DEPTH',
        'RICHTEXT_MAX_NODES',
        'RICHTEXT_MAX_TEXT',
        'richTextToPlainText',
        'safeHref',
        'slugify',
        'summarize',
      ].sort(),
    )
    const main = core as Record<string, unknown>
    for (const name of names) {
      expect(main[name], name).toBeDefined()
      expect((shared as Record<string, unknown>)[name], name).toBe(main[name])
    }
  })

  it('summarizes as the SEO description did', () => {
    expect(shared.summarize('  Short\n\ntext.  ')).toBe('Short text.')
    const exact = 'a'.repeat(160)
    expect(shared.summarize(exact)).toBe(exact)
    expect(shared.summarize(`${'a'.repeat(170)} b`)).toBe(`${'a'.repeat(159)}…`)
    expect(shared.summarize(`${'word '.repeat(40)}`).length).toBeLessThanOrEqual(160)
    expect(shared.summarize('')).toBe('')
    expect(shared.safeHref('javascript:alert(1)')).toBeNull()
    expect(shared.safeHref('/about')).toBe('/about')
  })
})
