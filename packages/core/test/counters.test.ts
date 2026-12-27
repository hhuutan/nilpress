import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  counterStatements,
  counterTablesOf,
  entryCounts,
  rebuildCountersSql,
  recountStep,
} from '../src/content/counters'
import { defineCollection, defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { type ResolvedCollection, type ResolvedConfig, resolveConfig } from '../src/content/resolve'
import { emptyState } from '../src/content/rows'
import { countEntries } from '../src/content/summaries'
import type { RepoError } from '../src/content/types'
import { slug, text } from '../src/fields/builders'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { racingDb } from './helpers/racing-db'

const db = env.DB
const config = resolveConfig(testConfig)

const plainConfig = resolveConfig(
  defineConfig({
    site: { url: 'https://example.test', name: 'Test Site' },
    locales: { default: 'en', available: ['en', 'vi'] },
    collections: [
      defineCollection('articles', {
        drafts: true,
        fields: { title: text({ required: true }), slug: slug({ from: 'title' }) },
      }),
    ],
  }),
)

let t = Date.UTC(2026, 10, 27)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

const repoOf = (cfg: ResolvedConfig = config, on: D1Database = db) =>
  new ContentRepo(on, cfg, { now })

/** The counters of `collection` that are not 0 (a missing row reads as 0). */
async function readCounters(collection: string): Promise<Record<string, number>> {
  const { results } = await db
    .prepare('SELECT key, n FROM np_counters WHERE collection = ? ORDER BY key')
    .bind(collection)
    .all<{ key: string; n: number }>()
  return Object.fromEntries(results.filter((r) => r.n !== 0).map((r) => [r.key, r.n]))
}

/** The same numbers from `countEntries`, which counts the entries. */
async function exactCounters(
  collection: string,
  cfg: ResolvedConfig = config,
): Promise<Record<string, number>> {
  const counts = await countEntries(
    {
      db,
      locales: cfg.locales,
      collection: (name) => cfg.collections.get(name) as ResolvedCollection,
    },
    collection,
  )
  const { missing, ...rest } = counts
  const all: [string, number][] = [
    ...Object.entries(rest),
    ...Object.entries(missing).map(([l, n]): [string, number] => [`locale:${l}`, rest.total - n]),
  ]
  return Object.fromEntries(all.filter(([, n]) => n !== 0).sort(([a], [b]) => (a < b ? -1 : 1)))
}

async function expectExact(step: string, collection = 'projects', cfg = config) {
  const exact = await exactCounters(collection, cfg)
  expect(await readCounters(collection), step).toEqual(exact)
  return exact
}

const rejection = (p: Promise<unknown>): Promise<RepoError> =>
  p.then(
    () => {
      throw new Error('expected the promise to reject')
    },
    (e: RepoError) => e,
  )

const en = (title: string) => ({ en: { title } })
const both = (title: string) => ({ en: { title }, vi: { title: `${title} vi` } })

beforeEach(async () => {
  await resetContent(db, config)
  await resetContent(db, plainConfig)
})

describe('collection counters', () => {
  it('counters equal the exact counts after every write kind, a failed batch and a save that races a review request', async () => {
    const repo = repoOf()
    const one = await repo.create('projects', { locales: en('One') }, null)
    expect(await expectExact('create in en')).toEqual({ 'locale:en': 1, notLive: 1, total: 1 })
    const two = await repo.create('projects', { locales: both('Two') }, null)
    await expectExact('create in en and vi')
    await repo.update('projects', one.id, { locales: { vi: { title: 'Mot' } } }, null)
    expect(await expectExact('a save that adds vi')).toEqual({
      'locale:en': 2,
      'locale:vi': 2,
      notLive: 2,
      total: 2,
    })

    await repo.publish('projects', two.id, ['en'], null)
    await expectExact('publish en')
    await repo.publish('projects', two.id, 'all', null)
    expect(await expectExact('publish all')).toMatchObject({ published: 1, notLive: 1 })
    await repo.unpublish('projects', two.id, ['vi'], null)
    await expectExact('unpublish vi')
    await repo.unpublish('projects', two.id, 'all', null)
    await expectExact('unpublish all')

    await repo.publish('projects', two.id, 'all', null)
    await repo.update('projects', two.id, { locales: en('Two again') }, null)
    await expectExact('a save of a published entry')
    await repo.discardDraft('projects', two.id, null)
    await expectExact('discard the draft')

    await repo.requestReview('projects', one.id, null)
    expect(await expectExact('request a review')).toMatchObject({ inReview: 1 })
    await repo.requestReview('projects', one.id, null)
    await expectExact('request it again')
    await repo.publish('projects', one.id, 'all', null)
    expect(await expectExact('publish the reviewed entry')).toEqual({
      'locale:en': 2,
      'locale:vi': 2,
      published: 2,
      total: 2,
    })

    await repo.delete('projects', two.id, null)
    expect(await expectExact('delete')).toMatchObject({ total: 1 })

    // A slug is unique among live rows, so a create fails on it in a collection without drafts.
    const category = { locales: { en: { name: 'Oak', slug: 'oak' } } }
    await repo.create('categories', category, null)
    const before = await expectExact('a category', 'categories')
    const taken = await rejection(repo.create('categories', category, null))
    expect(taken.code).toBe('slug_taken')
    expect(await expectExact('a failed create', 'categories')).toEqual(before)
    const clash = await repo.create(
      'projects',
      { locales: { en: { title: 'x', slug: 'one' } } },
      null,
    )
    const pending = await expectExact('a draft with a taken slug')
    expect((await rejection(repo.publish('projects', clash.id, 'all', null))).code).toBe(
      'slug_taken',
    )
    expect(await expectExact('a failed publish')).toEqual(pending)

    const raced = await repo.create('projects', { locales: en('Raced') }, null)
    const saving = repoOf(
      config,
      racingDb(db, () => repo.requestReview('projects', raced.id, null)),
    )
    const stale = await rejection(
      saving.update('projects', raced.id, { locales: en('Late') }, null),
    )
    expect(stale.details).toMatchObject({ reason: 'stale_entry' })
    expect(await expectExact('a save that raced a review request')).toMatchObject({ inReview: 1 })
    expect((await repo.getDocument('projects', raced.id))?.locales.en?.title).toBe('Raced')
    expect((await repo.getDocument('projects', raced.id))?.reviewRequestedAt).not.toBeNull()

    await repo.delete('projects', raced.id, null)
    const asked = await repo.create('projects', { locales: en('Asked') }, null)
    const asking = repoOf(
      config,
      racingDb(db, () => repo.requestReview('projects', asked.id, null)),
    )
    const second = await rejection(asking.requestReview('projects', asked.id, null))
    expect(second.details).toMatchObject({ reason: 'stale_entry' })
    expect(await expectExact('two racing review requests')).toMatchObject({ inReview: 1 })
  })

  it('a review request that races a delete is stale and counts nothing', async () => {
    const repo = repoOf()
    const doc = await repo.create('projects', { locales: en('Gone') }, null)
    const racing = repoOf(
      config,
      racingDb(db, () => repo.delete('projects', doc.id, null)),
    )
    const err = await rejection(racing.requestReview('projects', doc.id, null))
    expect(err.details).toMatchObject({ reason: 'stale_entry' })
    expect(await expectExact('after the delete')).toEqual({})
  })

  it('a collection without drafts and a collection without localized fields count too', async () => {
    const repo = repoOf()
    const oak = await repo.create('categories', { locales: { en: { name: 'Oak' } } }, null)
    expect(await expectExact('create', 'categories')).toEqual({
      'locale:en': 1,
      published: 1,
      total: 1,
    })
    await repo.update('categories', oak.id, { locales: { vi: { name: 'Soi' } } }, null)
    expect(await expectExact('save', 'categories')).toMatchObject({ 'locale:vi': 1 })
    await repo.delete('categories', oak.id, null)
    expect(await expectExact('delete', 'categories')).toEqual({})

    const plain = repoOf(plainConfig)
    const a = await plain.create('articles', { data: { title: 'A' } }, null)
    expect(await expectExact('create', 'articles', plainConfig)).toEqual({ notLive: 1, total: 1 })
    await plain.requestReview('articles', a.id, null)
    await expectExact('review', 'articles', plainConfig)
    await plain.publish('articles', a.id, 'all', null)
    expect(await expectExact('publish', 'articles', plainConfig)).toEqual({
      published: 1,
      total: 1,
    })
    await plain.update('articles', a.id, { data: { title: 'B' } }, null)
    await plain.unpublish('articles', a.id, 'all', null)
    await expectExact('unpublish', 'articles', plainConfig)
  })

  it('a singleton has no counters', async () => {
    await repoOf().update('contact-info', '_', { data: { phone: '1' } }, null)
    expect(await readCounters('contact-info')).toEqual({})
  })

  it('a write moves the numbers of a recount in progress for the entries it has counted', async () => {
    const col = config.collections.get('projects') as ResolvedCollection
    const zero = entryCounts(col, emptyState('m'))
    const one = { ...zero, total: 1, notLive: 1, locales: { en: 1 } }
    await db.batch(
      ['total', 'notLive', 'locale:en', 'locale:vi'].map((key) =>
        db.prepare("INSERT INTO np_counters VALUES ('projects', ?, 5)").bind(`~${key}`),
      ),
    )
    const scratch = async () =>
      Object.entries(await readCounters('projects')).filter(([k]) => k.startsWith('~'))
    const untouched = await scratch()
    const write = (id: string) => db.batch(counterStatements(db, col, id, zero, one))

    await write('a')
    expect(await scratch(), 'no recount in progress').toEqual(untouched)
    await db.prepare("INSERT INTO np_counter_recounts VALUES ('categories', 'z')").run()
    await write('a')
    expect(await scratch(), "another collection's recount").toEqual(untouched)
    await db.prepare("INSERT INTO np_counter_recounts VALUES ('projects', 'm')").run()
    await write('n')
    expect(await scratch(), 'an entry after the cursor').toEqual(untouched)
    await write('m')
    expect(await scratch(), 'the entry at the cursor').toEqual([
      ['~locale:en', 6],
      ['~locale:vi', 5],
      ['~notLive', 6],
      ['~total', 6],
    ])
    expect(await readCounters('projects')).toMatchObject({ total: 4, notLive: 4, 'locale:en': 4 })
    expect(counterStatements(db, col, 'm', one, { ...one })).toEqual([])
  })

  it('a rebuild counts every entry again, exactly, and drops a recount in progress', async () => {
    const repo = repoOf()
    const ids: string[] = []
    for (const name of ['A', 'B', 'C', 'D']) {
      ids.push((await repo.create('projects', { locales: both(name) }, null)).id)
    }
    await repo.publish('projects', ids[0] as string, 'all', null)
    await repo.publish('projects', ids[1] as string, ['en'], null)
    await repo.publish('projects', ids[2] as string, 'all', null)
    await repo.update('projects', ids[2] as string, { locales: en('C again') }, null)
    await repo.requestReview('projects', ids[3] as string, null)
    // Live with a draft locale row but no draft main row: not live by its locale row alone.
    await db.prepare('DELETE FROM c_projects__draft WHERE id = ?').bind(ids[1]).run()
    await repo.create('categories', { locales: { en: { name: 'Oak' } } }, null)
    const plain = repoOf(plainConfig)
    await plain.create('articles', { data: { title: 'A' } }, null)

    await db.batch([
      db.prepare('UPDATE np_counters SET n = n + 7'),
      db.prepare("INSERT INTO np_counters VALUES ('projects', '~total', 3)"),
      db.prepare("INSERT INTO np_counter_recounts VALUES ('projects', 'm')"),
    ])
    for (const [name, cfg] of [
      ['projects', config],
      ['categories', config],
      ['articles', plainConfig],
    ] as const) {
      const col = cfg.collections.get(name) as ResolvedCollection
      await db.batch(rebuildCountersSql(counterTablesOf(col)).map((s) => db.prepare(s)))
      await expectExact('rebuilt', name, cfg)
    }
    expect(await db.prepare('SELECT * FROM np_counter_recounts').first()).toBeNull()
  })

  it('a rebuild does not count a draft locale row whose entry has no main row', async () => {
    const repo = repoOf()
    const { id } = await repo.create('projects', { locales: both('Lost') }, null)
    await repo.create('projects', { locales: en('Kept') }, null)
    await db.prepare('DELETE FROM c_projects__draft WHERE id = ?').bind(id).run()
    const col = config.collections.get('projects') as ResolvedCollection
    await db.batch(rebuildCountersSql(counterTablesOf(col)).map((s) => db.prepare(s)))
    expect(await expectExact('rebuilt')).toEqual({ 'locale:en': 1, notLive: 1, total: 1 })
  })

  it('a publish and a delete racing a review request: the later one is stale, the counts stay exact', async () => {
    const repo = repoOf()
    const { id } = await repo.create('projects', { locales: en('Asked') }, null)
    const late = (before: () => Promise<unknown>) => repoOf(config, racingDb(db, before))
    const stale = async (p: Promise<unknown>, step: string) => {
      expect((await rejection(p)).details, step).toMatchObject({ reason: 'stale_entry' })
      return expectExact(step)
    }
    const ask = () => repo.requestReview('projects', id, null)

    const afterPublish = await stale(late(ask).publish('projects', id, 'all', null), 'publish')
    expect(afterPublish).toEqual({ 'locale:en': 1, inReview: 1, notLive: 1, total: 1 })
    await repo.publish('projects', id, 'all', null)
    await repo.update('projects', id, { locales: en('Asked again') }, null)
    await stale(late(ask).delete('projects', id, null), 'delete')
    expect(await repo.getDocument('projects', id)).not.toBeNull()

    // The other way round: the review request comes second.
    await repo.discardDraft('projects', id, null)
    await repo.update('projects', id, { locales: en('Third') }, null)
    const publishing = late(() => repo.publish('projects', id, 'all', null))
    const published = await stale(publishing.requestReview('projects', id, null), 'request')
    expect(published).toEqual({ 'locale:en': 1, published: 1, total: 1 })
  })
})

describe('recount', () => {
  const drift = () => db.prepare('UPDATE np_counters SET n = n * 3 + 11').run()
  const recounts = async () =>
    (await db.prepare('SELECT collection, cursor FROM np_counter_recounts').all()).results
  const scratch = async (collection = 'projects') =>
    Object.fromEntries(
      Object.entries(await readCounters(collection)).filter(([k]) => k.startsWith('~')),
    )

  /** `n` projects: drafts, published ones, ones in review and published ones with a draft. */
  async function makeProjects(n: number, repo = repoOf()): Promise<string[]> {
    const ids: string[] = []
    for (let i = 0; i < n; i++) {
      const input = { locales: i % 2 === 0 ? both(`P ${i}`) : en(`P ${i}`) }
      const { id } = await repo.create('projects', input, null)
      ids.push(id)
      if (i % 4 === 1) await repo.requestReview('projects', id, null)
      if (i % 4 >= 2) await repo.publish('projects', id, 'all', null)
      if (i % 4 === 3) await repo.update('projects', id, { locales: en(`P ${i} again`) }, null)
    }
    return ids.sort()
  }

  /** Runs `recountBatch` from `cursor` to the end; the entries it counted. */
  async function finish(repo: ContentRepo, cursor: string | null = null, limit = 5) {
    let at = cursor
    let processed = 0
    do {
      const r = await repo.recountBatch('projects', at, { limit })
      processed += r.processed
      at = r.cursor
    } while (at !== null)
    return processed
  }

  it('a recount in batches repairs drifted counters while writes go on', async () => {
    const repo = repoOf()
    const ids = await makeProjects(12)
    await db.batch([
      db.prepare('UPDATE np_counters SET n = n * 3 + 11'),
      // An entry in every locale but no counter for one of them.
      db.prepare("DELETE FROM np_counters WHERE key = 'locale:vi'"),
    ])
    const first = await repo.recountBatch('projects', null, { limit: 5 })
    expect(first).toEqual({ processed: 5, cursor: ids[4] })
    const cursor = first.cursor as string

    // Ids are random: create entries until one lands on each side of the cursor.
    let before = 0
    let after = 0
    while (before === 0 || after === 0) {
      const { id } = await repo.create('projects', { locales: both('New') }, null)
      if (id <= cursor) before++
      else after++
    }
    // Entries already counted: one published, one deleted (the one at the cursor).
    const drafted = await db
      .prepare('SELECT id FROM c_projects__draft WHERE id < ? ORDER BY id LIMIT 1')
      .bind(cursor)
      .first<{ id: string }>()
    await repo.publish('projects', drafted?.id as string, 'all', null)
    await repo.delete('projects', cursor, null)
    const second = await repo.recountBatch('projects', cursor, { limit: 5 })
    expect(second.processed).toBe(5)
    // Entries before the cursor and after it are deleted.
    await repo.delete('projects', ids[0] as string, null)
    await repo.delete('projects', ids[11] as string, null)
    await finish(repo, second.cursor)
    await expectExact('recounted')
    expect(await scratch()).toEqual({})
    expect(await recounts()).toEqual([])
    // Still exact after the next writes.
    await makeProjects(2)
    await expectExact('written after the recount')
  })

  it('a recount counts each entry as the exact count does, whatever its rows', async () => {
    const repo = repoOf()
    const ids = await makeProjects(8)
    const add = async (title: string) =>
      (await repo.create('projects', { locales: both(title) }, null)).id
    // Live with a draft locale row but no draft main row; a draft locale row without any main row.
    const partly = await add('Partly')
    await repo.publish('projects', partly, ['en'], null)
    const orphan = await add('Orphan')
    for (const id of [partly, orphan]) {
      await db.prepare('DELETE FROM c_projects__draft WHERE id = ?').bind(id).run()
    }
    for (const limit of [1, 3, 9, 100]) {
      await drift()
      expect(await finish(repo, null, limit), `limit ${limit}`).toBe(ids.length + 1)
      await expectExact(`limit ${limit}`)
    }
    // Collections without drafts and without localized fields, and an empty one.
    const plain = repoOf(plainConfig)
    await repo.create('categories', { locales: { en: { name: 'Oak' } } }, null)
    await plain.create('articles', { data: { title: 'A' } }, null)
    await drift()
    expect(await repo.recountBatch('categories', null, { limit: 5 })).toEqual({
      processed: 1,
      cursor: null,
    })
    await expectExact('categories', 'categories')
    await plain.recountBatch('articles', null, { limit: 5 })
    await expectExact('articles', 'articles', plainConfig)
  })

  it('a start clears what an earlier recount left, and an empty collection ends at 0', async () => {
    const repo = repoOf()
    await db.batch([
      db.prepare("INSERT INTO np_counters VALUES ('projects', '~total', 9), ('projects', '~x', 9)"),
      db.prepare("INSERT INTO np_counters VALUES ('projects', 'total', 4)"),
      db.prepare("INSERT INTO np_counter_recounts VALUES ('projects', 'm')"),
    ])
    expect(await finish(repo)).toBe(0)
    expect(await readCounters('projects')).toEqual({})
    const ids = await makeProjects(3)
    await db.batch([
      db.prepare("INSERT INTO np_counters VALUES ('projects', '~total', 9), ('projects', '~x', 9)"),
      db.prepare("INSERT INTO np_counter_recounts VALUES ('projects', ?)").bind(ids[1]),
    ])
    await repo.recountBatch('projects', null, { limit: 1 })
    expect(await scratch()).toMatchObject({ '~total': 1 })
    expect(await scratch()).not.toHaveProperty('~x')
    expect(await recounts()).toEqual([{ collection: 'projects', cursor: ids[0] }])
  })

  it('two recounts of one collection never add a page twice', async () => {
    const repo = repoOf()
    const ids = await makeProjects(9)
    await drift()
    const one = await repo.recountBatch('projects', null, { limit: 3 })
    // Two callers hold the same cursor: the second adds nothing and is told where the first is.
    const two = await repo.recountBatch('projects', one.cursor, { limit: 3 })
    expect(two).toEqual({ processed: 3, cursor: ids[5] })
    expect(await repo.recountBatch('projects', one.cursor, { limit: 3 })).toEqual({
      processed: 0,
      cursor: ids[5],
    })
    // At the same moment too.
    const pair = await Promise.all([
      repo.recountBatch('projects', ids[5] as string, { limit: 2 }),
      repo.recountBatch('projects', ids[5] as string, { limit: 2 }),
    ])
    expect(pair.map((r) => r.processed).sort()).toEqual([0, 2])
    expect(pair.map((r) => r.cursor)).toEqual([ids[7], ids[7]])
    await finish(repo, ids[7])
    await expectExact('recounted')
    // The recount ended under a caller that still holds a cursor: it does not start another.
    expect(await repo.recountBatch('projects', ids[7] as string, { limit: 3 })).toEqual({
      processed: 0,
      cursor: null,
    })
    expect(await recounts()).toEqual([])
    // One caller starts again under another: they finish the new recount together.
    await drift()
    const old = await repo.recountBatch('projects', null, { limit: 6 })
    await repo.recountBatch('projects', null, { limit: 2 })
    expect(await finish(repo, old.cursor)).toBe(7)
    await expectExact('restarted')
  })

  it('a step without a cursor starts a recount when none is in progress, else goes on', async () => {
    const ids = await makeProjects(4)
    const col = config.collections.get('projects') as ResolvedCollection
    const step = () =>
      recountStep(db, counterTablesOf(col), {
        limit: 2,
        restart: false,
        locales: config.locales.available,
      })
    await drift()
    expect(await step()).toEqual({ processed: 2, done: false, cursor: ids[1] })
    expect(await step()).toEqual({ processed: 2, done: true, cursor: null })
    await expectExact('recounted')
  })

  it('a locale added to the config during a recount is counted', async () => {
    const more = resolveConfig({
      ...testConfig,
      locales: { ...testConfig.locales, available: [...testConfig.locales.available, 'fr'] },
    } as never)
    const ids = await makeProjects(4)
    const { cursor } = await repoOf().recountBatch('projects', null, { limit: 2 })
    const repo = repoOf(more)
    await repo.update('projects', ids[0] as string, { locales: { fr: { title: 'Un' } } }, null)
    await finish(repo, cursor)
    expect(await expectExact('recounted', 'projects', more)).toMatchObject({ 'locale:fr': 1 })
  })

  it('refuses a singleton', async () => {
    const p = repoOf().recountBatch('contact-info', null, { limit: 5 })
    expect((await rejection(p)).code).toBe('bad_request')
  })
})
