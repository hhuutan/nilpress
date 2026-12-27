import { env } from 'cloudflare:test'
import { html } from 'hono/html'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS } from '../src/auth/principal'
import { defineCollection, defineConfig } from '../src/content/define'
import { ftsGaps, ftsPlaces, ftsRanges, oldRowId } from '../src/content/fts'
import { ContentRepo } from '../src/content/repo'
import { type ResolvedConfig, resolveConfig } from '../src/content/resolve'
import type { ListQuery } from '../src/content/types'
import { text } from '../src/fields/builders'
import { defineTheme } from '../src/site/theme'
import { newId } from '../src/util/id'
import { countDb } from './helpers/count-db'
import { resetContent } from './helpers/db'

/**
 * A search reads its page from the search index in the order of its rowids. Whatever the index
 * holds (rows in date order, rows of an older version, or both), the pages are the ones a sort of
 * every match gives, computed here from the entries themselves.
 */

const db = env.DB
const theme = defineTheme({
  layout: ({ children }) => html`${children}`,
  routes: { home: { path: '/', view: () => 'home' } },
  notFound: () => 'gone',
})
const SITE = 'https://example.test'
const base = {
  site: { url: SITE, name: 'Example Co.' },
  locales: { default: 'en', available: ['en', 'vi'] },
}
const notes = (fallback: 'hide' | 'default') =>
  defineCollection('notes', {
    drafts: true,
    fallback,
    access: { read: 'public' },
    fields: { title: text({ required: true, localized: true, searchable: true }) },
  })
const hideInput = defineConfig({ ...base, collections: [notes('hide')], theme })
const fallbackInput = defineConfig({ ...base, collections: [notes('default')], theme })
const config = resolveConfig(hideInput)
const fallbackConfig = resolveConfig(fallbackInput)

let clock = Date.UTC(2026, 5, 1)
const now = () => new Date(++clock).toISOString()
const repoOf = (c: ResolvedConfig) => new ContentRepo(db, c, { now })

interface Note {
  id: string
  at: string
  titles: Record<string, string>
}

/** Live entries written in SQL, as an import does: no search rows. */
async function insert(entries: Note[]): Promise<void> {
  for (let i = 0; i < entries.length; i += 500) {
    const json = JSON.stringify(entries.slice(i, i + 500))
    await db.batch([
      db
        .prepare(
          "INSERT INTO c_notes (id, created_at, updated_at, published_at) SELECT value ->> 'id', " +
            "value ->> 'at', value ->> 'at', value ->> 'at' FROM json_each(?)",
        )
        .bind(json),
      db
        .prepare(
          'INSERT INTO c_notes_locales (entry_id, locale, updated_at, published_at, title) ' +
            "SELECT e.value ->> 'id', t.key, e.value ->> 'at', e.value ->> 'at', t.value " +
            "FROM json_each(?) e, json_each(e.value, '$.titles') t",
        )
        .bind(json),
    ])
  }
}

/** The search rows of `entries` as the versions before the date order wrote them. */
async function indexOld(entries: Note[]): Promise<void> {
  const rows = entries.flatMap((e) =>
    Object.entries(e.titles).map(([l, t]) => [oldRowId(e.id, l, 'live'), e.id, l, t]),
  )
  for (let i = 0; i < rows.length; i += 1000) {
    await db
      .prepare(
        'INSERT INTO c_notes_fts (rowid, entry_id, locale, v, title) SELECT value ->> 0, ' +
          "value ->> 1, value ->> 2, 'live', lower(value ->> 3) FROM json_each(?)",
      )
      .bind(JSON.stringify(rows.slice(i, i + 1000)))
      .run()
  }
}

async function reindex(c = config, start?: string, calls = Number.POSITIVE_INFINITY) {
  const repo = repoOf(c)
  let cursor: string | null = start ?? null
  let made = 0
  do {
    cursor = (await repo.reindexBatch('notes', cursor, { limit: 50, maxBytes: 1e9 })).cursor
    made += 1
  } while (cursor !== null && made < calls)
  return cursor
}

const count = async (where: string, ...params: unknown[]) =>
  (
    await db
      .prepare(`SELECT COUNT(*) AS n FROM c_notes_fts WHERE ${where}`)
      .bind(...params)
      .first<{ n: number }>()
  )?.n ?? 0
const OLD = 'rowid BETWEEN 1 AND 9007199254740992'
const LEFTOVER = 'rowid BETWEEN 1152921504606846976 AND 2305843009213693951'

/** The ids a search answers with, from the entries themselves. */
function expected(entries: Note[], word: string, locale: string, falls: boolean, asc = false) {
  const shown = entries.filter((e) => {
    const title = e.titles[locale] ?? (falls ? e.titles.en : undefined)
    return (
      title
        ?.toLowerCase()
        .split(' ')
        .some((w) => w.startsWith(word)) ?? false
    )
  })
  const key = (e: Note) => `${e.at}\u0000${e.id}`
  shown.sort((a, b) => (key(a) < key(b) ? -1 : 1))
  return (asc ? shown : shown.reverse()).map((e) => e.id)
}

/** The ids of every page of `q`, following `next`. */
async function follow(c: ResolvedConfig, q: ListQuery): Promise<string[]> {
  const ids: string[] = []
  let after: string | undefined
  for (let page = 0; page < 1000; page++) {
    const r = await repoOf(c).list('notes', {
      ...q,
      count: false,
      peek: true,
      ...(after === undefined ? {} : { after }),
    })
    ids.push(...r.items.map((e) => e.id))
    if (r.hasNext !== true || r.next === null) return ids
    after = r.next
  }
  throw new Error('the pages do not end')
}

/** Every search shape against `expected`. */
async function check(entries: Note[], words: string[]): Promise<void> {
  for (const [c, falls] of [
    [config, false],
    [fallbackConfig, true],
  ] as const) {
    for (const locale of ['en', 'vi']) {
      for (const word of words) {
        for (const asc of [false, true]) {
          const all = expected(entries, word, locale, falls, asc)
          const name = `${word} ${locale} ${falls} ${asc}`
          const q: ListQuery = {
            locale,
            version: 'live',
            q: word,
            limit: 20,
            sort: asc ? 'created_at' : '-created_at',
          }
          for (const offset of [0, 15, 60]) {
            const r = await repoOf(c).list('notes', { ...q, offset })
            expect(
              r.items.map((e) => e.id),
              `${name} ${offset}`,
            ).toEqual(all.slice(offset, offset + 20))
            expect(r.total, name).toBe(all.length)
            expect(r.hasNext, name).toBe(offset + 20 < all.length)
          }
          expect(await follow(c, { ...q, limit: 70 }), `${name} followed`).toEqual(all)
          expect(await follow(c, { ...q, limit: 70, search: 'cursor' }), `${name} cut`).toEqual(all)
        }
      }
    }
  }
}

/** Entries of which some share an instant, some have no `vi` row, some dates in another form. */
function mixed(n: number): Note[] {
  return Array.from({ length: n }, (_, i) => ({
    id: newId(),
    at:
      i % 40 === 0
        ? '2026-01-02'
        : i % 40 === 1
          ? '2026-01-02 08:00:00'
          : new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 7) * 3_600_000).toISOString(),
    titles: {
      en: `Note ${i}${i % 9 === 0 ? ' rare' : ''}`,
      ...(i % 3 === 0 ? {} : { vi: `Note ban ${i}${i % 9 === 1 ? ' rare' : ''}` }),
    },
  }))
}

beforeEach(async () => {
  await resetContent(db, config)
})

describe('the rowids of search rows', () => {
  it('give every language code a range of its own, whatever the config lists', () => {
    const letters = 'abcdefghijklmnopqrstuvwxyz'
    const starts = new Set<string>()
    let codes = 0
    for (const a of letters) {
      for (const b of letters) {
        for (const region of [
          '',
          ...[...letters].flatMap((c) => [...letters].map((d) => `-${c}${d}`)),
        ]) {
          const range = ftsRanges(a + b + region.toUpperCase())?.[0]
          starts.add(range?.lo ?? '')
          codes += 1
          if (BigInt(range?.hi ?? 0) >= 0n) throw new Error('out of the layer')
        }
      }
    }
    expect(starts.size).toBe(codes)
  })

  it('stay inside the range of their language and follow created_at, then the id', () => {
    for (const locale of ['aa', 'en', 'vi', 'zz-ZZ']) {
      const ranges = ftsRanges(locale) ?? []
      let last: bigint[] = []
      for (const [at, id] of [
        ['1990-01-01T00:00:00.000Z', '000000000000'],
        ['2026-01-01T00:00:00.000Z', '100000000000'],
        ['2026-01-01T00:00:00.000Z', 'zzzzzzzzzzzz'],
        ['2026-01-01T00:00:00.001Z', '000000000000'],
        ['2059-01-01T00:00:00.000Z', 'zzzzzzzzzzzz'],
      ] as const) {
        const places = ftsPlaces(id, locale, 'live', at).slice(0, 3).map(BigInt)
        places.forEach((p, i) => {
          const range = ranges[i] as { lo: string; hi: string }
          expect(p >= BigInt(range.lo) && p <= BigInt(range.hi)).toBe(true)
          if (last.length > 0) expect(p > (last[i] as bigint)).toBe(true)
        })
        last = places
      }
    }
  })

  it('leave gaps that cover every other language', () => {
    const gaps = ftsGaps(['vi', 'en'])
    const inGap = (l: string) => {
      const lo = BigInt(ftsRanges(l)?.[0]?.lo ?? 0)
      return gaps.some((g) => lo >= BigInt(g.lo) && lo <= BigInt(g.hi))
    }
    expect(['aa', 'en', 'en-US', 'fr', 'vi', 'zz-ZZ'].map(inGap)).toEqual([
      true,
      false,
      true,
      true,
      false,
      true,
    ])
  })

  it('leave gaps for the other languages in the overflow layers too', () => {
    const gaps = ftsGaps(['vi', 'en'])
    const covered = (l: string, layer: number) => {
      const lo = BigInt(ftsRanges(l)?.[layer]?.lo ?? 0)
      return gaps.some((g) => lo >= BigInt(g.lo) && lo <= BigInt(g.hi))
    }
    for (const layer of [1, 2]) {
      expect(['en', 'vi', 'fr', 'de', 'ja'].map((l) => covered(l, layer))).toEqual([
        false,
        false,
        true,
        true,
        true,
      ])
    }
    const inside = (rowid: bigint) =>
      gaps.some((g) => rowid >= BigInt(g.lo) && rowid <= BigInt(g.hi))
    // Neither the leftovers nor the drafts count as a gap.
    expect([1n << 59n, 1n << 60n, (1n << 61n) - 1n].map(inside)).toEqual([false, false, false])
  })

  it('come back from D1 whole when they are read as text', async () => {
    const place = ftsPlaces('abc123abc123', 'vi', 'live', '2026-01-01T00:00:00.123Z')[1] as string
    await db
      .prepare(
        "INSERT INTO c_notes_fts (rowid, entry_id, locale, v, title) VALUES (CAST(? AS INTEGER), 'a', 'vi', 'live', 'x')",
      )
      .bind(place)
      .run()
    const row = await db
      .prepare('SELECT CAST(rowid AS TEXT) AS r FROM c_notes_fts')
      .first<{ r: string }>()
    expect(row?.r).toBe(place)
  })
})

describe('a search is the same on every state of the index', () => {
  it('an old index, one half way through a reindex, and a finished one', async () => {
    const entries = mixed(300)
    await insert(entries)
    await indexOld(entries)
    await check(entries, ['note', 'rare', 'ban', 'absent'])
    expect(await reindex(config, undefined, 3)).not.toBeNull()
    expect(await count(OLD)).toBeGreaterThan(0)
    expect(await count(`NOT (${OLD})`)).toBeGreaterThan(0)
    await check(entries, ['note', 'rare'])
    expect(await reindex()).toBeNull()
    expect(await count(OLD)).toBe(0)
    expect(await count('1')).toBe(entries.reduce((n, e) => n + Object.keys(e.titles).length, 0))
    await check(entries, ['note', 'rare', 'ban', 'absent'])
  }, 300_000)

  for (const [name, idOf, leftovers] of [
    ['ids as the CMS makes them', () => newId(), 40],
    ['ids that start alike', (i: number) => `import-${String(i).padStart(5, '0')}`, 4000],
  ] as const) {
    it(`2,000 entries of one instant in two languages keep every row: ${name}`, async () => {
      const entries = Array.from({ length: 2000 }, (_, i) => ({
        id: idOf(i),
        at: '2026-01-01T00:00:00.000Z',
        titles: { en: `Note ${i}`, vi: `Note ban ${i}` },
      }))
      await insert(entries)
      expect(await reindex()).toBeNull()
      expect(await count('1')).toBe(4000)
      expect(await count(LEFTOVER)).toBeLessThanOrEqual(leftovers)
      for (const locale of ['en', 'vi']) {
        for (const sort of ['-created_at', 'created_at'] as const) {
          const q: ListQuery = { locale, version: 'live', q: 'note', limit: 100, sort }
          expect(await follow(config, q)).toEqual(
            expected(entries, 'note', locale, false, sort === 'created_at'),
          )
        }
      }
      // A second run replaces the same rows.
      expect(await reindex()).toBeNull()
      expect(await count('1')).toBe(4000)
    }, 300_000)
  }
})

describe('writes', () => {
  /** A row of each entry in each language and version it has, and no other. */
  async function expectRows(rows: string[]): Promise<void> {
    const { results } = await db
      .prepare("SELECT entry_id || ' ' || locale || ' ' || v || ' ' || title AS r FROM c_notes_fts")
      .all<{ r: string }>()
    expect(results.map((r) => r.r).sort()).toEqual([...rows].sort())
  }

  it('leave no row behind, also for an entry with rows of an older version', async () => {
    const repo = repoOf(config)
    const at = '2026-01-01T00:00:00.000Z'
    const seed = { id: newId(), at, titles: { en: 'One', vi: 'Mot' } }
    for (const old of [true, false]) {
      await resetContent(db, config)
      await insert([seed])
      if (old) await indexOld([seed])
      else await reindex()
      const { id } = seed
      await repo.update('notes', id, { locales: { en: { title: 'Two' } } }, null)
      await expectRows([
        `${id} en live one`,
        `${id} vi live mot`,
        `${id} en draft two`,
        `${id} vi draft mot`,
      ])
      await repo.discardDraft('notes', id, null)
      await expectRows([`${id} en live one`, `${id} vi live mot`])
      await repo.update('notes', id, { locales: { en: { title: 'Three' } } }, null)
      await repo.publish('notes', id, 'all', null)
      await expectRows([`${id} en live three`, `${id} vi live mot`])
      expect(await count(OLD)).toBe(0)
      await repo.unpublish('notes', id, ['vi'], null)
      await expectRows([`${id} en live three`, `${id} en draft three`, `${id} vi draft mot`])
      await repo.unpublish('notes', id, 'all', null)
      await expectRows([`${id} en draft three`, `${id} vi draft mot`])
      await repo.delete('notes', id, null)
      await expectRows([])
    }
  })

  it('keep one row in a language the config no longer names', async () => {
    const id = newId()
    await insert([
      { id, at: '2026-01-01T00:00:00.000Z', titles: { en: 'One', de: 'Eins', 'pt-BR': 'Um' } },
    ])
    const rest = [`${id} de live eins`, `${id} pt-BR live um`]
    for (let i = 0; i < 2; i++) {
      await reindex()
      await expectRows([`${id} en live one`, ...rest])
    }
    const repo = repoOf(config)
    for (const title of ['Two', 'Three']) {
      await repo.update('notes', id, { locales: { en: { title } } }, null)
      await repo.publish('notes', id, ['en'], null)
      await expectRows([`${id} en live ${title.toLowerCase()}`, ...rest])
    }
    await repo.delete('notes', id, null)
    await expectRows([])
  })

  it('of one entry keep the rows of another that has its place', async () => {
    const at = '2026-01-01T00:00:00.000Z'
    // Ids with one start: the same three places.
    const entries = ['aaaa1', 'aaaa2', 'aaaa3', 'aaaa4', 'aaaa5'].map((id) => ({
      id,
      at,
      titles: { en: `Note ${id}` },
    }))
    await insert(entries)
    await reindex()
    const repo = repoOf(config)
    await repo.delete('notes', 'aaaa1', null)
    await repo.update('notes', 'aaaa4', { locales: { en: { title: 'Note new' } } }, null)
    await repo.publish('notes', 'aaaa4', 'all', null)
    await expectRows([
      'aaaa2 en live note aaaa2',
      'aaaa3 en live note aaaa3',
      'aaaa4 en live note new',
      'aaaa5 en live note aaaa5',
    ])
    const r = await repo.list('notes', { locale: 'en', version: 'live', q: 'note' })
    expect(r.items.map((e) => e.id)).toEqual(['aaaa5', 'aaaa4', 'aaaa3', 'aaaa2'])
  })
})

describe('search rows of entries deleted with SQL', () => {
  const dated = (n: number): Note[] =>
    Array.from({ length: n }, (_, i) => ({
      id: newId(),
      at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      titles: { en: `Note ${i}`, ...(i % 2 === 0 ? { vi: `Note ban ${i}` } : {}) },
    }))
  const remove = async (entries: Note[]) => {
    const ids = JSON.stringify(entries.map((e) => e.id))
    await db.batch([
      db.prepare('DELETE FROM c_notes WHERE id IN (SELECT value FROM json_each(?))').bind(ids),
      db
        .prepare('DELETE FROM c_notes_locales WHERE entry_id IN (SELECT value FROM json_each(?))')
        .bind(ids),
    ])
  }

  for (const [name, newest] of [
    ['a few', 5],
    ['more than a page', 45],
  ] as const) {
    it(`do not end the list early: ${name} of the newest`, async () => {
      const entries = dated(120)
      await insert(entries)
      await reindex()
      // Two of the oldest too: the last page.
      await remove([...entries.slice(0, 2), ...entries.slice(-newest)])
      const left = entries.slice(2, -newest)
      for (const [c, falls] of [
        [config, false],
        [fallbackConfig, true],
      ] as const) {
        for (const locale of ['en', 'vi']) {
          for (const asc of [false, true]) {
            const all = expected(left, 'note', locale, falls, asc)
            const q: ListQuery = {
              locale,
              version: 'live',
              q: 'note',
              limit: 20,
              sort: asc ? 'created_at' : '-created_at',
            }
            const at = `${locale} ${falls} ${asc}`
            expect(await follow(c, q), at).toEqual(all)
            expect(await follow(c, { ...q, search: 'cursor' }), `${at} cut`).toEqual(all)
            // By offset, with the total: the pages cover every match as well.
            const paged: string[] = []
            for (let offset = 0; ; offset += 20) {
              const r = await repoOf(c).list('notes', { ...q, offset })
              expect(r.total, at).toBe(all.length)
              paged.push(...r.items.map((e) => e.id))
              if (r.hasNext !== true) break
            }
            expect(paged, `${at} by offset`).toEqual(all)
            // Summaries, as a theme's list and search route read them.
            const ids: string[] = []
            let after: string | null = null
            do {
              const r = await repoOf(c).list(
                'notes',
                { ...q, count: false, peek: true, ...(after === null ? {} : { after }) },
                'related',
              )
              ids.push(...r.items.map((e) => e.id))
              after = r.next
            } while (after !== null)
            expect(ids, `${at} summaries`).toEqual(all)
          }
        }
      }
    }, 120_000)
  }

  it('go with a reindex, a bounded number in each call', async () => {
    const entries = dated(700)
    await insert(entries)
    await reindex()
    await remove(entries.slice(50))
    const counted = countDb(db)
    const repo = new ContentRepo(counted.db, config, { now })
    let cursor: string | null = null
    let calls = 0
    do {
      counted.reset()
      const before = await count('1')
      cursor = (await repo.reindexBatch('notes', cursor, { limit: 5 })).cursor
      expect(before - (await count('1'))).toBeLessThanOrEqual(200)
      expect(counted.calls()).toBeLessThanOrEqual(4)
      expect(counted.rowsRead()).toBeLessThanOrEqual(1_000)
      calls += 1
      expect(calls).toBeLessThan(40)
    } while (cursor !== null)
    expect(await count('1')).toBe(75)
    await check(entries.slice(0, 50), ['note'])
  }, 120_000)
})

describe('a write between the read and the write of a reindex call', () => {
  const at = '2026-01-01T00:00:00.000Z'
  /** `db` that runs `act` after the first batch (the read) of each reindex call. */
  function interrupted(act: (call: number) => Promise<unknown>) {
    let batches = 0
    let call = 0
    const wrapped = new Proxy(db, {
      get(target, key) {
        if (key !== 'batch') {
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        }
        return async (stmts: D1PreparedStatement[]) => {
          const results = await target.batch(stmts)
          if (batches++ === 0) await act(call)
          return results
        }
      },
    })
    const repo = new ContentRepo(wrapped, config, { now })
    return async (max: number) => {
      let cursor: string | null = null
      for (; call < max; call++) {
        batches = 0
        cursor = (await repo.reindexBatch('notes', cursor, { limit: 5 })).cursor
        if (cursor === null) return true
      }
      return false
    }
  }
  const dump = async () =>
    (
      await db
        .prepare(
          'SELECT entry_id, locale, v, title FROM c_notes_fts ORDER BY entry_id, locale, v, title',
        )
        .all()
    ).results
  const edit = (id: string, title: string) =>
    repoOf(config).update('notes', id, { locales: { en: { title } } }, null)

  const actions: [string, (id: string, n: number) => Promise<unknown>][] = [
    ['a draft save', (id, n) => edit(id, `Note draft ${n}`)],
    [
      'a publish',
      async (id, n) => {
        await edit(id, `Note new ${n}`)
        await repoOf(config).publish('notes', id, 'all', null)
      },
    ],
    [
      'an unpublish of one language',
      (id) =>
        repoOf(config)
          .unpublish('notes', id, ['vi'], null)
          .catch(() => {}),
    ],
    [
      'an unpublish',
      (id) =>
        repoOf(config)
          .unpublish('notes', id, 'all', null)
          .catch(() => {}),
    ],
    ['a discard', (id) => repoOf(config).discardDraft('notes', id, null)],
    [
      'a delete',
      (id) =>
        repoOf(config)
          .delete('notes', id, null)
          .catch(() => {}),
    ],
  ]
  for (const [name, act] of actions) {
    for (const index of ['old', 'empty'] as const) {
      for (const drafted of [false, true]) {
        for (const every of [false, true]) {
          it(`${name} loses no row: ${index} index, ${drafted ? 'a' : 'no'} draft, ${every ? 'every call' : 'the first call'}`, async () => {
            const note = { id: newId(), at, titles: { en: 'Note one', vi: 'Note mot' } }
            await insert([note])
            if (drafted) await edit(note.id, 'Note draft')
            await db.prepare('DELETE FROM c_notes_fts').run()
            if (index === 'old') {
              await indexOld([note])
              if (drafted) {
                await db
                  .prepare(
                    "INSERT INTO c_notes_fts (rowid, entry_id, locale, v, title) VALUES (?, ?, 'en', 'draft', 'note draft')",
                  )
                  .bind(oldRowId(note.id, 'en', 'draft'), note.id)
                  .run()
              }
            }
            const run = interrupted(async (call) => {
              if (every || call === 0) await act(note.id, call)
            })
            expect(await run(30)).toBe(true)
            expect(await count(OLD)).toBe(0)
            const after = await dump()
            // What a reindex with nobody editing writes.
            await db.prepare('DELETE FROM c_notes_fts').run()
            await reindex()
            expect(after).toEqual(await dump())
          })
        }
      }
    }
  }

  it('is no end of the run: it says so when old rows keep coming back', async () => {
    const note = { id: newId(), at, titles: { en: 'Note one' } }
    await insert([note])
    await indexOld([note])
    // A Worker of an older version that saves the entry all the time.
    const run = interrupted(async (call) => {
      await db.prepare('DELETE FROM c_notes_fts').run()
      await indexOld([note])
      await db
        .prepare('UPDATE c_notes SET updated_at = ?')
        .bind(new Date(Date.UTC(2026, 1, 1) + call).toISOString())
        .run()
    })
    await expect(run(200)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringMatching(/Stop it, then reindex again from the beginning/),
    })
    expect(await count(OLD)).toBe(1)
    expect(await count('1')).toBe(1)
    // Once the writer has stopped, a run from the beginning ends.
    const repo = repoOf(config)
    let cursor: string | null = null
    let calls = 0
    do cursor = (await repo.reindexBatch('notes', cursor)).cursor
    while (cursor !== null && ++calls < 10)
    expect(cursor).toBeNull()
    expect(await count(OLD)).toBe(0)
    expect(await count('1')).toBe(1)
  })
})

describe('reindex', () => {
  it('takes no id of an entry for the cursor of a later phase', async () => {
    const ids = ['!a', '~', '~1', '~old:1:1', '~rows:0', '~x', '~~', '~~old:1:1', '~~~z']
    const entries = ids.map((id) => ({
      id,
      at: '2026-01-01T00:00:00.000Z',
      titles: { en: `Note ${id}` },
    }))
    await insert(entries)
    const repo = repoOf(config)
    let cursor: string | null = null
    let processed = 0
    for (let call = 0; call < 30; call++) {
      const r = await repo.reindexBatch('notes', cursor, { limit: 1 })
      processed += r.processed
      cursor = r.cursor
      if (cursor === null) break
    }
    expect(cursor).toBeNull()
    expect(processed).toBe(ids.length)
    expect(await count('1')).toBe(ids.length)
  })

  it('ends only when no row of an older version is left', async () => {
    const entries = mixed(120)
    const gone = { id: newId(), at: '2026-01-01T00:00:00.000Z', titles: { en: 'Note gone' } }
    await insert(entries)
    await indexOld([...entries, gone])
    // Started past most entries: it still comes back to those with an old row.
    const late = entries.map((e) => e.id).sort()[100] as string
    expect(await reindex(config, late)).toBeNull()
    expect(await count(OLD)).toBe(0)
    expect(await count('entry_id = ?', gone.id)).toBe(0)
    await check(entries, ['note'])
  }, 120_000)

  it('refuses a malformed cursor', async () => {
    for (const cursor of ['~x', '~1', '~old:1', '~old:x:1', '~old:1:', '~rows:', '~rows:1.5']) {
      await expect(
        repoOf(config).reindexBatch('notes', cursor, { limit: 5, maxBytes: 1e6 }),
        cursor,
      ).rejects.toMatchObject({ code: 'bad_request' })
    }
  })
})

describe('a collection without localized fields', () => {
  const many = ['en', 'vi', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'pl', 'cs', 'sv', 'da']
  const plain = (available: string[]) =>
    resolveConfig(
      defineConfig({
        site: base.site,
        locales: { default: available[0] as string, available },
        collections: [
          defineCollection('labels', {
            fields: { name: text({ required: true, searchable: true }) },
          }),
        ],
      }),
    )

  it('finds an entry by its row in any language, also one no longer configured', async () => {
    const wide = plain(many)
    await resetContent(db, wide)
    const repo = repoOf(wide)
    const ids: string[] = []
    for (let i = 0; i < 12; i++) {
      const locales =
        i % 2 === 0 ? { [many[i] as string]: {} } : { en: {}, vi: {}, [many[i] as string]: {} }
      ids.unshift((await repo.create('labels', { data: { name: `Label ${i}` }, locales }, null)).id)
    }
    const q: ListQuery = { locale: 'en', version: 'live', q: 'label', limit: 5 }
    const page = async (c: ResolvedConfig, offset: number) =>
      (await repoOf(c).list('labels', { ...q, offset })).items.map((e) => e.id)
    for (const c of [wide, plain(['en', 'vi']), plain(['ja', 'en'])]) {
      expect(await page(c, 0)).toEqual(ids.slice(0, 5))
      expect(await page(c, 5)).toEqual(ids.slice(5, 10))
    }
    const first = await repo.list('labels', { ...q, count: false, peek: true })
    const second = await repo.list('labels', {
      ...q,
      count: false,
      peek: true,
      after: first.next as string,
    })
    expect(second.items.map((e) => e.id)).toEqual(ids.slice(5, 10))
  })

  it('goes on past the rows of entries deleted with SQL', async () => {
    const wide = plain(['en', 'vi'])
    await resetContent(db, wide)
    const repo = repoOf(wide)
    const ids: string[] = []
    for (let i = 0; i < 14; i++) {
      const input = { data: { name: `Label ${i}` }, locales: { en: {}, vi: {} } }
      ids.unshift((await repo.create('labels', input, null)).id)
    }
    await db
      .prepare('DELETE FROM c_labels WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(ids.slice(0, 6)))
      .run()
    for (const summary of [undefined, 'related', 'described'] as const) {
      const found: string[] = []
      let after: string | null = null
      do {
        const page: Awaited<ReturnType<typeof repo.list>> = await repo.list(
          'labels',
          {
            locale: 'en',
            version: 'live',
            q: 'label',
            limit: 5,
            count: false,
            peek: true,
            ...(after === null ? {} : { after }),
          },
          summary,
        )
        found.push(...page.items.map((e) => e.id))
        after = page.next
      } while (after !== null)
      expect(found).toEqual(ids.slice(6))
    }
  })
})

describe('anonymous searches', () => {
  const get = async (query: string) => {
    const app = createApp(fallbackInput, {
      resolvePrincipal: async () => ANONYMOUS,
      now,
      cache: await caches.open(`search-order-${newId()}`),
    })
    const res = await app.request(`${SITE}/api/v1/collections/notes?${query}`, {}, env)
    // biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely
    return { status: res.status, body: (await res.json()) as any }
  }

  it('are refused with what keeps them from reading in date order', async () => {
    for (const [query, why] of [
      ['q=note&sort=-published_at', 'a sort other than created_at (prefix - for newest first)'],
      ['q=note&ids=a,b', 'ids'],
    ]) {
      const r = await get(query as string)
      expect(r.status, query).toBe(400)
      expect(r.body.error.message).toBe(
        `Anonymous requests cannot combine q with ${why}: use an API token.`,
      )
    }
    for (const query of ['q=note', 'q=note&sort=created_at', 'q=two words', 'q=note&offset=500']) {
      expect((await get(query)).status, query).toBe(200)
    }
    // Its pages may end early there, so an offset would skip matches that no page has shown.
    const r = await get('q=note&locale=vi&offset=20')
    expect(r.status).toBe(400)
    expect(r.body.error.message).toBe(
      'A search in a language that falls back to the default one has no offset for anonymous ' +
        'requests: page further with after=<next>.',
    )
  })

  it('go on past the rows of entries deleted with SQL', async () => {
    const entries = Array.from({ length: 60 }, (_, i) => ({
      id: newId(),
      at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      titles: { en: `Note ${i}` },
    }))
    await insert(entries)
    await reindex()
    await db.prepare('DELETE FROM c_notes WHERE created_at >= ?').bind(entries[55]?.at).run()
    const first = await get('q=note&limit=20')
    expect(first.body.items).toHaveLength(15)
    expect(first.body.hasNext).toBe(true)
    const ids = first.body.items.map((e: { id: string }) => e.id)
    let next: string | null = first.body.next
    while (next !== null) {
      const page = await get(`q=note&limit=20&after=${encodeURIComponent(next)}`)
      ids.push(...page.body.items.map((e: { id: string }) => e.id))
      next = page.body.next
    }
    expect(ids).toEqual(expected(entries.slice(0, 55), 'note', 'en', false))
  })

  it('in a language that falls back may end early, and next goes on to every match', async () => {
    // The 300 newest have a vi row without the word; only the oldest show in vi through en.
    const entries = Array.from({ length: 330 }, (_, i) => ({
      id: newId(),
      at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      titles: { en: `Note ${i}`, ...(i < 30 ? {} : { vi: `Khac ${i}` }) },
    }))
    await insert(entries)
    await reindex(fallbackConfig)
    const first = await get('q=note&locale=vi&limit=20')
    expect(first.body.items).toEqual([])
    expect(first.body.hasNext).toBe(true)
    const ids: string[] = []
    let next: string | null = first.body.next
    while (next !== null) {
      const page = await get(`q=note&locale=vi&limit=20&after=${encodeURIComponent(next)}`)
      ids.push(...page.body.items.map((e: { id: string }) => e.id))
      next = page.body.hasNext ? page.body.next : null
    }
    expect(ids).toEqual(expected(entries, 'note', 'vi', true))
    // A page of the site keeps what it finds and says there may be more.
    const page = await repoOf(fallbackConfig).list('notes', {
      locale: 'vi',
      version: 'live',
      q: 'note',
      limit: 20,
      count: false,
      peek: true,
      search: 'page',
    })
    expect(page).toMatchObject({ items: [], hasNext: true })
  })
})
