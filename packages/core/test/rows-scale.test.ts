import { env } from 'cloudflare:test'
import { beforeAll, describe, expect, it } from 'vitest'
import { counterTablesOf, rebuildCountersSql } from '../src/content/counters'
import { encodeCursor } from '../src/content/cursor'
import { ANONYMOUS_MAX_OFFSET } from '../src/content/indexed'
import { ContentRepo } from '../src/content/repo'
import { listRead, orderBy } from '../src/content/repo-read'
import type { ResolvedCollection } from '../src/content/resolve'
import type { Row } from '../src/content/rows'
import { FREE_FALLBACK_LIST_MAX_PAGE, FREE_LIST_MAX_PAGE } from '../src/site/theme'
import { ENDPOINT_CLASSES } from '../src/system/contract'
import { boundedRequests, openRequests, type RowsRequest, rowsReport } from './helpers/bounded'
import { countedEnv } from './helpers/count-env'
import {
  type CapturedStatement,
  capturing,
  createdAtOf,
  expectIndexed,
  explain,
  measureAll,
  measureWrites,
  PREVIOUS_ROWS_WRITTEN,
  rows,
  rowsWrittenBudget,
  SCALE_REQUESTS,
  SCALE_STEPS,
  SIZE_SLACK,
  scaleConfig,
  scaleFallbackInput,
  seedDrafts,
  seedScale,
  sendCounted,
} from './helpers/scale'

/**
 * The D1 rows a site's reads cost at 1,000 and at 10,000 entries (real D1 `meta.rows_read` on
 * local D1, summed over every call of a request), the query plans of the sort indexes and the
 * caps set from them: the deepest offset an anonymous API list may ask for, and the highest
 * numbered page a theme list shows on Free.
 */
const db = env.DB
const projects = scaleConfig.collections.get('projects')
if (projects === undefined) throw new Error('The scale fixture has no projects collection')
const PAGE_LIMIT = 100
const SKIP = 5_000
const LIST_PAGE = scaleConfig.limits.listPageSize
const PAGE_LIST_ROWS_MAX = ENDPOINT_CLASSES.find((c) => c.id === 'page.list')?.rowsReadMax ?? 0
const FEED_ROWS_MAX = ENDPOINT_CLASSES.find((c) => c.id === 'crawl.feed')?.rowsReadMax ?? 0

let measured: Awaited<ReturnType<typeof measureAll>>
let schemaWrites: Awaited<ReturnType<typeof measureWrites>>

beforeAll(async () => {
  measured = await measureAll(SCALE_STEPS, SCALE_REQUESTS)
  // The writes of one entry with the indexes of the schema, up to an unpublish.
  schemaWrites = await measureWrites()
}, 600_000)

/**
 * Prints `table` (row name → column → value) as aligned text: `console.table` prints nothing
 * in the Workers runtime the tests run in.
 */
function printTable(title: string, table: Record<string, Record<string, unknown>>): void {
  const columns = [...new Set(Object.values(table).flatMap((row) => Object.keys(row)))]
  const lines = [
    ['', ...columns],
    ...Object.entries(table).map(([name, row]) => [name, ...columns.map((c) => String(row[c]))]),
  ]
  const widths = columns.map((_, i) => Math.max(...lines.map((l) => (l[i + 1] ?? '').length)))
  const first = Math.max(...lines.map((l) => (l[0] ?? '').length))
  const text = lines.map((l) =>
    [(l[0] ?? '').padEnd(first), ...widths.map((w, i) => (l[i + 1] ?? '').padStart(w))].join('  '),
  )
  console.log(`${title}\n${text.join('\n')}`)
}

const statement = (sql: string, ...params: unknown[]): CapturedStatement => ({ sql, params })

/** The page ids of the live list, newest first, read from the main table alone. */
const mainPage = (offset: number) =>
  statement(
    `SELECT id FROM c_projects ORDER BY ${orderBy(projects, '-created_at', 'c_projects')} ` +
      'LIMIT ? OFFSET ?',
    PAGE_LIMIT,
    offset,
  )

/** The page ids of the live list in `locale`, newest first, read from the locale table alone. */
const localePage = (locale: string, offset: number) =>
  statement(
    'SELECT entry_id FROM c_projects_locales WHERE locale = ? ' +
      'ORDER BY main__created_at DESC NULLS LAST, entry_id DESC LIMIT ? OFFSET ?',
    locale,
    PAGE_LIMIT,
    offset,
  )

/** The rows `s` reads, run on its own. */
async function rowsOf(s: CapturedStatement): Promise<number> {
  const result = await db
    .prepare(s.sql)
    .bind(...s.params)
    .all()
  return result.meta.rows_read ?? 0
}

/** The rows a skipped entry costs: from the first page of `at(offset)` to one `SKIP` deep. */
async function skipCost(at: (offset: number) => CapturedStatement): Promise<number> {
  return ((await rowsOf(at(SKIP))) - (await rowsOf(at(0)))) / SKIP
}

/**
 * The statements of a request to `path` (anonymous, or signed in with `auth`) that select its
 * page, with its answer.
 */
async function pageStatements(
  path: string,
  opts: { auth?: boolean } = {},
): Promise<{ statements: CapturedStatement[]; body: unknown }> {
  const captured = capturing(db)
  const { res } = await sendCounted(path, { db: captured.db, auth: opts.auth === true })
  expect(res.status, path).toBe(200)
  const statements = captured.statements().filter((st) => /LIMIT \? OFFSET \?/.test(st.sql))
  expect(statements.length, path).toBeGreaterThan(0)
  const type = res.headers.get('content-type') ?? ''
  return { statements, body: type.includes('json') ? await res.json() : null }
}

/** The statement that selects the page of an admin list (`locale=*`) request to `path`. */
async function adminPage(path: string): Promise<CapturedStatement> {
  const captured = capturing(db)
  const { res } = await sendCounted(path, { auth: true, db: captured.db })
  expect(res.status, path).toBe(200)
  const page = captured.statements().find((st) => /LIMIT \? OFFSET \?/.test(st.sql))
  if (page === undefined) throw new Error(`No page statement in ${path}`)
  return page
}

/**
 * The inputs of the caps, at 10,000 entries with the indexes of the schema:
 * - `s`, the rows a skipped entry costs in a covering page-id read (the larger of the main and
 *   the locale read);
 * - `k`, the statements of an anonymous API list read that select its page;
 * - `F`, the rows of the anonymous API's first page of 100 entries (`api.first`);
 * - `P2`, the rows of the second page of a theme list at `listPageSize` (`list.2`), the first
 *   that skips entries.
 */
async function capInputs(): Promise<{ s: number; k: number; F: number; P2: number }> {
  const s = Math.max(await skipCost(mainPage), await skipCost((o) => localePage('en', o)))
  const captured = capturing(db)
  const first = await sendCounted(SCALE_REQUESTS['api.first']?.path ?? '', { db: captured.db })
  expect(first.res.status).toBe(200)
  const k = captured.statements().filter((st) => /LIMIT \? OFFSET \?/.test(st.sql)).length
  const F = first.rowsRead
  const list = await sendCounted(SCALE_REQUESTS['list.2']?.path ?? '')
  expect(list.res.status).toBe(200)
  return { s, k, F, P2: list.rowsRead }
}

/** The deepest offset at which skipping costs no more rows than the first page. */
const offsetCapFrom = (m: { s: number; k: number; F: number }) =>
  Math.floor(m.F / (m.k * m.s) / 100) * 100

/**
 * The deepest numbered page whose rows stay within page.list's `rowsReadMax` (at least 1): from
 * page 2, the first page that skips entries, each page further reads `s` rows for each of the
 * `LIST_PAGE` entries it skips more. Page 2 rather than page 1: a page that skips entries
 * selects its ids first and reads its rows by id after, which may cost a fixed amount more.
 */
const pageCapFrom = (m: { s: number; P2: number }) =>
  Math.max(1, 2 + Math.floor((PAGE_LIST_ROWS_MAX - m.P2) / (LIST_PAGE * m.s)))

describe(`rows read at ${SCALE_STEPS.join(' and ')} entries`, () => {
  it('EXPLAIN QUERY PLAN runs on the test D1', async () => {
    const plan = await explain(db, statement('SELECT id FROM c_projects ORDER BY created_at'))
    expect(plan.length).toBeGreaterThan(0)
  })

  it('the seed is in place at each step', async () => {
    // A database of its own, so the measured one is left as `measureAll` grew it.
    const aux = env.DB_AUX as D1Database
    const count = async (sql: string) =>
      (await aux.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).first<{ n: number }>())?.n
    for (const step of SCALE_STEPS) {
      const seed = await seedScale(aux, step)
      expect(seed.entries).toBe(step)
      expect(seed.ids).toHaveLength(step)
      expect(await count('c_projects')).toBe(step)
      expect(await count("c_projects_locales WHERE locale = 'en'")).toBe(step)
      expect(await count("c_projects_locales WHERE locale = 'vi'")).toBe(50)
      expect(await count("c_projects_locales WHERE locale = 'fr'")).toBe(0)
      expect(await count('c_projects WHERE featured = 1')).toBe(step / 50)
      expect(seed.featuredIds).toHaveLength(step / 50)
      expect(await count('c_projects__draft')).toBe(40)
      expect(await count('c_projects__draft WHERE review_requested_at IS NOT NULL')).toBe(5)
      expect(seed.draftedIds).toHaveLength(30)
      expect(seed.inReviewIds).toHaveLength(5)
      expect(seed.viIds).toEqual(seed.ids.slice(0, 50))
    }
  })

  // The reads of the build before the sort indexes are in the commit that introduced this harness;
  // its writes are the fixed PREVIOUS_ROWS_WRITTEN.
  it(`reads and writes with the sort indexes in the schema, at ${SCALE_STEPS.join(' and ')} entries`, () => {
    const table: Record<string, Record<string, number>> = {}
    for (const name of Object.keys(SCALE_REQUESTS)) {
      table[name] = Object.fromEntries(SCALE_STEPS.map((step) => [step, rows(step, name)]))
    }
    printTable('rows read, sort indexes in the schema', table)
    printTable('rows written, sort indexes in the schema', { schema: schemaWrites })
    for (const step of SCALE_STEPS) {
      for (const name of Object.keys(SCALE_REQUESTS)) {
        expect(measured.get(step)?.get(name)?.status, `${name} at ${step}`).toBe(200)
      }
    }
  })

  it('the sort, filter and locale sort copy indexes serve their reads', async () => {
    const order = (sort: string) => orderBy(projects, sort, 'c_projects')
    await expectIndexed(db, mainPage(0), 'ix_c_projects__created_at_id')
    await expectIndexed(
      db,
      statement(
        `SELECT id FROM c_projects ORDER BY ${order('-published_at')} LIMIT ? OFFSET ?`,
        PAGE_LIMIT,
        0,
      ),
      'ix_c_projects__published_at_id',
    )
    await expectIndexed(
      db,
      statement(
        'SELECT id FROM c_projects ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?',
        PAGE_LIMIT,
        0,
      ),
      'ix_c_projects__created_at_id',
    )
    await expectIndexed(
      db,
      statement(
        `SELECT id FROM c_projects WHERE featured = ? ORDER BY ${order('-created_at')} ` +
          'LIMIT ? OFFSET ?',
        1,
        PAGE_LIMIT,
        0,
      ),
      'ix_c_projects__featured_created_at_id',
    )
    await expectIndexed(
      db,
      localePage('vi', 0),
      'ix_c_projects_locales__locale_main__created_at_entry_id',
    )
    await expectIndexed(
      db,
      statement(
        'SELECT id FROM c_projects__draft WHERE review_requested_at IS NOT NULL ' +
          'ORDER BY review_requested_at DESC, id DESC LIMIT ?',
        PAGE_LIMIT,
      ),
      'ix_c_projects__draft__review_requested_at_id',
    )
  })

  it("the admin list's first page reads through the updated_at indexes", async () => {
    // The admin list's page, over the draft overlay, as the admin list reads it. Checked on
    // the lines that select the page: each listed entry's status, title and slug are per-row
    // lookups of its own locale rows, made for the rows of a bounded page only.
    const overlay = await adminPage(SCALE_REQUESTS['admin.list']?.path ?? '')
    await expectIndexed(db, overlay, 'ix_c_projects__updated_at_id', { page: true })
    await expectIndexed(db, overlay, 'ix_c_projects__draft__updated_at_id', { page: true })
  })

  /**
   * The draft overlay's live term selects its review columns as typed NULLs, so that SQLite
   * flattens the overlay and reads a page through the sort indexes. The rows it answers are those
   * of the untyped form, for every sort and filter of the admin list, over live entries, drafts
   * over live ones, entries in review and drafts never published.
   */
  it('the admin list answers the same rows with the typed overlay', async () => {
    const base = '/api/v1/collections/projects?locale=*&count=false'
    const queries = [
      '',
      '&sort=-created_at',
      '&sort=updated_at',
      '&sort=created_at',
      '&sort=-published_at',
      '&offset=20',
      '&limit=100&offset=9950',
      '&review=requested',
      '&status=unpublished',
      '&status=published&hasLocale=vi',
    ]
    const typed = 'CAST(NULL AS TEXT), CAST(NULL AS TEXT)'
    for (const query of queries) {
      const page = await adminPage(`${base}${query}`)
      expect(page.sql, query).toContain(typed)
      const untyped = { ...page, sql: page.sql.replace(typed, 'NULL, NULL') }
      const read = async (s: CapturedStatement) =>
        (
          await db
            .prepare(s.sql)
            .bind(...s.params)
            .all()
        ).results
      const rowsNow = await read(page)
      expect(rowsNow.length, query).toBeGreaterThan(0)
      expect(rowsNow, query).toEqual(await read(untyped))
    }
  })

  it("the home page's featured list reads the same at 1,000 and 10,000 entries", async () => {
    expect(rows(10_000, 'home')).toBeLessThanOrEqual(rows(1_000, 'home') + SIZE_SLACK)
    await expectIndexed(
      db,
      statement(
        `SELECT id FROM c_projects WHERE featured = ? ORDER BY ${orderBy(projects, '-created_at', 'c_projects')} ` +
          'LIMIT ? OFFSET ?',
        1,
        3,
        0,
      ),
      'ix_c_projects__featured_created_at_id',
    )
  })

  it('a skipped entry costs about one row through a covering index', async () => {
    expect(await skipCost(mainPage)).toBeLessThanOrEqual(1.2)
    expect(await skipCost((o) => localePage('en', o))).toBeLessThanOrEqual(1.2)
  })

  it('the offset cap keeps a deep anonymous page within twice its first page', async () => {
    const m = await capInputs()
    console.log('cap inputs at 10,000 entries', m, {
      offsetCap: offsetCapFrom(m),
      pageCap: pageCapFrom(m),
    })
    expect(ANONYMOUS_MAX_OFFSET % 100).toBe(0)
    expect(ANONYMOUS_MAX_OFFSET).toBeGreaterThanOrEqual(100)
    expect(ANONYMOUS_MAX_OFFSET).toBeLessThanOrEqual(offsetCapFrom(m))
  })

  it("the Free page cap keeps the last numbered page within page.list's rows cap", async () => {
    const m = await capInputs()
    expect(FREE_LIST_MAX_PAGE).toBeGreaterThanOrEqual(4)
    expect(FREE_LIST_MAX_PAGE).toBeLessThanOrEqual(pageCapFrom(m))
  })

  it("a numbered page at the Free cap reads the same at 1,000 and 10,000 entries, within page.list's cap", async () => {
    const capped: [string, number][] = [
      ['list.cap', PAGE_LIST_ROWS_MAX],
      ['list.1', PAGE_LIST_ROWS_MAX],
      ['feed', FEED_ROWS_MAX],
    ]
    printTable(
      'rows read by numbered pages',
      Object.fromEntries(
        ['list.1', 'list.2', 'list.4', 'list.cap', 'feed'].map((name) => [
          name,
          Object.fromEntries(SCALE_STEPS.map((step) => [step, rows(step, name)])),
        ]),
      ),
    )
    for (const [name, max] of capped) {
      expect(rows(10_000, name), name).toBeLessThanOrEqual(rows(1_000, name) + SIZE_SLACK)
      for (const step of SCALE_STEPS) {
        expect(rows(step, name), `${name} at ${step}`).toBeLessThanOrEqual(max)
      }
    }
    // The page selects its ids through the locale sort copies' index, in one statement: the
    // skipped entries are read once (k = 1, which the Free page cap assumes).
    const { statements } = await pageStatements(SCALE_REQUESTS['list.cap']?.path ?? '')
    expect(statements).toHaveLength(1)
    await expectIndexed(
      db,
      statements[0] as CapturedStatement,
      'ix_c_projects_locales__locale_main__created_at_entry_id',
    )
  })

  /**
   * A page after a cursor seeks to the cursor's entry through the index of the sort and reads
   * the page from there: it skips nothing, however deep in the list it starts.
   */
  it('a cursor page deep in the list reads the same at 1,000 and 10,000 entries', async () => {
    printTable('rows read by a page after a cursor at the middle entry', {
      'api.first': Object.fromEntries(SCALE_STEPS.map((step) => [step, rows(step, 'api.first')])),
      'api.cursor': Object.fromEntries(SCALE_STEPS.map((step) => [step, rows(step, 'api.cursor')])),
    })
    expect(rows(10_000, 'api.cursor')).toBeLessThanOrEqual(rows(1_000, 'api.cursor') + SIZE_SLACK)
    // About what the first page reads, not a row for each entry before the cursor: the rows of
    // its entries, one entry more (read past the page for hasNext) and the index entry of each
    // entry it selects (it selects ids first, as a page at an offset does).
    const first = rows(10_000, 'api.first')
    const perEntry = first / PAGE_LIMIT
    expect(rows(10_000, 'api.cursor')).toBeLessThanOrEqual(
      first + perEntry + (PAGE_LIMIT + 1) + SIZE_SLACK,
    )

    for (const name of ['api.cursor', 'api.cursor.keyless']) {
      const { statements, body } = await pageStatements(SCALE_REQUESTS[name]?.path ?? '')
      const items = (body as { items: { id: string }[] }).items
      expect(items, name).toHaveLength(PAGE_LIMIT)
      // The entries older than the middle one (index 5,000 of 10,000), newest first.
      expect(items[0]?.id, name).toBe('p00000004999')
      expect(items.at(-1)?.id, name).toBe('p00000004900')
      for (const st of statements) {
        await expectIndexed(db, st, 'ix_c_projects_locales__locale_main__created_at_entry_id')
      }
    }
  })

  /**
   * A cursor too long with its key is given without it: the list reads the key of the cursor's
   * entry by id, and seeks from there as with the key.
   */
  it('a cursor without its key reads about what one with it reads, at 1,000 and 10,000 entries', () => {
    printTable('rows read after a cursor without its key', {
      'api.cursor': Object.fromEntries(SCALE_STEPS.map((step) => [step, rows(step, 'api.cursor')])),
      'api.cursor.keyless': Object.fromEntries(
        SCALE_STEPS.map((step) => [step, rows(step, 'api.cursor.keyless')]),
      ),
    })
    const keyless = (step: number) => rows(step, 'api.cursor.keyless')
    expect(keyless(10_000)).toBeLessThanOrEqual(keyless(1_000) + SIZE_SLACK)
    // The key is one row, read once by each statement and range that names it (10 measured).
    expect(keyless(10_000)).toBeLessThanOrEqual(rows(10_000, 'api.cursor') + 2 * SIZE_SLACK)
  })

  /**
   * A sort with no index (`category`) reads and sorts the collection for its first page; a
   * page after a cursor does the same once, not once for each range of its order.
   */
  it('a cursor page by a field without an index reads no more than the first page', async () => {
    printTable('rows read by category', {
      'api.category': Object.fromEntries(
        SCALE_STEPS.map((step) => [step, rows(step, 'api.category')]),
      ),
      'api.category.cursor': Object.fromEntries(
        SCALE_STEPS.map((step) => [step, rows(step, 'api.category.cursor')]),
      ),
    })
    for (const step of SCALE_STEPS) {
      expect(rows(step, 'api.category.cursor'), `at ${step}`).toBeLessThanOrEqual(
        rows(step, 'api.category') + SIZE_SLACK,
      )
    }
    // Each statement that selects the page scans the main table once, for all the ranges of
    // the order after the cursor together.
    const path = SCALE_REQUESTS['api.category.cursor']?.path ?? ''
    const { statements } = await pageStatements(path, { auth: true })
    for (const st of statements) {
      const scans = (await explain(db, st)).filter((line) => /^SCAN l\b/.test(line))
      expect(scans, st.sql).toHaveLength(1)
    }
  })

  it('a skipped entry costs about one row', () => {
    // Page 4 skips two pages more than page 2.
    const perSkipped = (rows(10_000, 'list.4') - rows(10_000, 'list.2')) / (2 * LIST_PAGE)
    expect(perSkipped).toBeLessThanOrEqual(1.2)
  })

  /**
   * A list in a locale that falls back to the default one shows every entry, and for each entry
   * it passes over checks for a row in either locale: it reads about three rows a skipped entry,
   * so its Free page cap comes from its own cost, by the rule of `FREE_LIST_MAX_PAGE`
   * (`pageCapFrom`).
   */
  it("a list in a locale that falls back to the default one stays within page.list's cap at its own Free page cap", async () => {
    const at = (page: number, platform: 'free' | 'paid') =>
      sendCounted(`/vi/du-an${page > 1 ? `?page=${page}` : ''}`, {
        input: scaleFallbackInput(platform),
      })
    // Measured on the paid platform, which reads the same and shows the pages past the cap.
    const pages = new Map<number, number>()
    for (const page of [1, 2, 3, 4]) pages.set(page, (await at(page, 'paid')).rowsRead)
    const P2 = pages.get(2) ?? 0
    const s = ((pages.get(4) ?? 0) - P2) / (2 * LIST_PAGE)
    console.log('fallback list cap inputs at 10,000 entries', {
      rows: Object.fromEntries(pages),
      s,
      P2,
      pageCap: pageCapFrom({ s, P2 }),
    })
    expect(FREE_FALLBACK_LIST_MAX_PAGE).toBeGreaterThanOrEqual(1)
    expect(FREE_FALLBACK_LIST_MAX_PAGE).toBeLessThanOrEqual(pageCapFrom({ s, P2 }))

    const last = await at(FREE_FALLBACK_LIST_MAX_PAGE, 'free')
    expect(last.res.status).toBe(200)
    expect(last.rowsRead).toBeLessThanOrEqual(PAGE_LIST_ROWS_MAX)
    expect((await at(FREE_FALLBACK_LIST_MAX_PAGE + 1, 'free')).res.status).toBe(404)
    // The default locale's list of the same collection keeps the cap of a list in one locale.
    const inDefault = await sendCounted(`/projects?page=${FREE_LIST_MAX_PAGE}`, {
      input: scaleFallbackInput('free'),
    })
    expect(inDefault.res.status).toBe(200)
    expect(inDefault.rowsRead).toBeLessThanOrEqual(PAGE_LIST_ROWS_MAX)
  })

  it('a publish writes within the budget', async () => {
    // Up to an unpublish, which moves the live locale rows back into the draft table.
    const writes = await measureWrites()
    printTable('rows written', { previous: PREVIOUS_ROWS_WRITTEN, now: writes })
    expect(writes.unpublish).not.toBeNull()
    expect(writes.publish).toBeLessThanOrEqual(
      PREVIOUS_ROWS_WRITTEN.publish + rowsWrittenBudget(2, 1),
    )
  })

  /**
   * A recount step reads the rows of the entries it counts, by key, wherever its cursor stands.
   * A plan that starts from the locale table reads all of it: 10,000 rows for 5 entries.
   */
  it('a recount step reads its own entries, not the collection', async () => {
    const seen: Record<string, Record<string, number>> = {}
    for (const limit of [scaleConfig.limits.maintenanceBatch, 100]) {
      for (const [where, cursor] of [
        ['start', 'p'],
        ['middle', 'p00000005000'],
        ['end', 'p00000009990'],
      ] as const) {
        await db
          .prepare("INSERT OR REPLACE INTO np_counter_recounts VALUES ('projects', ?)")
          .bind(cursor)
          .run()
        const counted = countedEnv(env)
        const repo = new ContentRepo(counted.env.DB, scaleConfig)
        const r = await repo.recountBatch('projects', cursor, { limit })
        expect(r.processed).toBeGreaterThanOrEqual(5)
        expect(counted.d1()).toBe(1)
        seen[`${limit} entries`] = { ...seen[`${limit} entries`], [where]: counted.rowsRead() }
        // Measured: up to 21 rows an entry, and about 90 for the step itself.
        expect(counted.rowsRead(), `${limit}, ${where}`).toBeLessThanOrEqual(25 * limit + 100)
      }
    }
    printTable('rows read by a recount step', seen)
    // A step that ended the recount replaced the counters: count them again.
    await db.batch(rebuildCountersSql(counterTablesOf(projects)).map((sql) => db.prepare(sql)))
  })

  /**
   * `vi` exists on the 50 oldest entries only and `fr` on none. A list in either selects its page
   * through the locale sort copies, so it reads the rows of the entries it shows, not those of
   * every entry newer than them.
   */
  it('lists in a sparse locale and in a locale with no rows read the same at 1,000 and 10,000 entries', async () => {
    const sparse = ['api.vi', 'api.vi.deep', 'api.vi.published', 'api.fr', 'list.vi']
    printTable(
      'rows read in a sparse locale',
      Object.fromEntries(
        sparse.map((name) => [
          name,
          Object.fromEntries(SCALE_STEPS.map((step) => [step, rows(step, name)])),
        ]),
      ),
    )
    for (const name of sparse) {
      expect(rows(10_000, name), name).toBeLessThanOrEqual(rows(1_000, name) + SIZE_SLACK)
    }
    // A first page in vi (20 entries, the default limit) reads about as much per entry it shows
    // as the first page of every entry (100).
    const perEntry = rows(10_000, 'api.first') / PAGE_LIMIT
    for (const name of ['api.vi', 'api.vi.published']) {
      expect(rows(10_000, name) / 20, name).toBeLessThanOrEqual(perEntry * 1.2)
    }

    // No entry has fr: an empty page, without walking the collection.
    expect(rows(10_000, 'api.fr')).toBeLessThanOrEqual(10)
    const fr = await pageStatements(SCALE_REQUESTS['api.fr']?.path ?? '')
    expect(fr.body).toEqual({ items: [], hasNext: false, next: null })
    const ctx = {
      db,
      locales: scaleConfig.locales,
      collection: (name: string) => scaleConfig.collections.get(name) as ResolvedCollection,
    }
    const read = listRead(ctx, 'projects', {
      locale: 'fr',
      version: 'live',
      count: false,
      peek: true,
    })
    const results = await db.batch<Row>(read.statements)
    expect(read.decode(results)).toEqual({ items: [], total: null, hasNext: false, next: null })
    const peeked = results.reduce((n, r) => n + (r.meta.rows_read ?? 0), 0)
    expect(peeked).toBeLessThanOrEqual(10)

    const created = 'ix_c_projects_locales__locale_main__created_at_entry_id'
    const published = 'ix_c_projects_locales__locale_main__published_at_entry_id'
    const indexes: [string, string][] = [
      ['api.vi', created],
      ['api.vi.deep', created],
      ['api.vi.published', published],
      ['api.fr', created],
      ['list.vi', created],
    ]
    for (const [name, index] of indexes) {
      const { statements } = await pageStatements(SCALE_REQUESTS[name]?.path ?? '')
      for (const st of statements) await expectIndexed(db, st, index)
    }
  })

  /**
   * Every shape of list an anonymous caller may ask for, in the default locale, in one that 50
   * entries have and in one that none has, checked on the statements the request itself ran.
   */
  it('every list shape an anonymous caller may ask for reads through its index', async () => {
    const created = 'ix_c_projects_locales__locale_main__created_at_entry_id'
    const published = 'ix_c_projects_locales__locale_main__published_at_entry_id'
    const featured = 'ix_c_projects__featured_created_at_id'
    // The 41st newest featured entry of 200 (the seed features one in 50).
    const at = 10_000 - 50 * 41
    const after = encodeCursor({
      sort: '-created_at',
      key: createdAtOf(at),
      id: `p${String(at).padStart(11, '0')}`,
    })
    const shapes: [query: string, indexes: string[]][] = [
      ['sort=-created_at', [created]],
      ['sort=created_at', [created]],
      ['sort=-published_at', [published]],
      ['sort=published_at', [published]],
      ['where[featured]=true', [featured, created]],
      ['where[featured]=false', [featured, created]],
      ['where[featured]=null', [featured, created]],
      [`where[featured]=true&after=${after}`, [featured, created]],
      [`where[featured]=true&offset=${ANONYMOUS_MAX_OFFSET}`, [featured, created]],
      [`offset=${ANONYMOUS_MAX_OFFSET}`, [created]],
    ]
    for (const locale of ['en', 'vi', 'fr']) {
      for (const [query, indexes] of shapes) {
        const path = `/api/v1/collections/projects?locale=${locale}&${query}`
        const { statements } = await pageStatements(path)
        for (const st of statements) {
          const plan = (await explain(db, st)).join('\n')
          // A filter may read through its own index or, where few entries have the locale,
          // through the locale's.
          const index = indexes.find((i) => plan.includes(`INDEX ${i}`)) ?? (indexes[0] as string)
          if (locale !== 'vi') expect(index, `${path}\n${plan}`).toBe(indexes[0])
          await expectIndexed(db, st, index)
        }
      }
    }
  })

  it('every anonymous API list reads the same at 1,000 and 10,000 entries', () => {
    const lists = ['api.first', 'api.featured', 'api.vi', 'api.offsetCap', 'api.cursor']
    printTable(
      'rows read by anonymous API lists',
      Object.fromEntries(
        lists.map((name) => [
          name,
          Object.fromEntries(SCALE_STEPS.map((step) => [step, rows(step, name)])),
        ]),
      ),
    )
    for (const name of lists) {
      expect(rows(10_000, name), name).toBeLessThanOrEqual(rows(1_000, name) + SIZE_SLACK)
    }
    expect(rows(10_000, 'api.offsetCap')).toBeLessThanOrEqual(2 * rows(10_000, 'api.first'))
  })

  /**
   * A list of `ids` puts its entries in the order of the ids without reading the ids again for
   * each entry (100 ids: 100 rows an entry, in each statement). So it reads up to twice what a
   * page of as many entries does, and three times in the draft version, with its total. The
   * draft overlay is built over those entries alone, and a filter is checked on them (the index
   * of a filterable field would read every entry that matches it), so none grows with the
   * collection.
   */
  it('a list of 100 ids reads a few rows an entry, at 1,000 and 10,000 entries', () => {
    const lists = [
      'api.first',
      'api.ids',
      'api.ids.filtered',
      'api.ids.draft',
      'admin.list.ids',
      'admin.list.ids.filtered',
    ]
    printTable(
      'rows read by lists of ids',
      Object.fromEntries(
        lists.map((name) => [
          name,
          Object.fromEntries(SCALE_STEPS.map((step) => [step, rows(step, name)])),
        ]),
      ),
    )
    for (const name of lists) {
      expect(rows(10_000, name), name).toBeLessThanOrEqual(rows(1_000, name) + SIZE_SLACK)
      expect(rows(10_000, name), name).toBeLessThanOrEqual(
        (name === 'api.ids.draft' ? 3 : 2) * rows(10_000, 'api.first'),
      )
    }
  })

  /**
   * One entry in the draft version reads its own rows: the draft overlay is built over the entry
   * alone, not over every entry of the collection. A preview finds the entry by its slug, which
   * also reads the draft locale rows in each statement (40 entries have drafts here): the draft
   * table has no index of its slugs.
   */
  it('one entry in the draft version reads its own rows, at 1,000 and 10,000 entries', () => {
    const items = ['item.draft', 'item.draft.changed', 'item.preview', 'item.preview.changed']
    printTable(
      'rows read by one entry in the draft version',
      Object.fromEntries(
        items.map((name) => [
          name,
          Object.fromEntries(SCALE_STEPS.map((step) => [step, rows(step, name)])),
        ]),
      ),
    )
    for (const name of items) {
      expect(rows(10_000, name), name).toBeLessThanOrEqual(rows(1_000, name) + SIZE_SLACK)
    }
    expect(rows(10_000, 'item.draft')).toBeLessThanOrEqual(60)
    expect(rows(10_000, 'item.draft.changed')).toBeLessThanOrEqual(60)
    expect(rows(10_000, 'item.preview')).toBeLessThanOrEqual(300)
    expect(rows(10_000, 'item.preview.changed')).toBeLessThanOrEqual(300)
  })

  it('the admin list, its single filters, the counts and the dashboard read the same at 1,000 and 10,000 entries', () => {
    const reads = [
      'admin.list.total',
      'admin.list.unpublished',
      'admin.list.unpublished.quick',
      'admin.list.unpublished.created',
      'admin.list.review',
      'admin.counts',
      'admin.dashboard',
    ]
    printTable(
      'rows read by the admin',
      Object.fromEntries(
        reads.map((name) => [
          name,
          Object.fromEntries(SCALE_STEPS.map((step) => [step, rows(step, name)])),
        ]),
      ),
    )
    for (const name of reads) {
      expect(rows(10_000, name), name).toBeLessThanOrEqual(rows(1_000, name) + SIZE_SLACK)
    }
  })

  /**
   * The caps of the three classes, set at 1,000 entries, hold at 10,000: the requests they are
   * measured on read a bounded number of rows. The others are printed, with those that grow in a
   * locale few entries have (`vi`: 50 entries).
   */
  it('the three classes stay within their caps at 10,000 entries', async () => {
    const id = (i: number) => `p${String(i).padStart(11, '0')}`
    const at = 5_000
    const cursor = (sort: string) => encodeCursor({ sort, key: createdAtOf(at), id: id(at) })
    const site = {
      ids: Array.from({ length: 100 }, (_, i) => id(i)),
      live: id(500),
      drafted: id(7),
      cursors: { '-created_at': cursor('-created_at'), '-published_at': cursor('-published_at') },
    }
    const measure = async (requests: RowsRequest[]) => {
      const measured: (RowsRequest & { rows: number })[] = []
      for (const request of requests) {
        const { res, rowsRead } = await sendCounted(request.path, {
          auth: request.auth === true,
          ...(request.fallback === true ? { input: scaleFallbackInput('free') } : {}),
        })
        expect(res.status, request.path).toBe(200)
        measured.push({ ...request, rows: rowsRead })
      }
      return measured
    }
    // Without the searches: this seed writes no search rows (`rows-search.test.ts` does).
    const search = (r: RowsRequest) => /[?&]q=/.test(r.path)
    const bounded = await measure(boundedRequests(site).filter((r) => !search(r)))
    const list = '/api/v1/collections/projects'
    const open = await measure([
      ...openRequests(site).filter((r) => !search(r)),
      { cls: 'api.read', path: `${list}?locale=vi&limit=100&where[featured]=false` },
      { cls: 'admin.read', path: `${list}?locale=*&limit=100&hasLocale=vi`, auth: true },
      {
        cls: 'admin.read',
        path: `${list}?locale=vi&limit=100&version=draft&count=false`,
        auth: true,
      },
    ])
    console.log(`rows read by the bounded requests\n${rowsReport(bounded)}`)
    console.log(`rows read by the requests no cap holds\n${rowsReport(open)}`)
    for (const { cls, path, rows } of bounded) {
      const cap = ENDPOINT_CLASSES.find((c) => c.id === cls)?.rowsReadMax ?? 0
      expect(rows, path).toBeLessThanOrEqual(cap)
    }
  })

  /** The admin's "not live" lists in the sorts it offers: the quick view's page, and a page. */
  const unpublished = ['-updated_at', '-created_at'].flatMap((sort) =>
    ['limit=5&count=false', 'limit=20'].map(
      (page) => `/api/v1/collections/projects?locale=*&status=unpublished&sort=${sort}&${page}`,
    ),
  )
  const read = async (path: string) => {
    const { res, rowsRead } = await sendCounted(path, { auth: true })
    expect(res.status, path).toBe(200)
    return { body: (await res.json()) as { items: { id: string }[] }, rowsRead }
  }

  // Last: it adds drafts to the measured database.
  it('the unpublished list reads its page, not every draft, at 40 and at 5,040 unpublished entries', async () => {
    const before = new Map<string, Awaited<ReturnType<typeof read>>>()
    for (const path of unpublished) before.set(path, await read(path))
    await seedDrafts(db, 5_000)
    const table: Record<string, Record<string, number>> = {}
    for (const path of unpublished) {
      const was = before.get(path) as Awaited<ReturnType<typeof read>>
      const now = await read(path)
      table[path.split('status=unpublished&')[1] as string] = {
        40: was.rowsRead,
        5040: now.rowsRead,
      }
      expect(now.body.items, path).toEqual(was.body.items)
      expect(now.rowsRead, path).toBeLessThanOrEqual(was.rowsRead + SIZE_SLACK)
    }
    printTable('rows read by the unpublished list', table)
  })
})
