import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ftsRowsFor } from '../src/content/fts'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import { type ContentEvent, type EntryDocument, RepoError } from '../src/content/types'
import type { RichTextDoc } from '../src/richtext/types'
import { newId } from '../src/util/id'
import { applySchema, resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

vi.mock('../src/util/id', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/util/id')>()
  return { newId: vi.fn(mod.newId) }
})

const config = resolveConfig(testConfig)
const projects = config.collections.get('projects')
const C1 = 'cat000000001'
const C2 = 'cat000000002'

function clock(): () => string {
  let t = Date.UTC(2026, 10, 27)
  return () => {
    t += 1000
    return new Date(t).toISOString()
  }
}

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

const doc: RichTextDoc = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Cải tạo nhà bếp', marks: ['bold'] }] },
  ],
}

beforeEach(async () => {
  await applySchema(env.DB, config)
})

describe('ContentRepo.create (drafts)', () => {
  it('writes a draft and reads it back as a document', async () => {
    const { repo } = setup()
    const created = await repo.create(
      'projects',
      { data: { featured: true, tags: [C1, C2] }, locales: { en: { title: 'Hello' } } },
      'u1',
    )
    const got = await repo.getDocument('projects', created.id)
    expect(got).toEqual(created)
    expect(got?.id).toMatch(/^[0-9a-z]{12}$/)
    expect(got?.collection).toBe('projects')
    expect(got?.status).toEqual({ en: 'draft' })
    expect(got?.locales.en?.slug).toBe('hello')
    expect(got?.locales.en?.title).toBe('Hello')
    expect(got?.data.tags).toEqual([C1, C2])
    expect(got?.data.featured).toBe(true)
    expect(got?.publishedAt).toBeNull()
    expect(got?.sharedChanged).toBe(false)
    expect(got?.reviewRequestedAt).toBeNull()
    expect(got?.createdBy).toBe('u1')
    expect(got?.updatedBy).toBe('u1')
  })

  it('does not enforce required fields on drafts', async () => {
    const { repo } = setup()
    const created = await repo.create('projects', { locales: { en: {} } }, null)
    expect(created.status).toEqual({ en: 'draft' })
    expect(created.locales.en?.title).toBeNull()
  })

  it('stores richText input { doc } and reads it back as { doc, html }', async () => {
    const { repo } = setup()
    const created = await repo.create(
      'projects',
      { locales: { en: { title: 'Rich', body: { doc, html: '<script>x</script>' } } } },
      null,
    )
    const got = await repo.getDocument('projects', created.id)
    expect(got?.locales.en?.body).toEqual({ doc, html: '<p><strong>Cải tạo nhà bếp</strong></p>' })
  })

  it('preserves the order of many-relations and drops duplicates', async () => {
    const { repo } = setup()
    const created = await repo.create('projects', { data: { tags: [C2, C1, C2] } }, null)
    expect((await repo.getDocument('projects', created.id))?.data.tags).toEqual([C2, C1])
  })

  it('rejects create on a singleton', async () => {
    const { repo } = setup()
    const err = await rejection(repo.create('contact-info', { data: { phone: '1' } }, null))
    expect(err.code).toBe('bad_request')
  })

  it('rejects an unknown collection', async () => {
    const { repo } = setup()
    expect((await rejection(repo.create('nope', {}, null))).code).toBe('not_found')
    expect((await rejection(repo.getDocument('nope', 'x'))).code).toBe('not_found')
  })
})

describe('ContentRepo.update (drafts)', () => {
  it('adds a locale as a draft and keeps the others', async () => {
    const { repo } = setup()
    const created = await repo.create('projects', { locales: { en: { title: 'Hello' } } }, 'u1')
    const updated = await repo.update(
      'projects',
      created.id,
      { locales: { vi: { title: 'Xin chào' } } },
      'u2',
    )
    expect(updated.status).toEqual({ en: 'draft', vi: 'draft' })
    expect(updated.locales.vi?.slug).toBe('xin-chao')
    expect(updated.locales.en?.title).toBe('Hello')
    expect(updated.createdAt).toBe(created.createdAt)
    expect(updated.createdBy).toBe('u1')
    expect(updated.updatedBy).toBe('u2')
    expect(updated.updatedAt > created.updatedAt).toBe(true)
    expect(await repo.getDocument('projects', created.id)).toEqual(updated)
  })

  it('merges partial input and keeps an explicit slug', async () => {
    const { repo } = setup()
    const created = await repo.create(
      'projects',
      { data: { featured: true, tags: [C1] }, locales: { en: { title: 'One', slug: 'custom' } } },
      null,
    )
    const updated = await repo.update(
      'projects',
      created.id,
      { data: { category: C2 }, locales: { en: { title: 'Two' } } },
      null,
    )
    expect(updated.data).toMatchObject({ featured: true, tags: [C1], category: C2 })
    expect(updated.locales.en).toMatchObject({ title: 'Two', slug: 'custom' })
  })

  it('rejects a stale expectedUpdatedAt with conflict and writes nothing', async () => {
    const { repo } = setup()
    const created = await repo.create('projects', { locales: { en: { title: 'A' } } }, null)
    const err = await rejection(
      repo.update(
        'projects',
        created.id,
        { locales: { en: { title: 'B' } }, expectedUpdatedAt: '2000-01-01T00:00:00.000Z' },
        null,
      ),
    )
    expect(err.code).toBe('conflict')
    expect(await repo.getDocument('projects', created.id)).toEqual(created)
    const ok = await repo.update(
      'projects',
      created.id,
      { locales: { en: { title: 'B' } }, expectedUpdatedAt: created.updatedAt },
      null,
    )
    expect(ok.locales.en?.title).toBe('B')
  })

  it('rejects an unknown id with not_found', async () => {
    const { repo } = setup()
    const err = await rejection(repo.update('projects', 'zzzzzzzzzzzz', { data: {} }, null))
    expect(err.code).toBe('not_found')
  })

  it('copies live rows into the draft when editing a published entry', async () => {
    const { repo } = setup()
    const id = 'live00000001'
    const t0 = '2026-01-01T00:00:00.000Z'
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO c_projects (id, created_at, updated_at, created_by, updated_by, published_at, featured) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(id, t0, t0, 'author', 'author', t0, 1),
      env.DB.prepare(
        'INSERT INTO c_projects_locales (entry_id, locale, updated_at, published_at, title, slug) VALUES (?, ?, ?, ?, ?, ?)',
      ).bind(id, 'en', t0, t0, 'Live', 'live'),
      env.DB.prepare(
        'INSERT INTO c_projects_locales (entry_id, locale, updated_at, published_at, title, slug) VALUES (?, ?, ?, ?, ?, ?)',
      ).bind(id, 'vi', t0, t0, 'Sống', 'song'),
      env.DB.prepare(
        'INSERT INTO r_projects__tags (entry_id, target_id, position) VALUES (?, ?, ?)',
      ).bind(id, C1, 0),
    ])
    const before = await repo.getDocument('projects', id)
    expect(before?.status).toEqual({ en: 'published', vi: 'published' })
    expect(before?.publishedAt).toBe(t0)

    const updated = await repo.update(
      'projects',
      id,
      { locales: { en: { title: 'Edited' } } },
      'u2',
    )
    expect(updated.status).toEqual({ en: 'changed', vi: 'published' })
    // Only a localized field changed: the shared fields still equal the live ones.
    expect(updated.sharedChangedFields).toEqual([])
    expect(updated.sharedChanged).toBe(false)
    expect(updated.locales.en).toMatchObject({ title: 'Edited', slug: 'live' })
    expect(updated.locales.vi).toMatchObject({ title: 'Sống', slug: 'song' })
    expect(updated.data).toMatchObject({ featured: true, tags: [C1] })
    expect(updated.createdAt).toBe(t0)
    expect(updated.createdBy).toBe('author')
    expect(updated.publishedAt).toBe(t0)

    const live = await env.DB.prepare(
      "SELECT title FROM c_projects_locales WHERE entry_id = ? AND locale = 'en'",
    )
      .bind(id)
      .first<{ title: string }>()
    expect(live?.title).toBe('Live')
    const draftLocales = await env.DB.prepare(
      'SELECT locale FROM c_projects_locales__draft WHERE entry_id = ?',
    )
      .bind(id)
      .all<{ locale: string }>()
    expect(draftLocales.results.map((r) => r.locale)).toEqual(['en'])
    const draftTags = await env.DB.prepare(
      'SELECT target_id FROM r_projects__tags__draft WHERE entry_id = ?',
    )
      .bind(id)
      .all<{ target_id: string }>()
    expect(draftTags.results.map((r) => r.target_id)).toEqual([C1])
  })
})

describe('locale sort copies', () => {
  // Rows other tests wrote in SQL carry no copies.
  beforeEach(async () => {
    await resetContent(env.DB, config)
  })

  /** Live locale rows whose copies differ from their entry's live main row, in either table. */
  async function stale(): Promise<number> {
    let n = 0
    for (const table of ['c_projects', 'c_categories']) {
      const bad = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM ${table}_locales l JOIN ${table} m ON m.id = l.entry_id ` +
          'WHERE l.main__created_at IS NOT m.created_at OR l.main__published_at IS NOT m.published_at',
      ).first<{ n: number }>()
      n += bad?.n ?? 0
    }
    return n
  }

  /** The live locales of `id` in `table`, sorted. */
  async function liveLocales(table: string, id: string): Promise<string[]> {
    const { results } = await env.DB.prepare(
      `SELECT locale FROM ${table}_locales WHERE entry_id = ? ORDER BY locale`,
    )
      .bind(id)
      .all<{ locale: string }>()
    return results.map((r) => r.locale)
  }

  it("live locale rows carry their entry's created_at and published_at through every write", async () => {
    const { repo } = setup()
    const step = async (name: string, table: string, id: string, locales: string[]) => {
      expect(await liveLocales(table, id), name).toEqual(locales)
      expect(await stale(), name).toBe(0)
    }

    const created = await repo.create(
      'projects',
      { data: { featured: true }, locales: { en: { title: 'Oak' }, vi: { title: 'Gỗ sồi' } } },
      'u1',
    )
    const id = created.id
    await step('create', 'c_projects', id, [])
    const first = await repo.publish('projects', id, ['en'], 'u1')
    await step('publish en', 'c_projects', id, ['en'])
    await repo.update('projects', id, { data: { featured: false } }, 'u1')
    await repo.publish('projects', id, ['vi'], 'u1')
    await step('publish vi with a shared change', 'c_projects', id, ['en', 'vi'])
    await repo.unpublish('projects', id, ['vi'], 'u1')
    await step('unpublish vi', 'c_projects', id, ['en'])
    await repo.unpublish('projects', id, 'all', 'u1')
    await step('unpublish all', 'c_projects', id, [])
    const republished = await repo.publish('projects', id, 'all', 'u1')
    // The first publish time, kept while the entry was offline.
    expect(republished.publishedAt).toBe(first.publishedAt)
    await step('republish', 'c_projects', id, ['en', 'vi'])
    await repo.update('projects', id, { locales: { en: { title: 'Oak, again' } } }, 'u1')
    await repo.discardDraft('projects', id, 'u1')
    await step('discard a draft', 'c_projects', id, ['en', 'vi'])

    const category = await repo.create(
      'categories',
      { locales: { en: { name: 'Kitchens' } } },
      null,
    )
    await step('create without drafts', 'c_categories', category.id, ['en'])
    await repo.update('categories', category.id, { locales: { vi: { name: 'Nhà bếp' } } }, null)
    await step('a save without drafts', 'c_categories', category.id, ['en', 'vi'])
  })

  /**
   * A Worker that ran before the migration that added the copies writes live locale rows without
   * them. The entry's next live write fills them in, on the rows it leaves alone too.
   */
  it('a live locale row written without its copies is healed by the next save, publish or unpublish', async () => {
    const { repo } = setup()
    const forget = (table: string, id: string, locale: string) =>
      env.DB.prepare(
        `UPDATE ${table}_locales SET main__created_at = NULL, main__published_at = NULL ` +
          'WHERE entry_id = ? AND locale = ?',
      )
        .bind(id, locale)
        .run()

    const category = await repo.create(
      'categories',
      { locales: { en: { name: 'Kitchens' }, vi: { name: 'Nhà bếp' } } },
      null,
    )
    await forget('c_categories', category.id, 'vi')
    expect(await stale()).toBe(1)
    await repo.update('categories', category.id, { locales: { en: { name: 'Baths' } } }, null)
    expect(await stale(), 'a save without drafts').toBe(0)

    const project = await repo.create(
      'projects',
      { locales: { en: { title: 'Oak' }, vi: { title: 'Gỗ sồi' } } },
      null,
    )
    await repo.publish('projects', project.id, 'all', null)
    await forget('c_projects', project.id, 'vi')
    await repo.update('projects', project.id, { locales: { en: { title: 'Oak, again' } } }, null)
    await repo.publish('projects', project.id, ['en'], null)
    expect(await stale(), 'a publish of another locale').toBe(0)

    await forget('c_projects', project.id, 'vi')
    await repo.unpublish('projects', project.id, ['en'], null)
    expect(await liveLocales('c_projects', project.id)).toEqual(['vi'])
    expect(await stale(), 'an unpublish of another locale').toBe(0)
  })

  /**
   * An entry stored without a first publish time (written before the time was kept) gets one on
   * its next live write: the locale rows that write leaves alone get it too.
   */
  it('a live write that sets the first publish time updates the other live locale rows', async () => {
    const { repo } = setup()
    const t0 = '2026-01-01T00:00:00.000Z'
    const seed = (table: string, id: string) => [
      env.DB.prepare(
        `INSERT INTO ${table} (id, created_at, updated_at, published_at) VALUES (?, ?, ?, NULL)`,
      ).bind(id, t0, t0),
      ...['en', 'vi'].map((locale) =>
        env.DB.prepare(
          `INSERT INTO ${table}_locales (entry_id, locale, updated_at, published_at, ` +
            `${table === 'c_projects' ? 'title' : 'name'}, main__created_at, main__published_at) ` +
            'VALUES (?, ?, ?, ?, ?, ?, NULL)',
        ).bind(id, locale, t0, t0, `Old ${locale}`, t0),
      ),
    ]
    await env.DB.batch([
      ...seed('c_projects', 'old000000001'),
      ...seed('c_categories', 'old000000002'),
    ])
    expect(await stale()).toBe(0)

    await repo.update('categories', 'old000000002', { locales: { en: { name: 'New' } } }, null)
    await repo.update('projects', 'old000000001', { locales: { en: { title: 'New' } } }, null)
    await repo.publish('projects', 'old000000001', ['en'], null)
    const published = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM c_projects_locales WHERE main__published_at IS NOT NULL',
    ).first<{ n: number }>()
    expect(published?.n).toBe(2)
    expect(await stale()).toBe(0)
  })
})

describe('validation', () => {
  it('enforces required fields on create for collections without drafts', async () => {
    const { repo } = setup()
    const err = await rejection(repo.create('categories', { locales: { en: { slug: 'x' } } }, null))
    expect(err.code).toBe('validation_failed')
    expect(err.details).toContainEqual({ path: 'locales.en.name', code: 'required' })
    const none = await rejection(repo.create('categories', {}, null))
    expect(none.details).toContainEqual({ path: 'locales.en.name', code: 'required' })
  })

  it('rejects an unknown locale', async () => {
    const { repo } = setup()
    const err = await rejection(
      repo.create('projects', { locales: { fr: { title: 'Bonjour' } } }, null),
    )
    expect(err.code).toBe('validation_failed')
    expect(err.details).toContainEqual({ path: 'locales.fr', code: 'unknown_locale' })
  })

  it('rejects misplaced and unknown fields', async () => {
    const { repo } = setup()
    const err = await rejection(
      repo.create(
        'projects',
        { data: { title: 'x', nope: 1 }, locales: { en: { featured: true, tags: [C1] } } },
        null,
      ),
    )
    expect(err.code).toBe('validation_failed')
    expect(err.details).toEqual(
      expect.arrayContaining([
        { path: 'data.title', code: 'unknown_field' },
        { path: 'data.nope', code: 'unknown_field' },
        { path: 'locales.en.featured', code: 'unknown_field' },
        { path: 'locales.en.tags', code: 'unknown_field' },
      ]),
    )
  })

  it('prefixes type errors with their scope', async () => {
    const { repo } = setup()
    const err = await rejection(
      repo.create('projects', { data: { featured: 'yes' }, locales: { vi: { title: 1 } } }, null),
    )
    expect(err.details).toEqual(
      expect.arrayContaining([
        { path: 'data.featured', code: 'type' },
        { path: 'locales.vi.title', code: 'type' },
      ]),
    )
  })
})

describe('collections without drafts', () => {
  it('writes live rows and reports published locales', async () => {
    const { repo } = setup()
    const created = await repo.create('categories', { locales: { en: { name: 'Kitchens' } } }, null)
    expect(created.status).toEqual({ en: 'published' })
    expect(created.publishedAt).toBe(created.createdAt)
    expect(created.locales.en?.slug).toBeNull()
    const updated = await repo.update(
      'categories',
      created.id,
      { locales: { vi: { name: 'Nhà bếp' } } },
      null,
    )
    expect(updated.status).toEqual({ en: 'published', vi: 'published' })
    expect(updated.publishedAt).toBe(created.publishedAt)
  })

  it('rejects a duplicate live slug without touching the other entry', async () => {
    const { repo } = setup()
    const first = await repo.create(
      'categories',
      { locales: { en: { name: 'A', slug: 'dup-slug' } } },
      null,
    )
    const err = await rejection(
      repo.create('categories', { locales: { en: { name: 'B', slug: 'dup-slug' } } }, null),
    )
    expect(err.code).toBe('slug_taken')
    expect(err.details).toEqual({ locale: 'en', entryId: first.id })
    expect(await repo.getDocument('categories', first.id)).toEqual(first)
  })

  it('enforces required on every write against the merged values', async () => {
    const { repo, events } = setup()
    const created = await repo.create('categories', { locales: { en: { name: 'Lights' } } }, null)
    const addVi = await rejection(
      repo.update('categories', created.id, { locales: { vi: { slug: 'x' } } }, null),
    )
    expect(addVi.code).toBe('validation_failed')
    expect(addVi.details).toContainEqual({ path: 'locales.vi.name', code: 'required' })
    const clear = await rejection(
      repo.update('categories', created.id, { locales: { en: { name: null } } }, null),
    )
    expect(clear.code).toBe('validation_failed')
    expect(clear.details).toContainEqual({ path: 'locales.en.name', code: 'required' })
    expect(await repo.getDocument('categories', created.id)).toEqual(created)
    expect(events).toHaveLength(1)
    const ok = await repo.update('categories', created.id, { locales: { en: { slug: 'l' } } }, null)
    expect(ok.locales.en).toMatchObject({ name: 'Lights', slug: 'l' })
  })

  it('fails loudly on an id collision instead of overwriting', async () => {
    const { repo } = setup()
    vi.mocked(newId).mockReturnValueOnce('dupid0000001').mockReturnValueOnce('dupid0000001')
    const first = await repo.create('categories', { locales: { en: { name: 'First' } } }, null)
    // The counter guard, the batch's first statement, finds rows of an entry that is new.
    await expect(
      repo.create('categories', { locales: { en: { name: 'Second' } } }, null),
    ).rejects.toThrow(/malformed JSON/)
    expect(await repo.getDocument('categories', first.id)).toEqual(first)
  })
})

describe('singletons', () => {
  it('creates the singleton on first update with id _', async () => {
    const { repo } = setup()
    const first = await repo.update(
      'contact-info',
      '_',
      { data: { phone: '0123' }, locales: { vi: { address: 'Hà Nội' } } },
      null,
    )
    expect(first.id).toBe('_')
    expect(first.status).toEqual({ vi: 'draft' })
    const second = await repo.update('contact-info', '_', { data: { phone: '0456' } }, null)
    expect(second.data.phone).toBe('0456')
    expect(second.locales.vi?.address).toBe('Hà Nội')
    expect(await repo.getDocument('contact-info', '_')).toEqual(second)
  })
})

describe('events', () => {
  it('emits exactly one entry.afterSave per successful write', async () => {
    const { repo, events } = setup()
    const created = await repo.create('projects', { locales: { en: { title: 'E' } } }, 'u1')
    await repo.update(
      'projects',
      created.id,
      { locales: { vi: { title: 'V' }, en: { title: 'E2' } } },
      'u2',
    )
    await rejection(repo.update('projects', created.id, { locales: { fr: {} } }, 'u3'))
    expect(events).toEqual([
      {
        type: 'entry.afterSave',
        collection: 'projects',
        id: created.id,
        locales: ['en'],
        actor: 'u1',
        fields: ['title'],
      },
      {
        type: 'entry.afterSave',
        collection: 'projects',
        id: created.id,
        locales: ['en', 'vi'],
        actor: 'u2',
        fields: ['title'],
      },
    ])
  })
})

describe('emit failures', () => {
  it('logs a throwing listener and still resolves the committed write', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const repo = new ContentRepo(env.DB, config, {
        emit: () => {
          throw new Error('listener failed')
        },
      })
      const created = await repo.create('projects', { locales: { en: { title: 'Kept' } } }, null)
      expect((await repo.getDocument('projects', created.id))?.locales.en?.title).toBe('Kept')
      expect(logged).toHaveBeenCalledTimes(1)
    } finally {
      logged.mockRestore()
    }
  })
})

describe('full-text index', () => {
  async function ftsRows(id: string) {
    const { results } = await env.DB.prepare(
      'SELECT locale, v, title, body FROM c_projects_fts WHERE entry_id = ? ORDER BY locale',
    )
      .bind(id)
      .all()
    return results
  }

  it('rewrites the draft rows of an entry on each write', async () => {
    const { repo } = setup()
    const created = await repo.create(
      'projects',
      { locales: { en: { title: 'Đảo bếp', body: { doc } } } },
      null,
    )
    expect(await ftsRows(created.id)).toEqual([
      { locale: 'en', v: 'draft', title: 'dao bep', body: 'cai tao nha bep' },
    ])
    await repo.update('projects', created.id, { locales: { vi: { title: 'Gỗ sồi' } } }, null)
    expect(await ftsRows(created.id)).toEqual([
      { locale: 'en', v: 'draft', title: 'dao bep', body: 'cai tao nha bep' },
      { locale: 'vi', v: 'draft', title: 'go soi', body: '' },
    ])
  })

  it('ftsRowsFor folds values and indexes rich text as plain text', () => {
    if (!projects) throw new Error('missing projects')
    const d: EntryDocument = {
      id: 'x',
      collection: 'projects',
      createdAt: '',
      updatedAt: '',
      createdBy: null,
      updatedBy: null,
      publishedAt: null,
      data: {},
      locales: { en: { title: 'Đảo  BẾP', body: { doc, html: '' } }, vi: {} },
      status: { en: 'draft', vi: 'draft' },
      sharedChangedFields: [],
      sharedChanged: false,
      localeDates: {},
      lastPublish: null,
      reviewRequestedAt: null,
      reviewRequestedBy: null,
    }
    expect(ftsRowsFor(projects, d, 'draft', ['en', 'vi'])).toEqual([
      { locale: 'en', values: { v: 'draft', title: 'dao bep', body: 'cai tao nha bep' } },
      { locale: 'vi', values: { v: 'draft', title: '', body: '' } },
    ])
  })
})
