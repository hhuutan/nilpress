import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { defineCollection, defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import { type ContentEvent, RepoError } from '../src/content/types'
import { slug, text } from '../src/fields/builders'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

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
