import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { defineCollection, defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { type ResolvedCollection, resolveConfig } from '../src/content/resolve'
import { countEntries } from '../src/content/summaries'
import { type ContentEvent, type EntryDocument, RepoError } from '../src/content/types'
import { slug, text } from '../src/fields/builders'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { racingDb } from './helpers/racing-db'

const config = resolveConfig(testConfig)
const C1 = 'cat000000001'
const C2 = 'cat000000002'
const T0 = Date.UTC(2026, 10, 27)

function clock(): () => string {
  let t = T0
  return () => {
    t += 1000
    return new Date(t).toISOString()
  }
}

/** The n-th timestamp handed out by `clock()`. */
const tick = (n: number) => new Date(T0 + n * 1000).toISOString()

function setup() {
  const events: ContentEvent[] = []
  const repo = new ContentRepo(env.DB, config, { now: clock(), emit: (e) => events.push(e) })
  return { repo, events }
}

async function rejection(p: Promise<unknown>): Promise<RepoError> {
  try {
    await p
  } catch (e) {
    if (e instanceof RepoError) return e
    throw e
  }
  throw new Error('expected the promise to reject')
}

const PROJECT_TABLES = [
  'c_projects',
  'c_projects_locales',
  'c_projects__draft',
  'c_projects_locales__draft',
  'r_projects__tags',
  'r_projects__tags__draft',
  'c_projects_fts',
] as const

async function count(table: string, id?: string): Promise<number> {
  const idCol = table === 'c_projects' || table === 'c_projects__draft' ? 'id' : 'entry_id'
  const sql = `SELECT COUNT(*) AS n FROM ${table}${id === undefined ? '' : ` WHERE ${idCol} = ?`}`
  const stmt = env.DB.prepare(sql)
  const row = await (id === undefined ? stmt : stmt.bind(id)).first<{ n: number }>()
  return row?.n ?? 0
}

async function counts(id?: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const table of PROJECT_TABLES) out[table] = await count(table, id)
  return out
}

async function ftsRows(id: string) {
  const { results } = await env.DB.prepare(
    'SELECT locale, v, title FROM c_projects_fts WHERE entry_id = ? ORDER BY v, locale',
  )
    .bind(id)
    .all()
  return results
}

async function liveTitle(id: string, locale: string): Promise<unknown> {
  const row = await env.DB.prepare(
    'SELECT title FROM c_projects_locales WHERE entry_id = ? AND locale = ?',
  )
    .bind(id, locale)
    .first<{ title: unknown }>()
  return row?.title
}

beforeEach(async () => {
  await resetContent(env.DB, config)
})

describe('ContentRepo.publish', () => {
  it('publishes one locale and leaves the other as a draft', async () => {
    const { repo } = setup()
    const created = await repo.create(
      'projects',
      {
        data: { featured: true, tags: [C1, C2] },
        locales: { en: { title: 'Hello' }, vi: { title: 'Xin chào' } },
      },
      'u1',
    )
    const published = await repo.publish('projects', created.id, ['en'], 'u2')
    expect(published.status).toEqual({ en: 'published', vi: 'draft' })
    expect(published.publishedAt).toBe(tick(2))
    expect(published.updatedBy).toBe('u2')
    expect(published.locales.en).toMatchObject({ title: 'Hello', slug: 'hello' })
    expect(published.data).toMatchObject({ featured: true, tags: [C1, C2] })
    expect(await repo.getDocument('projects', created.id)).toEqual(published)
    expect(await count('c_projects_locales', created.id)).toBe(1)
    expect(await count('c_projects', created.id)).toBe(1)
    expect(await count('r_projects__tags', created.id)).toBe(2)

    const live = await env.DB.prepare('SELECT * FROM c_projects WHERE id = ?')
      .bind(created.id)
      .first()
    expect(live).toMatchObject({
      created_at: created.createdAt,
      created_by: 'u1',
      updated_at: tick(2),
      updated_by: 'u2',
      published_at: tick(2),
      featured: 1,
    })
    const liveEn = await env.DB.prepare(
      "SELECT * FROM c_projects_locales WHERE entry_id = ? AND locale = 'en'",
    )
      .bind(created.id)
      .first()
    expect(liveEn).toMatchObject({ title: 'Hello', slug: 'hello', published_at: tick(2) })
    // vi is still a draft, so the draft main row stays; en's draft row is gone.
    expect(await count('c_projects__draft', created.id)).toBe(1)
    expect(await count('c_projects_locales__draft', created.id)).toBe(1)
  })

  it('keeps the live version when the published locale is edited again', async () => {
    const { repo } = setup()
    const created = await repo.create(
      'projects',
      { locales: { en: { title: 'Old' }, vi: { title: 'Cũ' } } },
      null,
    )
    await repo.publish('projects', created.id, ['en'], null)
    const edited = await repo.update(
      'projects',
      created.id,
      { locales: { en: { title: 'New' } } },
      null,
    )
    expect(edited.status).toEqual({ en: 'changed', vi: 'draft' })
    expect(edited.locales.en?.title).toBe('New')
    expect(await liveTitle(created.id, 'en')).toBe('Old')
  })

  it('sets published_at on first publish only and refreshes it per locale', async () => {
    const { repo } = setup()
    const created = await repo.create('projects', { locales: { en: { title: 'A' } } }, null)
    const first = await repo.publish('projects', created.id, ['en'], null)
    expect(first.publishedAt).toBe(tick(2))
    await repo.update('projects', created.id, { locales: { en: { title: 'B' } } }, null)
    const second = await repo.publish('projects', created.id, ['en'], null)
    expect(second.publishedAt).toBe(tick(2))
    expect(second.updatedAt).toBe(tick(4))
    const liveEn = await env.DB.prepare(
      "SELECT title, published_at FROM c_projects_locales WHERE entry_id = ? AND locale = 'en'",
    )
      .bind(created.id)
      .first()
    expect(liveEn).toEqual({ title: 'B', published_at: tick(4) })
  })

  it('removes the draft rows and replaces live relations once every draft locale is published', async () => {
    const { repo } = setup()
    const created = await repo.create(
      'projects',
      { data: { tags: [C1] }, locales: { en: { title: 'E' }, vi: { title: 'V' } } },
      null,
    )
    await repo.publish('projects', created.id, ['en', 'vi'], null)
    await repo.update('projects', created.id, { data: { tags: [C2, C1] } }, null)
    expect(await count('r_projects__tags__draft', created.id)).toBe(2)
    const doc = await repo.publish('projects', created.id, ['en'], null)
    expect(doc.status).toEqual({ en: 'published', vi: 'published' })
    expect(doc.sharedChanged).toBe(false)
    expect(doc.data.tags).toEqual([C2, C1])
    const tags = await env.DB.prepare(
      'SELECT target_id FROM r_projects__tags WHERE entry_id = ? ORDER BY position',
    )
      .bind(created.id)
      .all<{ target_id: string }>()
    expect(tags.results.map((r) => r.target_id)).toEqual([C2, C1])
    expect(await counts(created.id)).toMatchObject({
      c_projects__draft: 0,
      c_projects_locales__draft: 0,
      r_projects__tags__draft: 0,
    })
  })

  it('clears review_requested_at', async () => {
    const { repo } = setup()
    const created = await repo.create(
      'projects',
      { locales: { en: { title: 'E' }, vi: { title: 'V' } } },
      null,
    )
    const reviewed = await repo.requestReview('projects', created.id, 'u1')
    expect(reviewed.reviewRequestedAt).toBe(tick(2))
    const published = await repo.publish('projects', created.id, ['en'], null)
    expect(published.reviewRequestedAt).toBeNull()
    expect((await repo.getDocument('projects', created.id))?.reviewRequestedAt).toBeNull()
  })

  it('rejects a locale that fails required validation and writes nothing', async () => {
    const { repo, events } = setup()
    const created = await repo.create(
      'projects',
      { locales: { en: { title: 'Hello' }, vi: { title: '' } } },
      null,
    )
    await repo.publish('projects', created.id, ['en'], null)
    const before = await counts()
    const doc = await repo.getDocument('projects', created.id)
    const err = await rejection(repo.publish('projects', created.id, ['vi'], null))
    expect(err.code).toBe('validation_failed')
    expect(err.details).toContainEqual({ path: 'locales.vi.title', code: 'required' })
    expect(await counts()).toEqual(before)
    expect(await repo.getDocument('projects', created.id)).toEqual(doc)
    expect(events.map((e) => e.type)).toEqual(['entry.afterSave', 'entry.afterPublish'])
  })

  it('validates shared fields against the merged values', async () => {
    const { repo } = setup()
    await repo.update('contact-info', '_', { locales: { en: { address: 'Street' } } }, null)
    const err = await rejection(repo.publish('contact-info', '_', ['en'], null))
    expect(err.code).toBe('validation_failed')
    expect(err.details).toContainEqual({ path: 'data.phone', code: 'required' })
  })

  it('does not fill an empty slug at publish time', async () => {
    const pagesConfig = resolveConfig(
      defineConfig({
        site: testConfig.site,
        locales: testConfig.locales,
        collections: [
          defineCollection('pages', {
            drafts: true,
            fields: {
              title: text({ localized: true }),
              slug: slug({ localized: true, from: 'title', required: true }),
            },
          }),
        ],
      }),
    )
    await resetContent(env.DB, pagesConfig)
    const repo = new ContentRepo(env.DB, pagesConfig, { now: clock() })
    const created = await repo.create('pages', { locales: { en: { title: 'Hello' } } }, null)
    expect(created.locales.en?.slug).toBe('hello')
    // Clear the stored slug behind the repository's back: publish must not regenerate it.
    await env.DB.prepare('UPDATE c_pages_locales__draft SET slug = NULL WHERE entry_id = ?')
      .bind(created.id)
      .run()
    const err = await rejection(repo.publish('pages', created.id, ['en'], null))
    expect(err.code).toBe('validation_failed')
    expect(err.details).toEqual([{ path: 'locales.en.slug', code: 'required' }])
  })

  it('maps a live slug clash to slug_taken and writes nothing', async () => {
    const { repo, events } = setup()
    const a = await repo.create('projects', { locales: { en: { title: 'Same' } } }, null)
    const b = await repo.create(
      'projects',
      { locales: { en: { title: 'Other', slug: 'same' }, vi: { title: 'Khác', slug: 'same' } } },
      null,
    )
    await repo.publish('projects', a.id, ['en'], null)
    const before = await counts()
    const err = await rejection(repo.publish('projects', b.id, ['en'], null))
    expect(err.code).toBe('slug_taken')
    expect(err.details).toEqual({ locale: 'en', entryId: a.id })
    expect(await counts()).toEqual(before)
    expect((await repo.getDocument('projects', b.id))?.status).toEqual({ en: 'draft', vi: 'draft' })

    const vi = await repo.publish('projects', b.id, ['vi'], null)
    expect(vi.status).toEqual({ en: 'draft', vi: 'published' })
    expect(events.filter((e) => e.type === 'entry.afterPublish').map((e) => e.id)).toEqual([
      a.id,
      b.id,
    ])
  })

  it('rebuilds the live and draft full-text rows', async () => {
    const { repo } = setup()
    const created = await repo.create(
      'projects',
      { locales: { en: { title: 'Đá' }, vi: { title: 'Bếp' } } },
      null,
    )
    await repo.publish('projects', created.id, ['en'], null)
    expect(await ftsRows(created.id)).toEqual([
      { locale: 'en', v: 'draft', title: 'da' },
      { locale: 'vi', v: 'draft', title: 'bep' },
      { locale: 'en', v: 'live', title: 'da' },
    ])
    await repo.publish('projects', created.id, ['vi'], null)
    expect(await ftsRows(created.id)).toEqual([
      { locale: 'en', v: 'live', title: 'da' },
      { locale: 'vi', v: 'live', title: 'bep' },
    ])
  })

  it('rejects a locale that has neither a draft nor a live row', async () => {
    const { repo } = setup()
    const created = await repo.create('projects', { locales: { en: { title: 'E' } } }, null)
    expect((await rejection(repo.publish('projects', created.id, ['vi'], null))).code).toBe(
      'bad_request',
    )
    expect((await rejection(repo.publish('projects', created.id, ['fr'], null))).code).toBe(
      'bad_request',
    )
    expect((await rejection(repo.publish('projects', created.id, [], null))).code).toBe(
      'bad_request',
    )
    expect(await count('c_projects', created.id)).toBe(0)
  })

  it('rejects an unknown entry with not_found', async () => {
    const { repo } = setup()
    const err = await rejection(repo.publish('projects', 'zzzzzzzzzzzz', ['en'], null))
    expect(err.code).toBe('not_found')
  })
})

describe('ContentRepo.unpublish', () => {
  async function published(repo: ContentRepo) {
    const created = await repo.create(
      'projects',
      {
        data: { featured: true, tags: [C1, C2] },
        locales: { en: { title: 'Hello' }, vi: { title: 'Xin chào' } },
      },
      'u1',
    )
    await repo.publish('projects', created.id, ['en', 'vi'], 'u1')
    return created
  }

  it("unpublishes 'all' and keeps the content as a draft", async () => {
    const { repo } = setup()
    const created = await published(repo)
    const doc = await repo.unpublish('projects', created.id, 'all', 'u2')
    expect(doc?.status).toEqual({ en: 'draft', vi: 'draft' })
    expect(doc?.publishedAt).toBeNull()
    expect(doc?.locales.en).toMatchObject({ title: 'Hello', slug: 'hello' })
    expect(doc?.locales.vi).toMatchObject({ title: 'Xin chào', slug: 'xin-chao' })
    expect(doc?.data).toMatchObject({ featured: true, tags: [C1, C2] })
    expect(doc?.createdAt).toBe(created.createdAt)
    expect(doc?.createdBy).toBe('u1')
    expect(await repo.getDocument('projects', created.id)).toEqual(doc)
    expect(await counts(created.id)).toEqual({
      c_projects: 0,
      c_projects_locales: 0,
      c_projects__draft: 1,
      c_projects_locales__draft: 2,
      r_projects__tags: 0,
      r_projects__tags__draft: 2,
      c_projects_fts: 2,
    })
    expect(await ftsRows(created.id)).toEqual([
      { locale: 'en', v: 'draft', title: 'hello' },
      { locale: 'vi', v: 'draft', title: 'xin chao' },
    ])
  })

  it('keeps an existing draft instead of overwriting it with the live row', async () => {
    const { repo } = setup()
    const created = await published(repo)
    await repo.update('projects', created.id, { locales: { en: { title: 'Edited' } } }, null)
    const doc = await repo.unpublish('projects', created.id, ['en'], null)
    expect(doc?.status).toEqual({ en: 'draft', vi: 'published' })
    expect(doc?.locales.en?.title).toBe('Edited')
    expect(doc?.publishedAt).toBe(tick(2))
    expect(await count('c_projects', created.id)).toBe(1)
    expect(await liveTitle(created.id, 'vi')).toBe('Xin chào')
    expect(await ftsRows(created.id)).toEqual([
      { locale: 'en', v: 'draft', title: 'edited' },
      { locale: 'vi', v: 'draft', title: 'xin chao' },
      { locale: 'vi', v: 'live', title: 'xin chao' },
    ])
  })

  it('rejects a locale that is not live', async () => {
    const { repo } = setup()
    const created = await repo.create('projects', { locales: { en: { title: 'E' } } }, null)
    const err = await rejection(repo.unpublish('projects', created.id, ['en'], null))
    expect(err.code).toBe('bad_request')
    expect((await rejection(repo.unpublish('projects', created.id, 'all', null))).code).toBe(
      'bad_request',
    )
  })
})

describe('ContentRepo.requestReview', () => {
  it('flags the draft and rejects an entry without one', async () => {
    const { repo, events } = setup()
    const created = await repo.create(
      'projects',
      { locales: { en: { title: 'E' }, vi: { title: 'V' } } },
      null,
    )
    const doc = await repo.requestReview('projects', created.id, 'u3')
    expect(doc.reviewRequestedAt).toBe(tick(2))
    expect(doc.updatedAt).toBe(created.updatedAt)
    expect(await repo.getDocument('projects', created.id)).toEqual(doc)
    expect(events.at(-1)).toEqual({
      type: 'entry.reviewRequested',
      collection: 'projects',
      id: created.id,
      locales: ['en', 'vi'],
      actor: 'u3',
    })
    await repo.publish('projects', created.id, ['en', 'vi'], null)
    const err = await rejection(repo.requestReview('projects', created.id, null))
    expect(err.code).toBe('bad_request')
  })
})

describe('ContentRepo.delete', () => {
  it('removes every row of the entry in every table', async () => {
    const { repo, events } = setup()
    const keep = await repo.create('projects', { locales: { en: { title: 'Keep' } } }, null)
    const created = await repo.create(
      'projects',
      { data: { tags: [C1, C2] }, locales: { en: { title: 'E' }, vi: { title: 'V' } } },
      null,
    )
    await repo.publish('projects', created.id, ['en'], null)
    await repo.update('projects', created.id, { data: { tags: [C2] } }, null)
    await repo.delete('projects', created.id, 'u9')
    expect(await counts(created.id)).toEqual({
      c_projects: 0,
      c_projects_locales: 0,
      c_projects__draft: 0,
      c_projects_locales__draft: 0,
      r_projects__tags: 0,
      r_projects__tags__draft: 0,
      c_projects_fts: 0,
    })
    expect(await repo.getDocument('projects', created.id)).toBeNull()
    expect(await repo.getDocument('projects', keep.id)).toEqual(keep)
    expect(events.at(-1)).toEqual({
      type: 'entry.afterDelete',
      collection: 'projects',
      id: created.id,
      locales: ['en', 'vi'],
      actor: 'u9',
    })
    expect((await rejection(repo.delete('projects', created.id, null))).code).toBe('not_found')
  })

  it('deletes entries of collections without drafts', async () => {
    const { repo } = setup()
    const created = await repo.create('categories', { locales: { en: { name: 'N' } } }, null)
    await repo.delete('categories', created.id, null)
    expect(await repo.getDocument('categories', created.id)).toBeNull()
  })
})

describe('collections without drafts', () => {
  it('rejects publish, unpublish and requestReview', async () => {
    const { repo } = setup()
    const created = await repo.create('categories', { locales: { en: { name: 'N' } } }, null)
    const calls = [
      repo.publish('categories', created.id, ['en'], null),
      repo.unpublish('categories', created.id, 'all', null),
      repo.requestReview('categories', created.id, null),
    ]
    for (const call of calls) expect((await rejection(call)).code).toBe('bad_request')
  })
})

describe('singletons', () => {
  it('publishes and unpublishes with id _ and refuses delete', async () => {
    const { repo } = setup()
    await repo.update(
      'contact-info',
      '_',
      { data: { phone: '0123' }, locales: { en: { address: 'Street' } } },
      null,
    )
    const pub = await repo.publish('contact-info', '_', ['en'], null)
    expect(pub.status).toEqual({ en: 'published' })
    expect(pub.data.phone).toBe('0123')
    const un = await repo.unpublish('contact-info', '_', 'all', null)
    expect(un?.status).toEqual({ en: 'draft' })
    expect(un?.data.phone).toBe('0123')
    expect((await rejection(repo.delete('contact-info', '_', null))).code).toBe('bad_request')
    expect((await rejection(repo.publish('contact-info', 'x', ['en'], null))).code).toBe(
      'not_found',
    )
  })
})

describe('events', () => {
  it('emits one event per successful operation, in order', async () => {
    const { repo, events } = setup()
    const created = await repo.create(
      'projects',
      { locales: { vi: { title: 'V' }, en: { title: 'E' } } },
      'u1',
    )
    await repo.requestReview('projects', created.id, 'u1')
    await repo.publish('projects', created.id, ['vi', 'en'], 'u2')
    await rejection(repo.publish('projects', created.id, ['fr'], 'u2'))
    await repo.unpublish('projects', created.id, ['vi'], 'u2')
    await repo.delete('projects', created.id, 'u3')
    const base = { collection: 'projects', id: created.id }
    expect(events).toEqual([
      { ...base, type: 'entry.afterSave', locales: ['en', 'vi'], actor: 'u1', fields: ['title'] },
      { ...base, type: 'entry.reviewRequested', locales: ['en', 'vi'], actor: 'u1' },
      { ...base, type: 'entry.afterPublish', locales: ['en', 'vi'], actor: 'u2' },
      { ...base, type: 'entry.afterUnpublish', locales: ['vi'], actor: 'u2' },
      { ...base, type: 'entry.afterDelete', locales: ['en', 'vi'], actor: 'u3' },
    ])
  })
})

describe('draft rows', () => {
  /** Draft locale rows whose entry has no draft main row, and all draft locale rows. */
  async function draftLocaleRows(): Promise<{ detached: number; all: number }> {
    const row = await env.DB.prepare(
      'SELECT COUNT(*) AS n, COALESCE(SUM(NOT EXISTS (SELECT 1 FROM c_projects__draft d ' +
        'WHERE d.id = x.entry_id)), 0) AS detached FROM c_projects_locales__draft x',
    ).first<{ n: number; detached: number }>()
    return { detached: row?.detached ?? -1, all: row?.n ?? -1 }
  }

  it('no write leaves a draft locale row without the draft main row of its entry', async () => {
    const { repo } = setup()
    const expectAttached = async (step: string, drafts: number) =>
      expect(await draftLocaleRows(), step).toEqual({ detached: 0, all: drafts })
    const en = { en: { title: 'E' } }
    const both = { en: { title: 'E' }, vi: { title: 'V' } }

    const { id } = await repo.create('projects', { locales: en }, null)
    await expectAttached('create in one locale', 1)
    await repo.update('projects', id, { locales: both }, null)
    await expectAttached('save in two locales', 2)
    await repo.publish('projects', id, ['en'], null)
    await expectAttached('publish one locale of two', 1)
    await repo.publish('projects', id, 'all', null)
    await expectAttached('publish all', 0)

    await repo.update('projects', id, { locales: en }, null)
    await expectAttached('save one locale of a published entry', 1)
    await repo.unpublish('projects', id, ['vi'], null)
    await expectAttached('unpublish one locale beside a draft', 2)
    await repo.publish('projects', id, 'all', null)
    await repo.unpublish('projects', id, ['vi'], null)
    await expectAttached('unpublish one locale of a clean entry', 1)
    await repo.publish('projects', id, 'all', null)
    await repo.unpublish('projects', id, 'all', null)
    await expectAttached('unpublish all', 2)

    await repo.publish('projects', id, 'all', null)
    await repo.update('projects', id, { locales: both }, null)
    await repo.discardDraft('projects', id, null)
    await expectAttached('discard', 0)

    await repo.update('projects', id, { locales: both }, null)
    await repo.delete('projects', id, null)
    await expectAttached('delete', 0)
  })

  type Write = (repo: ContentRepo, id: string) => Promise<EntryDocument | null>
  const unpublishes: [string, Write][] = [
    ['an unpublish of one locale', (r, id) => r.unpublish('projects', id, ['vi'], 'u1')],
    ['a full unpublish', (r, id) => r.unpublish('projects', id, 'all', 'u1')],
  ]
  const save: Write = (r, id) =>
    r.update('projects', id, { locales: { en: { title: 'Saved' } } }, 'u2')
  const others: [string, Write][] = [
    ['a publish', (r, id) => r.publish('projects', id, 'all', 'u2')],
    ['a discard', (r, id) => r.discardDraft('projects', id, 'u2')],
    ['a save', save],
    ['a review request', (r, id) => r.requestReview('projects', id, 'u2')],
  ]

  /**
   * An entry live in two locales with a draft of one, on which `inner` commits between the reads
   * and the batch of `outer`. With `at`, every write from then on reads that one time.
   */
  async function race(outer: Write, inner: Write, at?: string) {
    const time = clock()
    let fixed: string | undefined
    const now = () => fixed ?? time()
    const repo = new ContentRepo(env.DB, config, { now })
    const both = { en: { title: 'E' }, vi: { title: 'V' } }
    const { id } = await repo.create('projects', { locales: both }, 'u1')
    await repo.publish('projects', id, 'all', 'u1')
    await repo.update('projects', id, { locales: { en: { title: 'Edited' } } }, 'u1')
    fixed = at
    let won: EntryDocument | null = null
    const db = racingDb(env.DB, async () => {
      won = await inner(repo, id)
    })
    const late = await outer(new ContentRepo(db, config, { now }), id).then(
      () => 'committed',
      (e: unknown) => (e instanceof RepoError ? (e.details as { reason?: string })?.reason : e),
    )
    return { repo, id, late, won: won as EntryDocument | null }
  }

  /** The rows of the entry hold together, and the counters count them. */
  async function expectConsistent(repo: ContentRepo, id: string): Promise<EntryDocument> {
    expect((await draftLocaleRows()).detached, 'detached draft locale rows').toBe(0)
    const doc = await repo.getDocument('projects', id)
    expect(doc, 'the entry').not.toBeNull()
    expect(Object.keys(doc?.locales ?? {}).sort()).toEqual(['en', 'vi'])
    expect(doc?.locales.vi?.title).toBe('V')
    const exact = await countEntries(
      {
        db: env.DB,
        locales: config.locales,
        collection: (name) => config.collections.get(name) as ResolvedCollection,
      },
      'projects',
    )
    expect(await repo.counts('projects'), 'the counters').toEqual(exact)
    return doc as EntryDocument
  }

  for (const [unpublishName, unpublish] of unpublishes) {
    for (const [name, write] of others) {
      it(`${name} that ${unpublishName} overtook leaves the entry whole`, async () => {
        const { repo, id, late, won } = await race(write, unpublish)
        const doc = await expectConsistent(repo, id)
        if (name === 'a review request') {
          // It changes the review columns of the draft alone, so it lands on what is stored.
          expect(late).toBe('committed')
          const { reviewRequestedAt, reviewRequestedBy } = doc
          expect(reviewRequestedBy).toBe('u2')
          expect(doc).toEqual({ ...won, reviewRequestedAt, reviewRequestedBy })
        } else {
          expect(late).toBe('stale_entry')
          expect(doc).toEqual(won)
        }
      })

      it(`${unpublishName} that ${name} overtook is stale`, async () => {
        const { repo, id, late, won } = await race(unpublish, write)
        expect(late).toBe('stale_entry')
        expect(await expectConsistent(repo, id)).toEqual(won)
      })
    }

    it(`${unpublishName} in the millisecond of the last save still makes a racing write stale`, async () => {
      for (const [name, write] of others.slice(0, 3)) {
        // tick(3): the time of the save that made the draft.
        const { repo, id, late, won } = await race(write, unpublish, tick(3))
        expect(late, name).toBe('stale_entry')
        expect(await expectConsistent(repo, id), name).toEqual(won)
        await repo.delete('projects', id, null)
      }
    })
  }

  it('the second of two racing saves in the millisecond of the last one is stale', async () => {
    const { repo, id, late, won } = await race(
      (r, entry) => r.update('projects', entry, { locales: { en: { title: 'Late' } } }, 'u1'),
      save,
      tick(3),
    )
    expect(late).toBe('stale_entry')
    expect((await expectConsistent(repo, id)).locales.en?.title).toBe('Saved')
    expect(won?.updatedAt).toBe(new Date(Date.parse(tick(3)) + 1).toISOString())
  })

  it('a save that two later saves overtook is stale under a clock that stands still or is behind', async () => {
    const twice: Write = async (r, id) => {
      await save(r, id)
      return save(r, id)
    }
    // tick(3) is the time of the save that made the draft, tick(1) that of the create.
    for (const at of [tick(3), tick(1)]) {
      const { repo, id, late, won } = await race(
        (r, entry) => r.update('projects', entry, { locales: { en: { title: 'Late' } } }, 'u1'),
        twice,
        at,
      )
      expect(late, at).toBe('stale_entry')
      expect(await expectConsistent(repo, id), at).toEqual(won)
      expect(won?.updatedAt, at).toBe(new Date(Date.parse(tick(3)) + 2).toISOString())
      await repo.delete('projects', id, null)
    }
  })

  it('a save over a stored version that is no date takes the time of the save', async () => {
    const { repo } = setup()
    const { id } = await repo.create('projects', { locales: { en: { title: 'E' } } }, null)
    for (const [stored, at] of [
      ['', tick(2)],
      ['not a date', tick(3)],
    ] as const) {
      await env.DB.prepare('UPDATE c_projects__draft SET updated_at = ? WHERE id = ?')
        .bind(stored, id)
        .run()
      expect((await save(repo, id))?.updatedAt, stored).toBe(at)
    }
  })

  it('an unpublish beside a draft moves its version and keeps the rest of it', async () => {
    const { repo, events } = setup()
    const both = { en: { title: 'E' }, vi: { title: 'V' } }
    const { id } = await repo.create('projects', { locales: both }, 'u1')
    const live = await repo.publish('projects', id, 'all', 'u1')
    await repo.update('projects', id, { locales: { en: { title: 'Edited' } } }, 'u1')
    const asked = await repo.requestReview('projects', id, 'u3')
    for (const [locales, listed, at] of [
      [['vi'], ['vi'], tick(5)],
      ['all', ['en'], tick(6)],
    ] as const) {
      const doc = await repo.unpublish('projects', id, locales as string[] | 'all', 'u2', {
        expectedUpdatedAt: locales === 'all' ? tick(5) : asked.updatedAt,
      })
      expect(doc).toMatchObject({
        updatedAt: at,
        updatedBy: 'u2',
        createdAt: asked.createdAt,
        reviewRequestedAt: asked.reviewRequestedAt,
        reviewRequestedBy: 'u3',
      })
      expect(await repo.getDocument('projects', id)).toEqual(doc)
      expect(events.at(-1)).toEqual({
        type: 'entry.afterUnpublish',
        collection: 'projects',
        id,
        locales: listed,
        actor: 'u2',
      })
    }
    const kept = await env.DB.prepare('SELECT published_at FROM c_projects__draft WHERE id = ?')
      .bind(id)
      .first<{ published_at: string }>()
    expect(kept?.published_at).toBe(live.publishedAt)
  })
})

describe('racing writes of a singleton', () => {
  /** A singleton live in two locales; `en` published again, so its two main rows are equal. */
  async function partlyPublished() {
    const { repo } = setup()
    const save = (en: string, vi: string) =>
      repo.update(
        'contact-info',
        '_',
        { data: { phone: '1' }, locales: { en: { address: en }, vi: { address: vi } } },
        null,
      )
    await save('Street', 'Pho')
    await repo.publish('contact-info', '_', 'all', null)
    await save('Street 2', 'Pho 2')
    await repo.publish('contact-info', '_', ['en'], null)
    return repo
  }

  it('an unpublish that a discard overtook is stale and loses nothing', async () => {
    for (const locales of ['all', ['en']] as const) {
      const repo = await partlyPublished()
      const racing = new ContentRepo(
        racingDb(env.DB, () => repo.discardDraft('contact-info', '_', null)),
        config,
        { now: clock() },
      )
      const late = racing.unpublish('contact-info', '_', locales as string[] | 'all', null)
      expect((await rejection(late)).details).toMatchObject({ reason: 'stale_entry' })
      const doc = await repo.getDocument('contact-info', '_')
      expect(doc?.status).toEqual({ en: 'published', vi: 'published' })
      expect(doc?.locales).toEqual({ en: { address: 'Street 2' }, vi: { address: 'Pho' } })
      await resetContent(env.DB, config)
    }
  })

  it('a save that a review request overtook is stale and keeps the request', async () => {
    const { repo } = setup()
    await repo.update('contact-info', '_', { data: { phone: '1' } }, null)
    const racing = new ContentRepo(
      racingDb(env.DB, () => repo.requestReview('contact-info', '_', 'u3')),
      config,
      { now: clock() },
    )
    const late = racing.update('contact-info', '_', { data: { phone: '2' } }, null)
    expect((await rejection(late)).details).toMatchObject({ reason: 'stale_entry' })
    const doc = await repo.getDocument('contact-info', '_')
    expect(doc?.reviewRequestedBy).toBe('u3')
    expect(doc?.data.phone).toBe('1')
  })
})

describe('draft locale rows left without their draft main row', () => {
  it('a singleton with such a row and no main row can be saved again', async () => {
    const { repo } = setup()
    const both = { en: { address: 'Street' }, vi: { address: 'Pho' } }
    await repo.update('contact-info', '_', { data: { phone: '1' }, locales: both }, null)
    // As a write race of an earlier version could leave it.
    await env.DB.prepare('DELETE FROM c_contact_info__draft').run()
    expect(await repo.getDocument('contact-info', '_')).toBeNull()

    const en = (address: string) => ({ data: { phone: '2' }, locales: { en: { address } } })
    // Two racing first saves: the second is stale.
    let first: EntryDocument | null = null
    const racing = new ContentRepo(
      racingDb(env.DB, async () => {
        first = await repo.update('contact-info', '_', en('New street'), 'u2')
      }),
      config,
      { now: clock() },
    )
    const late = await rejection(racing.update('contact-info', '_', en('Late'), null))
    expect(late.details).toMatchObject({ reason: 'stale_entry', updatedBy: 'u2' })

    // The save replaces the language it names; the other one is a draft of the entry again.
    const doc = await repo.getDocument('contact-info', '_')
    expect(doc).toEqual(first)
    expect(doc?.locales).toEqual({ en: { address: 'New street' }, vi: { address: 'Pho' } })
    expect(doc?.status).toEqual({ en: 'draft', vi: 'draft' })

    const second = await repo.update('contact-info', '_', en('Third street'), null)
    expect(second.locales.en?.address).toBe('Third street')
    const live = await repo.publish('contact-info', '_', 'all', null)
    expect(live.status).toEqual({ en: 'published', vi: 'published' })
  })

  it('a full unpublish that a publish of one overtook is stale and loses nothing', async () => {
    const { repo } = setup()
    const both = { en: { title: 'E' }, vi: { title: 'V' } }
    const { id } = await repo.create('projects', { locales: both }, null)
    await repo.publish('projects', id, 'all', null)
    await repo.update('projects', id, { locales: both }, null)
    await repo.unpublish('projects', id, ['en'], null)
    // As a write race of an earlier version could leave it.
    await env.DB.prepare('DELETE FROM c_projects__draft WHERE id = ?').bind(id).run()
    const racing = new ContentRepo(
      racingDb(env.DB, () => repo.publish('projects', id, ['en'], 'u2')),
      config,
      { now: clock() },
    )
    const late = await rejection(racing.unpublish('projects', id, 'all', null))
    expect(late.details).toMatchObject({ reason: 'stale_entry', updatedBy: 'u2' })
    const doc = await repo.getDocument('projects', id)
    expect(doc?.status).toEqual({ en: 'published', vi: 'changed' })
    expect(await count('c_projects', id)).toBe(1)
  })
})
