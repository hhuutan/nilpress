import { env } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { counterTablesOf, rebuildCountersSql } from '../src/content/counters'
import { defineCollection, defineConfig, defineSingleton } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { type ResolvedCollection, type ResolvedConfig, resolveConfig } from '../src/content/resolve'
import { decodeField } from '../src/content/rows'
import { countEntries } from '../src/content/summaries'
import { boolean, json, number, richText, slug, text, textarea } from '../src/fields/builders'
import type { FieldDef } from '../src/fields/types'
import { defineForm } from '../src/forms/define'
import * as core from '../src/index'
import { backfillStatements } from '../src/schema/backfill'
import { cleanupStatements } from '../src/schema/cleanup'
import { ddlFor } from '../src/schema/ddl'
import { diffSnapshots, renderMigration } from '../src/schema/diff'
import { allTablesFor, schemaFor } from '../src/schema/model'
import { planRenames, type Renames } from '../src/schema/renames'
import { type SchemaSnapshot, snapshotFor, toSnapshot } from '../src/schema/snapshot'
import previousScale from './fixtures/scale/previous-snapshot.json'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import {
  capturing,
  expectIndexed,
  SCALE_REQUESTS,
  scaleConfig,
  seedScale,
  sendCounted,
} from './helpers/scale'

function snapshotOf(fields: Record<string, FieldDef>) {
  const config = resolveConfig(
    defineConfig({
      site: { url: 'https://example.test', name: 'Test Site' },
      locales: { default: 'en', available: ['en'] },
      collections: [
        defineCollection('projects', {
          drafts: true,
          fields: { title: text({ required: true }), slug: slug({ from: 'title' }), ...fields },
        }),
      ],
    }),
  )
  return toSnapshot(schemaFor(config))
}

const base = toSnapshot(schemaFor(resolveConfig(testConfig)))

function withFields(extra: Record<string, FieldDef>, omit: string[] = []) {
  const fields: Record<string, FieldDef> = {
    title: text({ required: true, localized: true, searchable: true }),
    slug: slug({ localized: true, from: 'title' }),
    featured: boolean(),
    ...extra,
  }
  for (const o of omit) delete fields[o]
  const config = resolveConfig(
    defineConfig({
      site: { url: 'https://example.test', name: 'Test Site' },
      locales: { default: 'en', available: ['en', 'vi'] },
      collections: [defineCollection('projects', { drafts: true, fallback: 'hide', fields })],
    }),
  )
  return toSnapshot(schemaFor(config))
}

describe('toSnapshot', () => {
  it('is deterministic and sorted by table name', () => {
    const specs = schemaFor(resolveConfig(testConfig))
    const a = toSnapshot(specs)
    const b = toSnapshot([...specs].reverse())
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
    expect(a.version).toBe(2)
    const names = a.tables.map((t) => t.name)
    expect(names).toEqual([...names].sort())
  })
})

describe('diffSnapshots', () => {
  it('from null emits every DDL statement and is not destructive', () => {
    const plan = diffSnapshots(null, base)
    expect(plan.statements).toEqual(base.tables.flatMap(ddlFor))
    expect(plan.destructive).toBe(false)
    expect(plan.warnings).toEqual([])
    expect(plan.manual).toEqual([])
  })

  it('returns an empty plan for identical snapshots', () => {
    const plan = diffSnapshots(base, base)
    expect(plan).toEqual({ statements: [], warnings: [], destructive: false, manual: [] })
  })

  it('adds a column on live and draft tables', () => {
    const next = withFields({ subtitle: text() })
    const prev = withFields({})
    const plan = diffSnapshots(prev, next)
    expect(plan.statements).toEqual([
      'ALTER TABLE c_projects ADD COLUMN "subtitle" TEXT',
      'ALTER TABLE c_projects__draft ADD COLUMN "subtitle" TEXT',
    ])
    expect(plan.destructive).toBe(false)
  })

  it('adds the first publish time and the review requester to existing draft tables', () => {
    const DRAFT_ONLY = ['published_at', 'review_requested_by']
    const older = {
      ...base,
      tables: base.tables.map((t) =>
        t.kind === 'table' && t.name.startsWith('c_') && t.name.endsWith('__draft')
          ? { ...t, columns: t.columns.filter((c) => !DRAFT_ONLY.includes(c.name)) }
          : t,
      ),
    }
    const plan = diffSnapshots(older, base)
    expect(plan.statements).toContain(
      'ALTER TABLE c_projects__draft ADD COLUMN "published_at" TEXT',
    )
    expect(plan.statements).toContain(
      'ALTER TABLE c_projects__draft ADD COLUMN "review_requested_by" TEXT',
    )
    expect(plan.statements.every((sql) => /^ALTER TABLE \w+__draft ADD COLUMN /.test(sql))).toBe(
      true,
    )
    expect(plan.destructive).toBe(false)
    expect(plan.manual).toEqual([])
  })

  it('drops a removed column destructively with a warning per table', () => {
    const plan = diffSnapshots(withFields({}), withFields({}, ['featured']))
    expect(plan.statements).toEqual([
      'ALTER TABLE c_projects DROP COLUMN "featured"',
      'ALTER TABLE c_projects__draft DROP COLUMN "featured"',
    ])
    expect(plan.destructive).toBe(true)
    expect(plan.warnings).toHaveLength(2)
    expect(plan.warnings[0]).toContain('featured')
    expect(plan.warnings[0]).toContain('c_projects')
  })

  it('reports a column type change as manual', () => {
    const plan = diffSnapshots(
      snapshotOf({ n: number() }),
      snapshotOf({ n: number({ integer: true }) }),
    )
    expect(plan.statements).toEqual([])
    expect(plan.manual.length).toBeGreaterThan(0)
    expect(plan.manual[0]).toContain('n')
  })

  it('rebuilds the fts table when searchable fields change', () => {
    const prev = withFields({})
    const next = withFields({ summary: text({ searchable: true }) })
    const plan = diffSnapshots(prev, next)
    expect(plan.statements).toContain('DROP TABLE IF EXISTS c_projects_fts')
    expect(
      plan.statements.some((s) => s.startsWith('CREATE VIRTUAL TABLE') && s.includes('summary')),
    ).toBe(true)
    expect(plan.warnings).toContain(
      'full-text index for c_projects_fts must be rebuilt (nilpress reindex)',
    )
    expect(plan.destructive).toBe(false)
    const last = plan.statements.slice(-2)
    expect(last[0]).toBe('DROP TABLE IF EXISTS c_projects_fts')
  })

  it('drops removed tables destructively', () => {
    const plan = diffSnapshots(
      base,
      toSnapshot(base.tables.filter((t) => t.name !== 'c_categories_locales')),
    )
    expect(plan.statements).toEqual(['DROP TABLE IF EXISTS c_categories_locales'])
    expect(plan.destructive).toBe(true)
    expect(plan.warnings[0]).toContain('c_categories_locales')
  })

  it('drops and recreates changed indexes, and drops removed ones', () => {
    const prev = toSnapshot([
      {
        name: 't',
        kind: 'table',
        columns: [
          { name: 'a', type: 'TEXT' },
          { name: 'b', type: 'TEXT' },
        ],
        primaryKey: ['a'],
        indexes: [
          { name: 'ix_t__a', columns: ['a'], unique: false },
          { name: 'ix_t__b', columns: ['b'], unique: false },
        ],
      },
    ])
    const next = toSnapshot([
      {
        name: 't',
        kind: 'table',
        columns: [
          { name: 'a', type: 'TEXT' },
          { name: 'b', type: 'TEXT' },
        ],
        primaryKey: ['a'],
        indexes: [{ name: 'ix_t__a', columns: ['a'], unique: true }],
      },
    ])
    expect(diffSnapshots(prev, next).statements).toEqual([
      'DROP INDEX IF EXISTS ix_t__a',
      'DROP INDEX IF EXISTS ix_t__b',
      'CREATE UNIQUE INDEX IF NOT EXISTS ix_t__a ON t ("a")',
    ])
  })

  it('flags primary key changes as manual', () => {
    const mk = (pk: string[]) =>
      toSnapshot([
        {
          name: 't',
          kind: 'table',
          columns: [
            { name: 'a', type: 'TEXT' },
            { name: 'b', type: 'TEXT' },
          ],
          primaryKey: pk,
          indexes: [],
        },
      ])
    const plan = diffSnapshots(mk(['a']), mk(['a', 'b']))
    expect(plan.statements).toEqual([])
    expect(plan.manual).toHaveLength(1)
  })

  it('flags added NOT NULL columns as manual', () => {
    const mk = (cols: { name: string; type: 'TEXT'; notNull?: boolean }[]) =>
      toSnapshot([{ name: 't', kind: 'table', columns: cols, primaryKey: ['a'], indexes: [] }])
    const plan = diffSnapshots(
      mk([{ name: 'a', type: 'TEXT' }]),
      mk([
        { name: 'a', type: 'TEXT' },
        { name: 'b', type: 'TEXT', notNull: true },
      ]),
    )
    expect(plan.statements).toEqual([])
    expect(plan.manual).toHaveLength(1)
  })

  it('applies the from-null plan and then the add-field plan to D1', async () => {
    const prev = withFields({})
    const next = withFields({ subtitle: text() })
    for (const plan of [diffSnapshots(null, prev), diffSnapshots(prev, next)]) {
      await env.DB.batch(plan.statements.map((s) => env.DB.prepare(s)))
    }
    const info = await env.DB.prepare('PRAGMA table_info(c_projects)').all<{ name: string }>()
    expect(info.results.map((r) => r.name)).toContain('subtitle')
  })
})

describe('diffSnapshots: sort indexes', () => {
  it('the previous snapshot migrates to the sort indexes', () => {
    const plan = diffSnapshots(
      previousScale as Parameters<typeof diffSnapshots>[0],
      snapshotFor(scaleConfig),
    )
    expect(plan.statements).toContain('DROP INDEX IF EXISTS ix_c_projects__created_at')
    expect(plan.statements).toContain(
      'CREATE INDEX IF NOT EXISTS ix_c_projects__created_at_id ON c_projects ("created_at", "id")',
    )
    const created = plan.statements.filter((s) => s.startsWith('CREATE INDEX')).length
    // Seven sort indexes on the live and draft tables of projects and three on categories, the
    // featured field's, and two locale sort copy indexes on each live locale table.
    expect(created).toBe(15)
    expect(plan.warnings).toContain(
      `new indexes on existing tables (${created}): creating one writes about one row per row of its table; on Workers Free (100,000 rows written a day) apply this migration on a day with room`,
    )
    expect(plan.destructive).toBe(false)
  })

  it('a new table with indexes does not warn', () => {
    const plan = diffSnapshots(null, base)
    expect(plan.warnings.filter((w) => w.startsWith('new indexes'))).toEqual([])
  })
})

describe('diffSnapshots: locale sort copies', () => {
  const previous = previousScale as Parameters<typeof diffSnapshots>[0]

  it('adding the copy columns backfills them from the main rows', async () => {
    const db = env.DB
    const prev = diffSnapshots(null, previous as Parameters<typeof diffSnapshots>[1])
    const tables = (previous?.tables ?? []).map((t) => t.name)
    await db.batch(tables.map((t) => db.prepare(`DROP TABLE IF EXISTS ${t}`)))
    await db.batch(prev.statements.map((s) => db.prepare(s)))
    const at = (i: number) => `2026-01-0${i}T00:00:00.000Z`
    await db.batch([
      ...[1, 2, 3].map((i) =>
        db
          .prepare(
            'INSERT INTO c_projects (id, created_at, updated_at, published_at) VALUES (?, ?, ?, ?)',
          )
          .bind(`p${i}`, at(i), at(i), at(i + 3)),
      ),
      ...[
        ['p1', 'en'],
        ['p1', 'vi'],
        ['p2', 'en'],
        ['p3', 'vi'],
      ].map(([id, locale]) =>
        db
          .prepare(
            'INSERT INTO c_projects_locales (entry_id, locale, updated_at, published_at, title) ' +
              "VALUES (?, ?, '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'T')",
          )
          .bind(id, locale),
      ),
    ])

    const plan = diffSnapshots(previous, snapshotFor(scaleConfig))
    const backfill = backfillStatements(
      previous as Parameters<typeof backfillStatements>[0],
      snapshotFor(scaleConfig),
    )
    const update = (main: string) =>
      `UPDATE ${main}_locales SET ` +
      `main__created_at = (SELECT created_at FROM ${main} WHERE id = ${main}_locales.entry_id), ` +
      `main__published_at = (SELECT published_at FROM ${main} WHERE id = ${main}_locales.entry_id)`
    const copies = [update('c_categories'), update('c_projects')]
    expect(backfill.filter((s) => s.startsWith('UPDATE'))).toEqual(copies)
    expect(backfill.slice(0, copies.length)).toEqual(copies)
    // Right after the new tables and columns, before the indexes on those columns exist.
    const at0 = plan.statements.indexOf(copies[0] as string)
    expect(plan.statements.slice(at0, at0 + backfill.length)).toEqual(backfill)
    expect(plan.statements.slice(0, at0).every((s) => /^CREATE TABLE | ADD COLUMN /.test(s))).toBe(
      true,
    )
    for (const table of ['c_categories_locales', 'c_projects_locales']) {
      expect(plan.warnings).toContain(`fills copied columns: writes one row per row of ${table}`)
    }
    for (const s of plan.statements) await db.prepare(s).run()

    const bad = await db
      .prepare(
        'SELECT COUNT(*) AS n FROM c_projects_locales l JOIN c_projects m ON m.id = l.entry_id ' +
          'WHERE l.main__created_at IS NOT m.created_at OR l.main__published_at IS NOT m.published_at',
      )
      .first<{ n: number }>()
    expect(bad?.n).toBe(0)
    const copied = await db
      .prepare(
        'SELECT entry_id, locale, main__created_at AS c, main__published_at AS p ' +
          'FROM c_projects_locales ORDER BY entry_id, locale',
      )
      .all()
    expect(copied.results).toEqual([
      { entry_id: 'p1', locale: 'en', c: at(1), p: at(4) },
      { entry_id: 'p1', locale: 'vi', c: at(1), p: at(4) },
      { entry_id: 'p2', locale: 'en', c: at(2), p: at(5) },
      { entry_id: 'p3', locale: 'vi', c: at(3), p: at(6) },
    ])
  })

  it('backfills nothing for a new table, or for one that has the copies already', () => {
    const next = snapshotFor(scaleConfig)
    expect(backfillStatements(null, next)).toEqual([])
    expect(backfillStatements(next, next)).toEqual([])
    expect(diffSnapshots(next, next).statements).toEqual([])
  })
})

describe('collection counters across migrations', () => {
  const site = (
    collections: Record<string, Partial<Parameters<typeof defineCollection>[1]>>,
  ): ResolvedConfig =>
    resolveConfig(
      defineConfig({
        site: { url: 'https://example.test', name: 'Test Site' },
        locales: { default: 'en', available: ['en', 'vi'] },
        collections: Object.entries(collections).map(([name, c]) =>
          defineCollection(name, { drafts: true, fields: { title: text() }, ...c }),
        ),
      }),
    )
  const localized = { fields: { title: text({ localized: true }) } }
  const run = async (statements: string[]) => {
    if (statements.length > 0) await env.DB.batch(statements.map((s) => env.DB.prepare(s)))
  }
  /** Drops what a test's migrations leave behind, then creates the tables of `cfg`, empty. */
  const start = async (cfg: ResolvedConfig, others: ResolvedConfig[]) => {
    for (const c of [cfg, ...others]) {
      await run(allTablesFor(c).map((t) => `DROP TABLE IF EXISTS ${t.name}`))
    }
    await resetContent(env.DB, cfg)
  }
  const migrate = async (
    from: ResolvedConfig,
    to: ResolvedConfig,
    cleanup: string[] = [],
    declared: Renames = {},
  ) => {
    const renames = planRenames(declared, snapshotFor(from), snapshotFor(to))
    expect(renames.problems).toEqual([])
    const diff = diffSnapshots(snapshotFor(from), snapshotFor(to), { renames })
    await run([...cleanup, ...renames.statements, ...diff.statements])
    return diff
  }
  const counters = async (collection: string) => {
    const { results } = await env.DB.prepare(
      'SELECT key, n FROM np_counters WHERE collection = ? AND n != 0 ORDER BY key',
    )
      .bind(collection)
      .all<{ key: string; n: number }>()
    return Object.fromEntries(results.map((r) => [r.key, r.n]))
  }
  const at = { host: 'example.test', now: '2026-11-28T09:00:00.000Z' }

  /** One published entry in `en` and one draft in `vi`, without localized fields in `data`. */
  const seed = async (cfg: ResolvedConfig, name: string) => {
    const repo = new ContentRepo(env.DB, cfg)
    const isLocalized = (cfg.collections.get(name)?.localizedFields.length ?? 0) > 0
    const input = (locale: string, title: string) =>
      isLocalized
        ? { locales: { [locale]: { title } } }
        : { data: { title }, locales: { [locale]: {} } }
    const live = await repo.create(name, input('en', 'Live'), null)
    await repo.publish(name, live.id, 'all', null)
    await repo.create(name, input('vi', 'Draft'), null)
  }

  it('the counters table is backfilled for existing collections, and follows renames and removals', async () => {
    const before = site({ articles: localized, notes: {} })
    const renamed = site({ posts: localized, notes: {} })
    await start(before, [renamed])
    await seed(before, 'articles')
    await seed(before, 'notes')
    const articles = { 'locale:en': 1, 'locale:vi': 1, notLive: 1, published: 1, total: 2 }
    const notes = { notLive: 1, published: 1, total: 2 }

    // A database from before the counters: neither table exists.
    await run(['DROP TABLE np_counters', 'DROP TABLE np_counter_recounts'])
    const full = snapshotFor(before)
    const old = { ...full, tables: full.tables.filter((x) => !x.name.startsWith('np_counter')) }
    const plan = diffSnapshots(old, full)
    const created = plan.statements.findIndex((s) => s.includes('TABLE IF NOT EXISTS np_counters '))
    const filled = plan.statements.findIndex((s) => s.startsWith('INSERT INTO np_counters'))
    expect(created).toBeGreaterThanOrEqual(0)
    expect(filled).toBeGreaterThan(created)
    expect(plan.warnings).toEqual([])
    await run(plan.statements)
    expect(await counters('articles')).toEqual(articles)
    expect(await counters('notes')).toEqual(notes)
    // Nothing to fill once the table exists.
    expect(backfillStatements(full, full)).toEqual([])

    const target = { type: 'collection', name: 'articles', table: 'c_articles' } as const
    const rename = cleanupStatements('renamed', { ...target, to: 'posts' }, at)
    // A recount in progress, two entries in, goes on under the new name.
    await run([
      "INSERT INTO np_counters VALUES ('articles', '~total', 2)",
      "INSERT INTO np_counter_recounts VALUES ('articles', 'zz')",
    ])
    await migrate(before, renamed, rename, { collections: { articles: 'posts' } })
    expect((await env.DB.prepare('SELECT * FROM np_counter_recounts').all()).results).toEqual([
      { collection: 'posts', cursor: 'zz' },
    ])
    expect((await counters('posts'))['~total']).toBe(2)
    await run(["DELETE FROM np_counters WHERE key = '~total'", 'DELETE FROM np_counter_recounts'])
    expect(await counters('articles')).toEqual({})
    expect(await counters('posts')).toEqual(articles)

    const kept = site({ notes: {} })
    await run(["INSERT INTO np_counter_recounts VALUES ('posts', 'a'), ('notes', 'a')"])
    const gone = { type: 'collection', name: 'posts', table: 'c_posts' } as const
    await migrate(renamed, kept, cleanupStatements('removed', gone, at))
    const rows = async (table: string) =>
      (await env.DB.prepare(`SELECT DISTINCT collection FROM ${table}`).all()).results
    // `site`, the built-in settings singleton, is filled too, and never read.
    expect(await rows('np_counters')).toEqual([{ collection: 'notes' }, { collection: 'site' }])
    expect(await rows('np_counter_recounts')).toEqual([{ collection: 'notes' }])
    expect(await counters('notes')).toEqual(notes)
  })

  it('the counters are rebuilt when a singleton becomes a collection, and back', async () => {
    const fields = { title: text({ localized: true }) }
    const kept = { site: { url: 'https://example.test', name: 'Test Site' } }
    const locales = { default: 'en', available: ['en', 'vi'] }
    const single = resolveConfig(
      defineConfig({
        ...kept,
        locales,
        singletons: [defineSingleton('about', { drafts: true, fields })],
      }),
    )
    const listed = site({ about: { fields } })
    await start(single, [listed])
    await new ContentRepo(env.DB, single).update(
      'about',
      '_',
      { locales: { en: { title: 'About' } } },
      null,
    )
    expect(await counters('about')).toEqual({})
    await migrate(single, listed)
    const counts = { 'locale:en': 1, notLive: 1, total: 1 }
    expect(await counters('about')).toEqual(counts)
    await run(["UPDATE np_counters SET n = 9 WHERE collection = 'about'"])
    await migrate(listed, single)
    expect(await counters('about')).toEqual(counts)
  })

  it('a migration that creates the counters table does not touch it in its cleanup', () => {
    const target = { type: 'collection', name: 'articles', table: 'c_articles' } as const
    const opts = { ...at, counters: false }
    for (const out of [
      cleanupStatements('removed', target, opts),
      cleanupStatements('renamed', { ...target, to: 'posts' }, opts),
    ]) {
      expect(out.join('\n')).not.toContain('np_counter')
    }
  })

  it('the counters are rebuilt when a collection gains or loses its drafts', async () => {
    const drafts = site({ articles: localized })
    const live = site({ articles: { ...localized, drafts: false } })
    await start(drafts, [live])
    await seed(drafts, 'articles')
    await migrate(drafts, live)
    // The entry that was only a draft is gone with its tables.
    expect(await counters('articles')).toEqual({ 'locale:en': 1, published: 1, total: 1 })
    await migrate(live, drafts)
    expect(await counters('articles')).toEqual({ 'locale:en': 1, published: 1, total: 1 })
  })

  it('the counters are rebuilt when a collection gets its first localized field', async () => {
    const shared = site({ articles: {} })
    const added = site({
      articles: { fields: { title: text(), intro: text({ localized: true }) } },
    })
    const moved = site({ articles: localized })
    const expected = { 'locale:en': 1, 'locale:vi': 1, notLive: 1, published: 1, total: 2 }
    for (const next of [added, moved]) {
      await start(shared, [next])
      await seed(shared, 'articles')
      expect(await counters('articles')).toEqual({ notLive: 1, published: 1, total: 2 })
      await migrate(shared, next)
      expect(await counters('articles')).toEqual(expected)
    }
  })

  it('a rebuild has no parameters and stays within the compound SELECT limit', () => {
    const col = scaleConfig.collections.get('projects') as ResolvedCollection
    for (const sql of rebuildCountersSql(counterTablesOf(col))) {
      expect(sql).not.toContain('?')
      expect(sql.split(' UNION ').length).toBeLessThanOrEqual(5)
    }
  })
})

describe('an existing site migrates with its data', () => {
  const db = env.DB
  const previous = previousScale as SchemaSnapshot
  const ENTRIES = 1_000
  /** The seed's published entries and its 10 drafts never published. */
  const SEEDED = { total: 1_010, notLive: 40, inReview: 5, published: 970 }
  /** Published entries of the seed without a draft. */
  const SAVED = 'p00000000900'
  const REMOVED = 'p00000000901'
  const OFFLINE = 'p00000000902'
  const EDITED = 'p00000000801'
  const HALF = 'p00000000800'
  /** Entry ids the seed does not use. */
  const GONE = 'g00000000000'
  const [NEW, NEW_DRAFT] = ['w00000000000', 'w00000000001']
  const AT = '2026-12-01T00:00:00.000Z'

  /**
   * `env.DB` at the previous schema, holding `ENTRIES` published projects. Every other one was
   * first published a day after its creation, so the two copied dates differ.
   */
  async function previousSite(): Promise<void> {
    const names = new Set(
      [...previous.tables, ...snapshotFor(scaleConfig).tables].map((t) => t.name),
    )
    await db.batch([...names].map((name) => db.prepare(`DROP TABLE IF EXISTS ${name}`)))
    await db.batch(previous.tables.flatMap(ddlFor).map((sql) => db.prepare(sql)))
    await seedScale(db, ENTRIES, { createSchema: false, finish: false })
    const { meta } = await db
      .prepare(
        "UPDATE c_projects SET published_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+1 day') " +
          'WHERE CAST(substr(id, 2) AS INTEGER) % 2 = 1',
      )
      .run()
    expect(meta.changes).toBe(ENTRIES / 2)
  }

  /**
   * Runs the migration to the current schema. Its statements run one by one to count the rows
   * each writes; wrangler sends the whole file at once.
   */
  async function migrate(): Promise<{ rowsWritten: number; newIndexes: number }> {
    const { statements, manual, destructive } = diffSnapshots(previous, snapshotFor(scaleConfig))
    expect({ manual, destructive }).toEqual({ manual: [], destructive: false })
    let rowsWritten = 0
    for (const sql of statements) rowsWritten += (await db.prepare(sql).run()).meta.rows_written
    return {
      rowsWritten,
      newIndexes: statements.filter((s) => s.startsWith('CREATE INDEX')).length,
    }
  }

  let clock = Date.parse('2026-12-02T00:00:00.000Z')
  const repo = new ContentRepo(db, scaleConfig, {
    now: () => {
      clock += 1_000
      return new Date(clock).toISOString()
    },
  })
  /** The counts of the entries themselves, which the counters must equal. */
  const exact = (collection: string) =>
    countEntries(
      {
        db,
        locales: scaleConfig.locales,
        collection: (name) => scaleConfig.collections.get(name) as ResolvedCollection,
      },
      collection,
    )
  /** The live locale rows whose copies differ from their entry's live main row. */
  const staleCopies = async (table = 'c_projects') => {
    const { results } = await db
      .prepare(
        `SELECT l.entry_id AS id, l.locale FROM ${table}_locales l JOIN ${table} m ` +
          'ON m.id = l.entry_id WHERE l.main__created_at IS NOT m.created_at ' +
          'OR l.main__published_at IS NOT m.published_at ORDER BY 1, 2',
      )
      .all<{ id: string; locale: string }>()
    return results.map((r) => `${r.id} ${r.locale}`)
  }
  /** What the admin's list of unpublished entries shows, all on one page. */
  const unpublished = async () => {
    const { items, total } = await repo.listSummaries('projects', {
      status: 'unpublished',
      limit: 100,
    })
    return { ids: items.map((i) => i.id), total }
  }
  const draftLocaleRow = (id: string, locale: string) =>
    db
      .prepare(
        'INSERT INTO c_projects_locales__draft (entry_id, locale, updated_at, title, slug) ' +
          'VALUES (?, ?, ?, ?, ?)',
      )
      .bind(id, locale, AT, `Draft of ${id}`, `draft-${id}-${locale}`)

  /**
   * An earlier version let an unpublish and a racing discard or publish both succeed, which left
   * a draft locale row without its draft main row: beside a live entry (`HALF`), or without any
   * main row (`GONE`).
   */
  const leftByRaces = () => db.batch([draftLocaleRow(HALF, 'vi'), draftLocaleRow(GONE, 'vi')])

  it('a database at the previous schema with 1,000 entries migrates: copies and counters exact, reads through the new indexes', async () => {
    await previousSite()
    await leftByRaces()
    const { rowsWritten, newIndexes } = await migrate()
    expect(rowsWritten).toBeLessThanOrEqual(1_000 * (newIndexes + 2) + 200)
    // docs/scaling.md gives the number measured: 7,383.
    expect(rowsWritten).toBeGreaterThan(7_300)
    expect(rowsWritten).toBeLessThan(7_450)

    for (const collection of ['projects', 'categories']) {
      expect(await repo.counts(collection), collection).toEqual(await exact(collection))
      expect(await staleCopies(`c_${collection}`), collection).toEqual([])
    }
    // The half-drafted entry counts as not live and as having `vi`; the one without a main row
    // is no entry.
    expect(await repo.counts('projects')).toEqual({
      ...SEEDED,
      notLive: SEEDED.notLive + 1,
      published: SEEDED.published - 1,
      missing: { en: 0, vi: SEEDED.total - 51, fr: SEEDED.total },
    })

    const created = 'ix_c_projects_locales__locale_main__created_at_entry_id'
    const reads: [string, string][] = [
      ['api.first', created],
      ['api.vi', created],
      ['api.featured', 'ix_c_projects__featured_created_at_id'],
    ]
    for (const [name, index] of reads) {
      const captured = capturing(db)
      const { res } = await sendCounted(SCALE_REQUESTS[name]?.path ?? '', { db: captured.db })
      expect(res.status, name).toBe(200)
      const pages = captured.statements().filter((s) => /LIMIT \? OFFSET \?/.test(s.sql))
      expect(pages.length, name).toBeGreaterThan(0)
      for (const page of pages) await expectIndexed(db, page, index)
    }
  })

  /**
   * The unpublished list follows the draft main rows, so it misses the half-drafted entry that
   * its total counts, until a write of the entry adds the row or removes the leftover.
   */
  it('an entry left with a draft locale row alone is missing from the unpublished list until its next save', async () => {
    await previousSite()
    await leftByRaces()
    await migrate()
    const before = await unpublished()
    expect(before.ids).toHaveLength(SEEDED.notLive)
    expect(before.ids).not.toContain(HALF)
    expect(before.ids).not.toContain(GONE)
    expect(before.total).toBe(SEEDED.notLive + 1)

    await repo.update('projects', HALF, { locales: { vi: { title: 'Again' } } }, null)
    const after = await unpublished()
    expect(after.ids).toHaveLength(SEEDED.notLive + 1)
    expect(after.ids).toContain(HALF)
    expect(after.total).toBe(SEEDED.notLive + 1)
    expect(await repo.counts('projects')).toEqual(await exact('projects'))
    expect(await repo.getDocument('projects', GONE)).toBeNull()
  })

  /** The writes of a Worker of the previous version, as it sends them: a batch for each action. */
  const oldWorker = {
    /** A save: the draft main row and the draft `en` row, over whatever the entry has. */
    save: (id: string) =>
      db.batch([
        db
          .prepare(
            'INSERT INTO c_projects__draft (id, created_at, updated_at, published_at) ' +
              'VALUES (?1, COALESCE((SELECT created_at FROM c_projects WHERE id = ?1), ?2), ?2, ' +
              '(SELECT published_at FROM c_projects WHERE id = ?1)) ' +
              'ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at',
          )
          .bind(id, AT),
        draftLocaleRow(id, 'en'),
      ]),
    /** A publish of `en`: the drafts replace the live rows, without the copied columns. */
    publish: (id: string) =>
      db.batch([
        db
          .prepare(
            'INSERT INTO c_projects (id, created_at, updated_at, published_at) ' +
              'SELECT id, created_at, ?2, COALESCE(published_at, ?2) FROM c_projects__draft ' +
              'WHERE id = ?1 ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at, ' +
              'published_at = excluded.published_at',
          )
          .bind(id, AT),
        db.prepare('DELETE FROM c_projects__draft WHERE id = ?').bind(id),
        db
          .prepare(
            'INSERT INTO c_projects_locales (entry_id, locale, updated_at, title, slug, ' +
              'published_at) SELECT entry_id, locale, ?2, title, slug, ?2 ' +
              'FROM c_projects_locales__draft WHERE entry_id = ?1 ' +
              'ON CONFLICT (entry_id, locale) DO UPDATE SET updated_at = excluded.updated_at, ' +
              'title = excluded.title, slug = excluded.slug, published_at = excluded.published_at',
          )
          .bind(id, AT),
        db.prepare('DELETE FROM c_projects_locales__draft WHERE entry_id = ?').bind(id),
      ]),
    /**
     * An unpublish of an entry without a draft: it names every column it read of the live `en`
     * row (`SELECT *`) but `published_at` when it copies the row into the draft table.
     */
    unpublish: async (id: string) => {
      const row = await db
        .prepare("SELECT * FROM c_projects_locales WHERE entry_id = ? AND locale = 'en'")
        .bind(id)
        .first<Record<string, string | null>>()
      const { published_at: _, ...copied } = row ?? {}
      const columns = Object.keys(copied)
      await db.batch([
        db
          .prepare(
            'INSERT INTO c_projects__draft (id, created_at, updated_at, published_at) ' +
              'SELECT id, created_at, ?2, published_at FROM c_projects WHERE id = ?1',
          )
          .bind(id, AT),
        db
          .prepare(
            `INSERT INTO c_projects_locales__draft (${columns.join(', ')}) ` +
              `VALUES (${columns.map(() => '?').join(', ')})`,
          )
          .bind(...Object.values(copied)),
        db.prepare('DELETE FROM c_projects_locales WHERE entry_id = ?').bind(id),
        db.prepare('DELETE FROM c_projects WHERE id = ?').bind(id),
      ])
    },
    delete: (id: string) =>
      db.batch([
        db.prepare('DELETE FROM c_projects WHERE id = ?').bind(id),
        db.prepare('DELETE FROM c_projects_locales WHERE entry_id = ?').bind(id),
      ]),
  }

  /** The ids of the live `en` list, newest first, read page after page by cursor. */
  async function walk(): Promise<string[]> {
    const ids: string[] = []
    let after: string | undefined
    do {
      const page = await repo.list('projects', {
        locale: 'en',
        version: 'live',
        limit: 100,
        ...(after === undefined ? {} : { after }),
      })
      ids.push(...page.items.map((i) => i.id))
      after = page.next ?? undefined
    } while (after !== undefined)
    return ids
  }

  it('writes of the previous version between the migration and the deploy leave the counters and copies behind, and a recount and an update repair them', async () => {
    await previousSite()
    await migrate()
    const counted = await repo.counts('projects')

    await oldWorker.save(NEW)
    await oldWorker.publish(NEW)
    await oldWorker.save(NEW_DRAFT)
    await oldWorker.save(SAVED)
    await oldWorker.save(EDITED)
    await oldWorker.publish(EDITED)
    await oldWorker.delete(REMOVED)
    // The draft table has no copied columns: the unpublish fails as a whole.
    await expect(oldWorker.unpublish(OFFLINE)).rejects.toThrow(
      'c_projects_locales__draft has no column named main__created_at',
    )
    expect((await repo.getDocument('projects', OFFLINE))?.status).toEqual({ en: 'published' })

    // An entry that was live already keeps its copies, and they stay right: the
    // previous version leaves copies missing, never wrong, which the repair below relies on.
    const edited = await repo.getDocument('projects', EDITED)
    expect(edited?.locales.en?.title).toBe(`Draft of ${EDITED}`)
    expect(edited?.publishedAt).not.toBe(edited?.createdAt)

    // The counters did not move. The new entry has no copies: the newest, listed last.
    expect(await repo.counts('projects')).toEqual(counted)
    const now = await exact('projects')
    expect(now).toMatchObject({ total: 1_011, notLive: 42, published: 969 })
    expect(await staleCopies()).toEqual([`${NEW} en`])
    const ids = await walk()
    expect(ids).toHaveLength(ENTRIES)
    expect(new Set(ids).size).toBe(ENTRIES)
    expect(ids.at(-1)).toBe(NEW)

    // The new version writes those entries as any other; the counters stay as far off.
    await repo.publish('projects', SAVED, 'all', null)
    await repo.unpublish('projects', OFFLINE, 'all', null)
    await repo.delete('projects', NEW_DRAFT, null)
    expect((await exact('projects')).total - (await repo.counts('projects')).total).toBe(1)
    // A save keeps the live rows as they are; the publish after it fills the copies in.
    await repo.update('projects', NEW, { locales: { en: { title: 'New' } } }, null)
    expect(await staleCopies()).toEqual([`${NEW} en`])
    await repo.publish('projects', NEW, 'all', null)
    expect(await staleCopies()).toEqual([])
    expect((await walk())[0]).toBe(NEW)

    // Without a publish: the migration's UPDATE again, for the rows without copies only.
    await oldWorker.save(NEW_DRAFT)
    await oldWorker.publish(NEW_DRAFT)
    expect(await staleCopies()).toEqual([`${NEW_DRAFT} en`])
    const fill = diffSnapshots(previous, snapshotFor(scaleConfig)).statements.find((s) =>
      s.startsWith('UPDATE c_projects_locales '),
    )
    const { meta } = await db.prepare(`${fill} WHERE main__published_at IS NULL`).run()
    expect(meta.changes).toBe(1)
    expect(await staleCopies()).toEqual([])

    let cursor: string | null = null
    do cursor = (await repo.recountBatch('projects', cursor, { limit: 500 })).cursor
    while (cursor !== null)
    expect(await repo.counts('projects')).toEqual(await exact('projects'))
  })
})

describe('renderMigration', () => {
  it('renders header, warnings, manual notes and statements', () => {
    const out = renderMigration(
      { statements: ['A', 'B'], warnings: ['w1'], destructive: true, manual: ['m1'] },
      'add things',
    )
    expect(out).toBe(
      '-- add things\n-- nilpress: destructive\n-- WARNING: w1\n-- MANUAL: m1\n\nA;\nB;\n',
    )
  })

  it('renders only the header for an empty plan', () => {
    expect(
      renderMigration({ statements: [], warnings: [], destructive: false, manual: [] }, 't'),
    ).toBe('-- t\n')
  })
})

/** The full snapshot (system, content and form tables) of a site with one `articles` collection. */
function siteSnapshot(fields: Record<string, FieldDef>, opts: { forms?: boolean } = {}) {
  return snapshotFor(
    resolveConfig(
      defineConfig({
        site: { url: 'https://example.test', name: 'Test Site' },
        locales: { default: 'en', available: ['en', 'vi'] },
        collections: [
          defineCollection('articles', {
            drafts: true,
            fields: { title: text({ required: true, localized: true }), ...fields },
          }),
        ],
        forms: opts.forms
          ? [
              defineForm('quote-request', {
                fields: { name: text({ required: true }) },
                statuses: { new: 'New' },
              }),
            ]
          : [],
      }),
    ),
  )
}

describe('snapshotFor', () => {
  it('is a version-2 snapshot of every table with the collection and form maps', () => {
    const config = resolveConfig(
      defineConfig({
        site: { url: 'https://example.test', name: 'Test Site' },
        locales: { default: 'en', available: ['en', 'vi'] },
        collections: [
          defineCollection('articles', {
            fields: {
              title: text({ required: true, localized: true }),
              body: richText(),
              meta: json(),
            },
          }),
        ],
        forms: [
          defineForm('quote-request', {
            fields: { name: text({ required: true }) },
            statuses: { new: 'New' },
          }),
        ],
      }),
    )
    const snap = snapshotFor(config)
    expect(snap.version).toBe(2)
    expect(snap.tables).toEqual(toSnapshot(allTablesFor(config)).tables)
    expect(snap.collections.articles).toEqual({
      table: 'c_articles',
      fields: {
        title: { kind: 'text', localized: true },
        body: { kind: 'richText', localized: false },
        meta: { kind: 'json', localized: false },
      },
    })
    // Every collection, the built-in site settings included, sorted by name.
    expect(Object.keys(snap.collections)).toEqual([...config.collections.keys()].sort())
    expect(snap.forms).toEqual({ 'quote-request': { table: 'f_quote_request' } })
    expect(JSON.stringify(snapshotFor(config))).toBe(JSON.stringify(snap))
  })

  it('is exported from the package', () => {
    expect(core.snapshotFor).toBe(snapshotFor)
  })
})

describe('diffSnapshots: field kinds and full-text tables', () => {
  it('kind change to JSON is manual', () => {
    const plan = diffSnapshots(
      siteSnapshot({ intro: textarea() }),
      siteSnapshot({ intro: richText() }),
    )
    expect(plan.manual).toHaveLength(1)
    expect(plan.manual[0]).toContain('articles.intro')
    expect(plan.manual[0]).toContain('textarea')
    expect(plan.manual[0]).toContain('richText')
    // The automatic part of the change is still planned.
    expect(plan.statements).toContain('ALTER TABLE c_articles ADD COLUMN "intro__html" TEXT')
  })

  it('kind change out of JSON is manual, a change between plain kinds is not', () => {
    expect(
      diffSnapshots(siteSnapshot({ data: json() }), siteSnapshot({ data: text() })).manual,
    ).toHaveLength(1)
    const plain = diffSnapshots(
      siteSnapshot({ intro: text() }),
      siteSnapshot({ intro: textarea() }),
    )
    expect(plain).toEqual({ statements: [], warnings: [], destructive: false, manual: [] })
  })

  it('new FTS table warns to reindex', () => {
    const plan = diffSnapshots(
      siteSnapshot({ intro: text() }),
      siteSnapshot({ intro: text({ searchable: true }) }),
    )
    expect(
      plan.statements.some((s) =>
        s.startsWith('CREATE VIRTUAL TABLE IF NOT EXISTS c_articles_fts'),
      ),
    ).toBe(true)
    expect(plan.warnings).toHaveLength(1)
    expect(plan.warnings[0]).toContain('run `nilpress reindex --collection articles`')
    expect(plan.destructive).toBe(false)
  })

  it('a new collection with a full-text table does not warn', () => {
    const plan = diffSnapshots(null, siteSnapshot({ intro: text({ searchable: true }) }))
    expect(plan.warnings).toEqual([])
  })

  it('FTS drop is not destructive', () => {
    const plan = diffSnapshots(
      siteSnapshot({ intro: text({ searchable: true }) }),
      siteSnapshot({ intro: text() }),
    )
    expect(plan.statements).toEqual(['DROP TABLE IF EXISTS c_articles_fts'])
    expect(plan.destructive).toBe(false)
    expect(plan.warnings).toEqual([])
  })

  it('reads a version-1 snapshot', () => {
    const next = siteSnapshot({ intro: richText() }, { forms: true })
    const v1 = {
      version: 1 as const,
      tables: siteSnapshot({ intro: textarea() }, { forms: true }).tables,
    }
    const plan = diffSnapshots(v1, next)
    // Kind checks are skipped: the old snapshot has no field kinds.
    expect(plan).toEqual({
      statements: [
        'ALTER TABLE c_articles ADD COLUMN "intro__html" TEXT',
        'ALTER TABLE c_articles__draft ADD COLUMN "intro__html" TEXT',
      ],
      warnings: [],
      destructive: false,
      manual: [],
    })
    expect(diffSnapshots({ version: 1, tables: next.tables }, next).statements).toEqual([])
  })
})

describe('decodeField', () => {
  it('decodeField tolerates invalid JSON', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(decodeField('meta', json(), { meta: '{' })).toBeNull()
      expect(warn).toHaveBeenCalledWith('Field "meta" holds invalid JSON; read as null')
      // Without generated HTML (a column left over from a kind change) the doc is parsed now.
      expect(decodeField('body', richText(), { body: '{', body__html: null })).toBeNull()
      // With it, the doc is parsed when read: a bad one reads as null, the HTML stays.
      warn.mockClear()
      const body = decodeField('body', richText(), { body: '{', body__html: '<p>x</p>' })
      expect(warn).not.toHaveBeenCalled()
      expect(body).toEqual({ doc: null, html: '<p>x</p>' })
      expect(warn).toHaveBeenCalledWith('Field "body" holds invalid JSON; read as null')
      expect(decodeField('meta', json(), { meta: '{"a":1}' })).toEqual({ a: 1 })
    } finally {
      warn.mockRestore()
    }
  })

  it('parses a rich text doc only when it is read', () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [] }] }
    const parse = vi.spyOn(JSON, 'parse')
    try {
      const body = decodeField('body', richText(), {
        body: JSON.stringify(doc),
        body__html: '<p></p>',
      }) as { doc: unknown; html: string }
      expect(body.html).toBe('<p></p>')
      expect(parse).not.toHaveBeenCalled()
      expect(body.doc).toEqual(doc)
      expect(body.doc).toBe(body.doc)
      expect(parse).toHaveBeenCalledTimes(1)
      // Copies and JSON carry the doc, in the stored order of the keys.
      expect(JSON.stringify(body)).toBe(`{"doc":${JSON.stringify(doc)},"html":"<p></p>"}`)
      expect({ ...body }).toEqual({ doc, html: '<p></p>' })
    } finally {
      parse.mockRestore()
    }
  })
})
