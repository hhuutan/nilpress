import { env } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { defineCollection, defineConfig } from '../src/content/define'
import { resolveConfig } from '../src/content/resolve'
import { decodeField } from '../src/content/rows'
import { boolean, json, number, richText, slug, text, textarea } from '../src/fields/builders'
import type { FieldDef } from '../src/fields/types'
import { defineForm } from '../src/forms/define'
import * as core from '../src/index'
import { ddlFor } from '../src/schema/ddl'
import { diffSnapshots, renderMigration } from '../src/schema/diff'
import { allTablesFor, schemaFor } from '../src/schema/model'
import { snapshotFor, toSnapshot } from '../src/schema/snapshot'
import { testConfig } from './helpers/fixture'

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
