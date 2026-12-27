import { env } from 'cloudflare:test'
import { beforeAll, describe, expect, it } from 'vitest'
import type { NilpressConfigInput } from '../src/content/define'
import { ftsPlaces } from '../src/content/fts'
import { ContentRepo } from '../src/content/repo'
import { extendTheme } from '../src/site/extend-theme'
import { ENDPOINT_CLASSES } from '../src/system/contract'
import { countDb } from './helpers/count-db'
import {
  createdAtOf,
  SCALE_STEPS,
  scaleConfig,
  scaleFallbackInput,
  scaleInput,
  scaleTheme,
  seedScale,
  seedSearch,
  sendCounted,
} from './helpers/scale'

/**
 * The D1 rows a public search reads at 1,000 and at 10,000 entries: its page, however many
 * entries match, once the search index is in date order; every match while it holds a row of an
 * older version.
 */
const db = env.DB
const theme = extendTheme(scaleTheme, {
  routes: { search: { path: '/search', view: ({ data }) => `more:${data.more}` } },
})
const input: NilpressConfigInput = { ...scaleInput, theme }
const fallback: NilpressConfigInput = { ...scaleFallbackInput('free'), theme }
const cap = (id: string) => ENDPOINT_CLASSES.find((c) => c.id === id)?.rowsReadMax ?? 0
const LIST = '/api/v1/collections/projects'

const WORDS = ['project', 'oak', 'rare', 'old', 'absent', 'project+oak']
const PATHS: [path: string, input: NilpressConfigInput][] = [
  ...WORDS.flatMap((q): [string, NilpressConfigInput][] => [
    [`/search?q=${q}`, input],
    [`${LIST}?q=${q}`, input],
    [`${LIST}?q=${q}&limit=100&offset=500`, input],
  ]),
  [`${LIST}?q=project&limit=100&offset=500&sort=created_at`, input],
  ['/vi/search?q=project', fallback],
  [`${LIST}?q=project&locale=vi&limit=100`, fallback],
  // Every entry but the 20 oldest has an fr row, without the word: the search is cut.
  ['/fr/search?q=project', fallback],
  [`${LIST}?q=project&locale=fr&limit=100`, fallback],
]
const rows = new Map<string, { rows: number; calls: number }[]>()

async function measure(path: string, config: NilpressConfigInput) {
  const counted = countDb(db)
  const { res, rowsRead } = await sendCounted(path, { input: config, db: counted.db })
  expect(res.status, path).toBe(200)
  return { rows: rowsRead, calls: counted.calls() }
}

beforeAll(async () => {
  let from = 0
  for (const step of SCALE_STEPS) {
    await seedScale(db, step)
    await seedSearch(db, from, step)
    await db
      .prepare(
        'INSERT OR IGNORE INTO c_projects_locales (entry_id, locale, updated_at, published_at, ' +
          "title, slug) SELECT entry_id, 'fr', updated_at, published_at, 'Projet', slug FROM " +
          "c_projects_locales WHERE locale = 'en' AND entry_id >= 'p00000000020'",
      )
      .run()
    from = step
    for (const [path, config] of PATHS) {
      const of = path + (config === fallback ? ' (falls back)' : '')
      rows.set(of, [...(rows.get(of) ?? []), await measure(path, config)])
    }
  }
}, 600_000)

describe('public searches in date order', () => {
  it('read the same at 1,000 and 10,000 entries, within the caps of their classes', () => {
    console.log(
      [...rows]
        .map(([path, m]) => `${m.map((x) => `${x.rows} (${x.calls})`).join('\t')}\t${path}`)
        .join('\n'),
    )
    for (const [path, [small, large]] of rows) {
      const cls = path.startsWith(LIST) ? 'api.read' : 'page.search'
      expect(large?.rows, path).toBeLessThanOrEqual(cap(cls))
      expect(large?.calls, path).toBe(small?.calls)
      // A word of few entries has fewer to show at 1,000 than its page holds.
      if (/q=(project|old|absent)(&|$| )/.test(path)) {
        expect(large?.rows, path).toBeLessThanOrEqual((small?.rows ?? 0) * 1.1 + 20)
      }
    }
  })

  it('stay within the caps where both the language and the default one have the word', async () => {
    // Every second entry has an fr row with the word, the others none.
    await db.batch([
      db.prepare("DELETE FROM c_projects_locales WHERE locale = 'fr' AND entry_id GLOB '*[13579]'"),
      db.prepare("DELETE FROM c_projects_fts WHERE locale = 'fr'"),
    ])
    const ids = Array.from({ length: 5_000 }, (_, i) => i * 2)
    await db
      .prepare(
        'INSERT INTO c_projects_fts (rowid, entry_id, locale, v, title, body) SELECT ' +
          "CAST(value ->> 0 AS INTEGER), value ->> 1, 'fr', 'live', 'project', '' FROM json_each(?)",
      )
      .bind(
        JSON.stringify(
          ids.map((i) => {
            const id = `p${String(i).padStart(11, '0')}`
            return [ftsPlaces(id, 'fr', 'live', createdAtOf(i))[0], id]
          }),
        ),
      )
      .run()
    for (const [path, cls] of [
      ['/fr/search?q=project', 'page.search'],
      [`${LIST}?q=project&locale=fr&limit=100`, 'api.read'],
    ] as const) {
      const { rows: read } = await measure(path, fallback)
      console.log(`${read}\t${path} (both languages)`)
      expect(read, path).toBeLessThanOrEqual(cap(cls))
    }
  })

  it('tell the search page whether there may be more matches than it shows', async () => {
    for (const [path, config, more] of [
      ['/search?q=project', input, 'true'],
      ['/search?q=absent', input, 'false'],
      ['/search?q=p', input, 'false'],
      // The search is cut before the only entries that show.
      ['/fr/search?q=old', fallback, 'true'],
    ] as const) {
      const { res } = await sendCounted(path, { input: config })
      expect(await res.text(), path).toContain(`more:${more}`)
    }
  })

  it('a reindex of old rows stays within the caps of its class to its last call', async () => {
    // The newest 1,000 entries have old rows, as when a reindex is nearly done.
    const last = SCALE_STEPS[1]
    await db.prepare("DELETE FROM c_projects_fts WHERE entry_id >= 'p00000009000'").run()
    await seedSearch(db, last - 1_000, last, { old: true })
    const counted = countDb(db)
    const repo = new ContentRepo(counted.db, scaleConfig)
    const { maintenanceBatch: limit, maintenanceBytes: maxBytes } = scaleConfig.limits
    const old =
      'SELECT COUNT(*) AS n FROM c_projects_fts WHERE rowid BETWEEN 1 AND 9007199254740992'
    const oldRows = async () => (await db.prepare(old).first<{ n: number }>())?.n
    expect(await oldRows()).toBe(1_000)
    let cursor: string | null = 'p00000008999'
    let [read, written, calls, most] = [0, 0, 0, 0]
    do {
      counted.reset()
      cursor = (await repo.reindexBatch('projects', cursor, { limit, maxBytes })).cursor
      expect(counted.calls()).toBeLessThanOrEqual(4)
      read += counted.rowsRead()
      written += counted.rowsWritten()
      most = Math.max(most, counted.rowsRead())
      calls += 1
    } while (cursor !== null)
    console.log(
      `reindex of 1,000 entries: ${calls} calls, ${read} rows read (${most} at most in one), ` +
        `${written} written`,
    )
    expect(await oldRows()).toBe(0)
    expect(most).toBeLessThanOrEqual(cap('system.batch'))
  })

  it('read every match while the index holds one row of an older version', async () => {
    await db
      .prepare(
        "INSERT INTO c_projects_fts (rowid, entry_id, locale, v) VALUES (7, 'x', 'en', 'live')",
      )
      .run()
    const path = '/search?q=project'
    expect((await measure(path, input)).rows).toBeGreaterThan(10_000)
    await db.prepare('DELETE FROM c_projects_fts WHERE rowid = 7').run()
    expect((await measure(path, input)).rows).toBeLessThanOrEqual(cap('page.search'))
  })
})
