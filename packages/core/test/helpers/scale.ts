import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { expect, vi } from 'vitest'
import { createApp } from '../../src/app'
import { RoleStore } from '../../src/auth/roles'
import { SESSION_COOKIE, SessionStore } from '../../src/auth/sessions'
import { UserStore } from '../../src/auth/users'
import { encodeCursor } from '../../src/content/cursor'
import { defineCollection, defineConfig, type NilpressConfigInput } from '../../src/content/define'
import { ftsPlaces, oldRowId } from '../../src/content/fts'
import { ANONYMOUS_MAX_OFFSET } from '../../src/content/indexed'
import { resolveConfig } from '../../src/content/resolve'
import { boolean, image, relation, richText, slug, text } from '../../src/fields/builders'
import { backfillStatements } from '../../src/schema/backfill'
import { type SchemaSnapshot, snapshotFor, upgradeSnapshot } from '../../src/schema/snapshot'
import { extendTheme } from '../../src/site/extend-theme'
import { FREE_LIST_MAX_PAGE } from '../../src/site/theme'
import { PLATFORM_LIMITS } from '../../src/system/limits'
import previousSnapshot from '../fixtures/scale/previous-snapshot.json'
import { countedEnv } from './count-env'
import { applySchema } from './db'
import { testTheme } from './theme'

/**
 * A site measured at 1,000 and 10,000 entries: the D1 rows its reads cost as it grows, and the
 * query plans behind them. Seeding 10,000 entries through the API would take minutes, so the
 * seed writes the rows in SQL.
 */

const SITE = 'https://example.test'
const limits = PLATFORM_LIMITS.free

/**
 * The home page lists three featured projects as summaries, the project list shows the most
 * entries a page may show on Free, and the site has a feed of projects.
 */
export const scaleTheme = extendTheme(testTheme, {
  routes: {
    home: {
      load: async (q) => ({
        featured: (
          await q.summaries('projects', { where: { featured: true }, limit: 3, count: false })
        ).items,
      }),
    },
    'projects:list': { perPage: limits.listPageSize },
  },
  feed: { collection: 'projects' },
})

export const scaleInput = defineConfig({
  site: { url: SITE, name: 'Example Co.' },
  locales: { default: 'en', available: ['en', 'vi', 'fr'] },
  collections: [
    defineCollection('projects', {
      drafts: true,
      fallback: 'hide',
      access: { read: 'public' },
      routes: {
        list: { en: '/projects', vi: '/du-an' },
        item: { en: '/projects/:slug', vi: '/du-an/:slug' },
      },
      fields: {
        title: text({ required: true, localized: true, searchable: true }),
        slug: slug({ localized: true, from: 'title' }),
        body: richText({ localized: true, searchable: true }),
        featured: boolean({ filterable: true }),
        category: relation('categories'),
        tags: relation('categories', { many: true }),
        cover: image(),
      },
    }),
    defineCollection('categories', {
      fields: {
        name: text({ required: true, localized: true }),
        slug: slug({ localized: true }),
      },
    }),
  ],
  theme: scaleTheme,
})

export const scaleConfig = resolveConfig(scaleInput)

/**
 * The same site on `platform`, with projects falling back to the default locale: a list in `vi`
 * shows every entry, in `vi` where it has a row and in `en` otherwise. Same schema, so it reads
 * the seeded database as it is.
 */
export function scaleFallbackInput(platform: 'free' | 'paid'): NilpressConfigInput {
  return {
    ...scaleInput,
    platform,
    collections: (scaleInput.collections ?? []).map((c) =>
      c.name === 'projects' ? { ...c, fallback: 'default' as const } : c,
    ),
  }
}

/** What `seedScale` wrote, in entry order (oldest first). */
export interface ScaleSeed {
  entries: number
  ids: string[]
  viIds: string[]
  featuredIds: string[]
  draftedIds: string[]
  inReviewIds: string[]
}

/** Projects with a `vi` locale row: the oldest ones. No project has an `fr` row. */
const VI_ENTRIES = 50
/** One project in this many is featured. */
const FEATURED_EVERY = 50
/** Entries with a draft over their live version (every seventh), and of those, in review. */
const DRAFTED = 30
const DRAFTED_EVERY = 7
const IN_REVIEW = 5
/** Drafts that were never published. */
const NEVER_PUBLISHED = 10
/** Ids are 12 characters of [0-9a-z]. */
const CATEGORIES = ['k00000000000', 'k00000000001', 'k00000000002']

const projectId = (i: number) => `p${String(i).padStart(11, '0')}`
/** Ids, as SQL over the CTE's `i`. */
const ID_SQL = "printf('p%011d', i)"
/** When the first entry was created. */
const FIRST_AT = '2026-01-01T00:00:00.000Z'
/** Entry `i` was created `i` seconds after the first one (`AT_SQL`). */
export const createdAtOf = (i: number) => new Date(Date.parse(FIRST_AT) + i * 1000).toISOString()
/** `createdAtOf(i)` as SQL over the CTE's `i`. */
const AT_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ', '${FIRST_AT}', printf('+%d seconds', i))`
/** Drafts were saved after every seeded entry was created. */
const DRAFT_AT_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', '2026-06-01', printf('+%d seconds', i))"
const BODY_SQL =
  "json_object('type', 'doc', 'content', json_array(json_object('type', 'paragraph', " +
  "'content', json_array(json_object('type', 'text', 'text', 'Body ' || i)))))"
const BODY_HTML_SQL = "'<p>Body ' || i || '</p>'"
/** The category of entry `i`. */
export const categoryOf = (i: number) => CATEGORIES[i % CATEGORIES.length] as string
/** `categoryOf(n)` as SQL (`CATEGORIES` are `k` and the index on 11 digits). */
const categorySql = (n: string) => `printf('k%011d', (${n}) % ${CATEGORIES.length})`

/** The numbers `from` to `to - 1` as `n(i)`; a statement of the CTE then reads `FROM n`. */
const numbers = (from: number, to: number) =>
  `WITH RECURSIVE n(i) AS (SELECT ${from} WHERE ${from} < ${to} UNION ALL ` +
  `SELECT i + 1 FROM n WHERE i + 1 < ${to}) `

async function projectCount(db: D1Database): Promise<number | null> {
  try {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM c_projects').first<{ n: number }>()
    return row?.n ?? 0
  } catch (e) {
    if (String(e).includes('no such table')) return null
    throw e
  }
}

/**
 * Grows the site in `db` to `entries` published projects, in SQL (no API), writing only the
 * columns of the previous schema (`fixtures/scale/previous-snapshot.json`); `finishSeed` (unless
 * `finish: false`) then fills the columns added since, as a migration would. Every project has
 * an `en` locale row, the 50 oldest a `vi` one too, none an `fr` one; each has a category and
 * two tags, and one in 50 is featured.
 * The first call creates the schema (unless `createSchema: false`) and adds three categories,
 * a draft over 30 live entries (5 of them in review) and 10 drafts never published. Ids and
 * `created_at` grow with the entry's index; `published_at` is `created_at`.
 */
export async function seedScale(
  db: D1Database,
  entries: number,
  opts: { createSchema?: boolean; finish?: boolean } = {},
): Promise<ScaleSeed> {
  let existing = await projectCount(db)
  if (existing === null || existing === 0) {
    if (opts.createSchema !== false) await applySchema(db, scaleConfig)
    existing = 0
    await firstSeed(db)
  }
  if (entries > existing) await growTo(db, existing, entries)
  if (opts.finish !== false) await finishSeed(db)
  const total = Math.max(existing, entries)
  const ids = Array.from({ length: total }, (_, i) => projectId(i))
  const drafted = Array.from({ length: DRAFTED }, (_, k) => projectId(k * DRAFTED_EVERY))
  return {
    entries: total,
    ids,
    viIds: ids.slice(0, VI_ENTRIES),
    featuredIds: ids.filter((_, i) => i % FEATURED_EVERY === 0),
    draftedIds: drafted,
    inReviewIds: drafted.slice(0, IN_REVIEW),
  }
}

/**
 * The rows only the first call writes: the categories, the drafts over the first live entries
 * (`growTo` writes those entries in the same call) and the drafts never published.
 */
async function firstSeed(db: D1Database): Promise<void> {
  const at = '2026-01-01T00:00:00.000Z'
  await db.batch([
    ...CATEGORIES.flatMap((id, k) => [
      db
        .prepare(
          'INSERT INTO c_categories (id, created_at, updated_at, published_at) VALUES (?, ?, ?, ?)',
        )
        .bind(id, at, at, at),
      db
        .prepare(
          'INSERT INTO c_categories_locales (entry_id, locale, updated_at, published_at, name, ' +
            'slug) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(id, 'en', at, at, `Category ${k}`, `category-${k}`),
    ]),
    // The drafts never published: a draft main row and an `en` draft row each.
    db.prepare(
      `${numbers(0, NEVER_PUBLISHED)}INSERT INTO c_projects__draft (id, created_at, updated_at, ` +
        `published_at) SELECT printf('d%011d', i), ${DRAFT_AT_SQL}, ${DRAFT_AT_SQL}, NULL FROM n`,
    ),
    db.prepare(
      `${numbers(0, NEVER_PUBLISHED)}INSERT INTO c_projects_locales__draft (entry_id, locale, ` +
        `updated_at, title, slug) SELECT printf('d%011d', i), 'en', ${DRAFT_AT_SQL}, ` +
        "'Draft ' || i, 'draft-' || i FROM n",
    ),
  ])
}

/** Writes projects `from` to `to - 1`, and the drafts over those of them that have one. */
async function growTo(db: D1Database, from: number, to: number): Promise<void> {
  const head = numbers(from, to)
  const viTo = Math.min(to, VI_ENTRIES)
  const localeRow = (locale: string, title: string, slugPrefix: string) =>
    `INSERT INTO c_projects_locales (entry_id, locale, updated_at, published_at, title, slug, ` +
    `body, body__html) SELECT ${ID_SQL}, '${locale}', ${AT_SQL}, ${AT_SQL}, '${title} ' || i, ` +
    `'${slugPrefix}-' || i, ${BODY_SQL}, ${BODY_HTML_SQL} FROM n`
  const statements = [
    db.prepare(
      `${head}INSERT INTO c_projects (id, created_at, updated_at, published_at, featured, ` +
        `category) SELECT ${ID_SQL}, ${AT_SQL}, ${AT_SQL}, ${AT_SQL}, ` +
        `i % ${FEATURED_EVERY} = 0, ${categorySql('i')} FROM n`,
    ),
    db.prepare(`${head}${localeRow('en', 'Project', 'project')}`),
    db.prepare(
      `${head}INSERT INTO r_projects__tags (entry_id, target_id, position) ` +
        `SELECT ${ID_SQL}, ${categorySql('i + 1')}, 0 FROM n UNION ALL ` +
        `SELECT ${ID_SQL}, ${categorySql('i + 2')}, 1 FROM n`,
    ),
  ]
  if (from < viTo) {
    statements.push(db.prepare(`${numbers(from, viTo)}${localeRow('vi', 'Du an', 'du-an')}`))
  }
  // A draft over every seventh of the first `DRAFTED * DRAFTED_EVERY` entries: its main row
  // (the live one, saved later), an `en` draft row with a changed title and its tags.
  const drafted = (i: number) => i % DRAFTED_EVERY === 0 && i < DRAFTED * DRAFTED_EVERY
  const draftIndexes = Array.from({ length: to - from }, (_, k) => from + k).filter(drafted)
  if (draftIndexes.length > 0) {
    const json = JSON.stringify(draftIndexes)
    const each = 'WITH n(i) AS (SELECT value FROM json_each(?)) '
    const review = `i < ${IN_REVIEW * DRAFTED_EVERY}`
    statements.push(
      db
        .prepare(
          `${each}INSERT INTO c_projects__draft (id, created_at, updated_at, published_at, ` +
            'review_requested_at, featured, category, cover) ' +
            `SELECT m.id, m.created_at, ${DRAFT_AT_SQL}, m.published_at, ` +
            `CASE WHEN ${review} THEN ${DRAFT_AT_SQL} END, m.featured, m.category, m.cover ` +
            `FROM n JOIN c_projects m ON m.id = ${ID_SQL}`,
        )
        .bind(json),
      db
        .prepare(
          `${each}INSERT INTO c_projects_locales__draft (entry_id, locale, updated_at, title, ` +
            `slug, body, body__html) SELECT l.entry_id, 'en', ${DRAFT_AT_SQL}, ` +
            "'Changed ' || i, l.slug, l.body, l.body__html FROM n " +
            `JOIN c_projects_locales l ON l.entry_id = ${ID_SQL} AND l.locale = 'en'`,
        )
        .bind(json),
      db
        .prepare(
          `${each}INSERT INTO r_projects__tags__draft (entry_id, target_id, position) ` +
            `SELECT r.entry_id, r.target_id, r.position FROM n ` +
            `JOIN r_projects__tags r ON r.entry_id = ${ID_SQL}`,
        )
        .bind(json),
    )
  }
  await db.batch(statements)
}

/**
 * The last step of a seed, after its rows are written in the columns of the previous schema:
 * the backfill a migration from that schema runs, which fills the locale sort copies.
 */
export async function finishSeed(db: D1Database): Promise<void> {
  const statements = backfillStatements(
    upgradeSnapshot(previousSnapshot as SchemaSnapshot),
    snapshotFor(scaleConfig),
  )
  if (statements.length > 0) await db.batch(statements.map((sql) => db.prepare(sql)))
}

/**
 * Adds `n` drafts never published to a seeded site, in SQL, all saved before every other entry
 * of the seed, and counts them into the counters.
 */
export async function seedDrafts(db: D1Database, n: number): Promise<void> {
  const head = numbers(0, n)
  const at = "strftime('%Y-%m-%dT%H:%M:%fZ', '2020-01-01', printf('+%d seconds', i))"
  await db.batch([
    db.prepare(
      `${head}INSERT INTO c_projects__draft (id, created_at, updated_at, published_at) ` +
        `SELECT printf('e%011d', i), ${at}, ${at}, NULL FROM n`,
    ),
    db.prepare(
      `${head}INSERT INTO c_projects_locales__draft (entry_id, locale, updated_at, title, slug) ` +
        `SELECT printf('e%011d', i), 'en', ${at}, 'Imported ' || i, 'imported-' || i FROM n`,
    ),
  ])
  await finishSeed(db)
}

/**
 * The live search rows of entries `from` to `to - 1` of a seeded site, as a save writes them (or,
 * with `old`, as the versions before the date order did). Every entry has the word "project"; one
 * in 10 has "oak", one in 50 "rare", and the 100 oldest have "old".
 */
export async function seedSearch(
  db: D1Database,
  from: number,
  to: number,
  opts: { old?: boolean } = {},
): Promise<void> {
  for (let start = from; start < to; start += 500) {
    const rows = Array.from({ length: Math.min(500, to - start) }, (_, k) => start + k).flatMap(
      (i) => {
        const id = projectId(i)
        const words = [i % 10 === 0 ? 'oak' : '', i % 50 === 0 ? 'rare' : '', i < 100 ? 'old' : '']
        return (i < VI_ENTRIES ? ['en', 'vi'] : ['en']).map((locale) => [
          opts.old === true
            ? String(oldRowId(id, locale, 'live'))
            : ftsPlaces(id, locale, 'live', createdAtOf(i))[0],
          id,
          locale,
          `${locale === 'en' ? 'project' : 'du an'} ${i} ${words.join(' ')}`,
        ])
      },
    )
    await db
      .prepare(
        'INSERT INTO c_projects_fts (rowid, entry_id, locale, v, title, body) SELECT ' +
          "CAST(value ->> 0 AS INTEGER), value ->> 1, value ->> 2, 'live', value ->> 3, '' " +
          'FROM json_each(?)',
      )
      .bind(JSON.stringify(rows))
      .run()
  }
}

/** A statement as a D1 call ran it: its SQL and its bound parameters. */
export interface CapturedStatement {
  sql: string
  params: unknown[]
}

/** The real statement behind a captured one, for `batch`. */
const INNER = Symbol('inner')

type Captured = D1PreparedStatement & { [INNER]: D1PreparedStatement; captured: CapturedStatement }

/** `db` with every statement it runs (each of a batch included) kept, in order. */
export function capturing(db: D1Database): {
  db: D1Database
  statements(): CapturedStatement[]
} {
  const log: CapturedStatement[] = []
  const wrap = (inner: D1PreparedStatement, captured: CapturedStatement): Captured => {
    const run =
      <T>(f: () => T) =>
      () => {
        log.push(captured)
        return f()
      }
    const stmt = {
      [INNER]: inner,
      captured,
      bind: (...values: unknown[]) =>
        wrap(inner.bind(...values), { sql: captured.sql, params: values }),
      first: (column?: string) => {
        log.push(captured)
        return column === undefined ? inner.first() : inner.first(column)
      },
      all: run(() => inner.all()),
      run: run(() => inner.run()),
      raw: (opts?: { columnNames?: boolean }) => {
        log.push(captured)
        // biome-ignore lint/suspicious/noExplicitAny: the overloads of raw() differ only in typing
        return inner.raw(opts as any)
      },
    }
    return stmt as unknown as Captured
  }
  const wrapped = {
    prepare: (sql: string) => wrap(db.prepare(sql), { sql, params: [] }),
    batch: (stmts: D1PreparedStatement[]) => {
      const inner = stmts.map((s) => {
        const wrapped = s as Partial<Captured>
        if (wrapped.captured === undefined || wrapped[INNER] === undefined) {
          throw new Error('capturing: a batch statement was not prepared through the captured db')
        }
        return wrapped
      })
      for (const s of inner) log.push(s.captured as CapturedStatement)
      return db.batch(inner.map((s) => s[INNER] as D1PreparedStatement))
    },
    exec: (sql: string) => {
      log.push({ sql, params: [] })
      return db.exec(sql)
    },
    withSession: () => {
      throw new Error('capturing does not support sessions')
    },
  }
  return { db: wrapped as unknown as D1Database, statements: () => [...log] }
}

/** The rows of `EXPLAIN QUERY PLAN` for `s`: each line with its parent's id. */
async function planOf(
  db: D1Database,
  s: CapturedStatement,
): Promise<{ id: number; parent: number; detail: string }[]> {
  const plan = await db
    .prepare(`EXPLAIN QUERY PLAN ${s.sql}`)
    .bind(...s.params)
    .all<{ id: number; parent: number; detail: string }>()
  return plan.results
}

/** The `detail` lines of `EXPLAIN QUERY PLAN` for `s`. */
export async function explain(db: D1Database, s: CapturedStatement): Promise<string[]> {
  return (await planOf(db, s)).map((r) => r.detail)
}

/**
 * Asserts that the plan of `s` reads through index `index`, scans no content table whole and
 * sorts nothing for its ORDER BY. A whole scan shows as `SCAN <table>` or, for a table the
 * statement names with an alias, `SCAN <alias>`; an alias the statement also gives a subquery
 * or a CTE is left out, since its scan may be of that.
 *
 * With `page`, the index and the sort are checked on the lines that select the page only: the
 * lines under a `CORRELATED SCALAR SUBQUERY` run once for each row of the page (a lookup of
 * that row's own rows), and may sort what they find. They still may not scan a content table.
 */
export async function expectIndexed(
  db: D1Database,
  s: CapturedStatement,
  index: string,
  opts: { page?: boolean } = {},
): Promise<void> {
  const plan = await planOf(db, s)
  const detail = `${index}\n${s.sql}\n${plan.map((r) => r.detail).join('\n')}`
  const keywords = /^(?:WHERE|ON|JOIN|LEFT|INNER|CROSS|UNION|ORDER|GROUP|LIMIT)$/i
  const aliases = new Set<string>()
  for (const m of s.sql.matchAll(/\b(?:FROM|JOIN)\s+[cr]_\w+\s+(?:AS\s+)?(\w+)/gi)) {
    if (!keywords.test(m[1] as string)) aliases.add(m[1] as string)
  }
  // Limit: an alias is a name, not a scope. One that the statement also gives a derived table
  // or a CTE (`) x`, `x AS (`) is dropped here whatever it names elsewhere, so a bare scan of a
  // content table that shares such an alias is not caught by this check. Statements the harness
  // checks give each alias one meaning.
  for (const m of s.sql.matchAll(/\)\s+(?:AS\s+)?(\w+)|\b(\w+)\s+AS\s+\(/gi)) {
    aliases.delete((m[1] ?? m[2]) as string)
  }
  // The ids of the lines under a correlated subquery (the plan lists a parent before its lines).
  const perRow = new Set<number>()
  if (opts.page === true) {
    for (const r of plan) {
      if (perRow.has(r.parent) || r.detail.startsWith('CORRELATED SCALAR SUBQUERY')) {
        perRow.add(r.id)
      }
    }
  }
  const pageLines = plan.filter((r) => !perRow.has(r.id)).map((r) => r.detail)
  expect(
    pageLines.some((line) => line.includes(`INDEX ${index}`)),
    detail,
  ).toBe(true)
  for (const line of plan.map((r) => r.detail)) {
    expect(/^SCAN [cr]_\w+$/.test(line), detail).toBe(false)
    const scanned = /^SCAN (\w+)$/.exec(line)?.[1]
    expect(scanned !== undefined && aliases.has(scanned), detail).toBe(false)
  }
  for (const line of pageLines) {
    expect(line.includes('USE TEMP B-TREE FOR ORDER BY'), detail).toBe(false)
  }
}

/** The steps a site is measured at. */
export const SCALE_STEPS = [1_000, 10_000] as const

/**
 * The cursor of the live list at its middle entry when the site has `entries` projects, in the
 * default order (`-created_at`) or by `category`, with the values the seed gives the entry;
 * with `keyless`, without its key, as a cursor too long with it is given.
 */
export function middleCursor(
  entries: number,
  sort: '-created_at' | 'category',
  keyless = false,
): string {
  const i = entries / 2
  if (keyless) return encodeCursor({ sort, id: projectId(i) })
  const key = sort === 'category' ? categoryOf(i) : createdAtOf(i)
  return encodeCursor({ sort, key, id: projectId(i) })
}

/** The first page of 100 entries after the middle entry (`middleCursor`). */
const cursorPath = (entries: number) =>
  `/api/v1/collections/projects?limit=100&count=false&after=${middleCursor(entries, '-created_at')}`
/** `cursorPath`, with the cursor without its key. */
const keylessCursorPath = (entries: number) =>
  `/api/v1/collections/projects?limit=100&count=false&after=${middleCursor(entries, '-created_at', true)}`

const BY_CATEGORY = '/api/v1/collections/projects?sort=category&limit=100&count=false'
/** By `category` (no index): the page after the middle entry. */
const categoryCursorPath = (entries: number) =>
  `${BY_CATEGORY}&after=${middleCursor(entries, 'category')}`
const LAST_STEP = SCALE_STEPS[SCALE_STEPS.length - 1] as number

/** The ids of the 100 oldest projects, for a list of `ids` (the most one may name). */
const HUNDRED_IDS = Array.from({ length: 100 }, (_, i) => projectId(i)).join(',')

/** A request measured at each step. */
export interface ScaleRequest {
  /** Its path at the last step (`SCALE_STEPS`). */
  path: string
  /** Sends it signed in as the owner. */
  auth?: boolean
  /** Its path at a step, for a request that names an entry of the step's seed. */
  at?: (entries: number) => string
}

/** The requests measured at each step, by name. */
export const SCALE_REQUESTS: Record<string, ScaleRequest> = {
  home: { path: '/' },
  'api.first': { path: '/api/v1/collections/projects?limit=100&count=false' },
  'api.vi': { path: '/api/v1/collections/projects?locale=vi&count=false' },
  'api.vi.deep': { path: '/api/v1/collections/projects?locale=vi&offset=40&count=false' },
  'api.vi.published': {
    path: '/api/v1/collections/projects?locale=vi&sort=-published_at&count=false',
  },
  'api.fr': { path: '/api/v1/collections/projects?locale=fr&count=false' },
  'api.cursor': { path: cursorPath(LAST_STEP), at: cursorPath },
  'api.cursor.keyless': { path: keylessCursorPath(LAST_STEP), at: keylessCursorPath },
  // Signed in, so that both read one entry past the page (count=false).
  'api.category': { path: BY_CATEGORY, auth: true },
  'api.category.cursor': {
    path: categoryCursorPath(LAST_STEP),
    at: categoryCursorPath,
    auth: true,
  },
  // Fewer than the 20 featured entries of the first step, so that an entry follows the page at
  // every step and each reads it for hasNext.
  'api.featured': { path: '/api/v1/collections/projects?where[featured]=true&limit=10' },
  'api.offsetCap': {
    path: `/api/v1/collections/projects?limit=100&offset=${ANONYMOUS_MAX_OFFSET}`,
  },
  'api.ids': { path: `/api/v1/collections/projects?ids=${HUNDRED_IDS}` },
  'api.ids.filtered': {
    path: `/api/v1/collections/projects?ids=${HUNDRED_IDS}&where[featured]=false`,
  },
  'admin.list.ids.filtered': {
    path: `/api/v1/collections/projects?locale=*&ids=${HUNDRED_IDS}&where[featured]=false`,
    auth: true,
  },
  'api.ids.draft': {
    path: `/api/v1/collections/projects?version=draft&ids=${HUNDRED_IDS}`,
    auth: true,
  },
  'admin.list.ids': {
    path: `/api/v1/collections/projects?locale=*&ids=${HUNDRED_IDS}`,
    auth: true,
  },
  // One entry of the draft version: without a draft, with one, and its preview, by its slug.
  'item.draft': {
    path: `/api/v1/collections/projects/${projectId(500)}?locale=en&version=draft`,
    auth: true,
  },
  'item.draft.changed': {
    path: `/api/v1/collections/projects/${projectId(7)}?locale=en&version=draft`,
    auth: true,
  },
  'item.preview': { path: '/projects/project-500?preview=1', auth: true },
  'item.preview.changed': { path: '/projects/project-7?preview=1', auth: true },
  'admin.list': { path: '/api/v1/collections/projects?locale=*&count=false', auth: true },
  'admin.dashboard': { path: '/api/v1/admin/dashboard', auth: true },
  'admin.list.total': { path: '/api/v1/collections/projects?locale=*', auth: true },
  'admin.list.unpublished': {
    path: '/api/v1/collections/projects?locale=*&status=unpublished',
    auth: true,
  },
  'admin.list.unpublished.quick': {
    path: '/api/v1/collections/projects?locale=*&status=unpublished&limit=5&count=false',
    auth: true,
  },
  'admin.list.unpublished.created': {
    path: '/api/v1/collections/projects?locale=*&status=unpublished&sort=-created_at',
    auth: true,
  },
  'admin.list.review': {
    path: '/api/v1/collections/projects?locale=*&review=requested',
    auth: true,
  },
  'admin.counts': { path: '/api/v1/collections/projects/counts', auth: true },
  'list.1': { path: '/projects' },
  'list.2': { path: '/projects?page=2' },
  'list.4': { path: '/projects?page=4' },
  'list.cap': { path: `/projects?page=${FREE_LIST_MAX_PAGE}` },
  'list.vi': { path: '/vi/du-an' },
  feed: { path: '/feed.xml' },
}

/** The rows a request may read more at 10,000 entries than at 1,000. */
export const SIZE_SLACK = 10

/**
 * The rows written by a create, a save, a publish and an unpublish of one entry in two locales
 * (`measureWrites`), measured on the schema before the sort indexes (2026-12-05).
 */
export const PREVIOUS_ROWS_WRITTEN = { create: 19, save: 20, publish: 37, unpublish: 32 }

/**
 * The rows a publish may write over `PREVIOUS_ROWS_WRITTEN.publish` with the sort indexes and the
 * counters: 5 for the main and draft rows' sort index entries and the counters a publish moves
 * (`notLive` and `published`, 2 rows of the 5), two copied sort columns per locale row with their
 * index entries, and one index entry per filterable field.
 */
export function rowsWrittenBudget(locales: number, filterable: number): number {
  return 5 + 2 * locales + filterable
}

type Measured = Map<number, Map<string, { status: number; rowsRead: number }>>

let measured: Measured | null = null

const T0 = Date.parse('2026-11-28T00:00:00.000Z')
let clock = T0
const now = () => new Date(++clock).toISOString()

let session: string | null = null

/** A session of an owner in `env.DB`, created on first use. */
async function ownerSession(): Promise<string> {
  if (session !== null) return session
  const db = env.DB
  await new RoleStore(db, now).seedBuiltins()
  const owner = await new UserStore(db, scaleConfig.auth, now).create({
    email: 'owner@example.test',
    roles: ['owner'],
  })
  session = (await new SessionStore(db, scaleConfig.auth, now).create(owner.id)).token
  return session
}

let caches_n = 0

/**
 * Sends one request through a new app (a new edge cache, so nothing is served from it) with
 * counted bindings, waits for its after-response work and returns the response with the D1
 * rows it read and wrote. `db` stands in for `env.DB` when given, and `input` for the site's
 * config.
 */
export async function sendCounted(
  path: string,
  opts: {
    auth?: boolean
    method?: string
    body?: unknown
    db?: D1Database
    input?: NilpressConfigInput
  } = {},
): Promise<{ res: Response; rowsRead: number; rowsWritten: number }> {
  const counted = countedEnv({ ...env, DB: opts.db ?? env.DB })
  try {
    caches_n += 1
    const app = createApp(opts.input ?? scaleInput, {
      now,
      purgeClient: counted.purgeClient,
      cache: await caches.open(`rows-scale-${caches_n}`),
    })
    const headers: Record<string, string> = { origin: SITE }
    if (opts.auth === true) headers.cookie = `${SESSION_COOKIE}=${await ownerSession()}`
    if (opts.body !== undefined) headers['content-type'] = 'application/json'
    counted.reset()
    const ctx = createExecutionContext()
    const res = await app.request(
      `${SITE}${path}`,
      {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body === undefined ? null : JSON.stringify(opts.body),
      },
      counted.env,
      ctx,
    )
    await res.clone().arrayBuffer()
    await waitOnExecutionContext(ctx)
    return { res, rowsRead: counted.rowsRead(), rowsWritten: counted.rowsWritten() }
  } finally {
    vi.restoreAllMocks()
  }
}

/** Seeds `env.DB` at each step and measures every request there. Keeps the result for `rows`. */
export async function measureAll(
  steps: readonly number[],
  requests: Record<string, ScaleRequest>,
): Promise<Measured> {
  const out: Measured = new Map()
  for (const step of steps) {
    await seedScale(env.DB, step)
    const at = new Map<string, { status: number; rowsRead: number }>()
    for (const [name, req] of Object.entries(requests)) {
      const path = req.at?.(step) ?? req.path
      const { res, rowsRead } = await sendCounted(path, { auth: req.auth === true })
      at.set(name, { status: res.status, rowsRead })
    }
    out.set(step, at)
  }
  measured = out
  return out
}

/** The rows request `name` read at `step`, from the last `measureAll`. */
export function rows(step: number, name: string): number {
  const at = measured?.get(step)?.get(name)
  if (at === undefined) throw new Error(`No measurement of "${name}" at ${step} entries`)
  return at.rowsRead
}

const doc = (s: string) => ({
  doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] },
})

let writes_n = 0

/**
 * The rows written in `env.DB` by a create, a save, a publish and an unpublish of one new
 * entry in `en` and `vi`, through the API as the owner. With `unpublish: false` the entry stays
 * published and `unpublish` is `null`.
 */
export async function measureWrites(opts: { unpublish?: boolean } = {}): Promise<{
  create: number
  save: number
  publish: number
  unpublish: number | null
}> {
  writes_n += 1
  const send = async (method: string, path: string, body: unknown) => {
    const out = await sendCounted(`/api/v1/collections/projects${path}`, {
      auth: true,
      method,
      body,
    })
    const text = await out.res.text()
    if (!out.res.ok) throw new Error(`${method} ${path} failed (${out.res.status}): ${text}`)
    return { json: JSON.parse(text) as { id: string; updatedAt: string }, rows: out.rowsWritten }
  }
  const n = writes_n
  const created = await send('POST', '', {
    data: { featured: true, category: CATEGORIES[0], tags: CATEGORIES.slice(1) },
    locales: {
      en: { title: `Measured ${n}`, slug: `measured-${n}`, body: doc('Measured') },
      vi: { title: `Do ${n}`, slug: `do-${n}`, body: doc('Do') },
    },
  })
  const saved = await send('PATCH', `/${created.json.id}`, {
    locales: {
      en: { title: `Measured ${n} again`, body: doc('Measured again') },
      vi: { title: `Do ${n} lai`, body: doc('Do lai') },
    },
    expectedUpdatedAt: created.json.updatedAt,
  })
  const published = await send('POST', `/${created.json.id}/publish`, {
    locales: 'all',
    expectedUpdatedAt: saved.json.updatedAt,
  })
  const unpublished =
    opts.unpublish === false
      ? null
      : await send('POST', `/${created.json.id}/unpublish`, {
          locales: 'all',
          expectedUpdatedAt: published.json.updatedAt,
        })
  return {
    create: created.rows,
    save: saved.rows,
    publish: published.rows,
    unpublish: unpublished?.rows ?? null,
  }
}
