import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/content/resolve'
import { ddlFor } from '../src/schema/ddl'
import { schemaFor } from '../src/schema/model'
import { applySchema } from './helpers/db'
import { testConfig } from './helpers/fixture'

const config = resolveConfig(testConfig)
const specs = schemaFor(config)
const byName = (name: string) => {
  const spec = specs.find((s) => s.name === name)
  if (!spec) throw new Error(`missing table ${name}`)
  return spec
}
const cols = (name: string) => {
  const spec = byName(name)
  return spec.kind === 'table' ? spec.columns.map((c) => c.name) : spec.columns
}

describe('schemaFor', () => {
  it('lists tables in a stable order', () => {
    expect(specs.map((t) => t.name)).toEqual([
      'c_categories',
      'c_categories_locales',
      'c_contact_info',
      'c_contact_info_locales',
      'c_contact_info__draft',
      'c_contact_info_locales__draft',
      'c_projects',
      'c_projects_locales',
      'c_projects__draft',
      'c_projects_locales__draft',
      'r_projects__tags',
      'r_projects__tags__draft',
      'c_projects_fts',
      'c_site',
      'c_site_locales',
      'c_site__draft',
      'c_site_locales__draft',
    ])
  })

  it('derives main and locale columns', () => {
    expect(cols('c_projects')).toEqual([
      'id',
      'created_at',
      'updated_at',
      'created_by',
      'updated_by',
      'published_at',
      'featured',
      'category',
      'cover',
    ])
    expect(cols('c_projects_locales')).toEqual([
      'entry_id',
      'locale',
      'updated_at',
      'published_at',
      'title',
      'slug',
      'body',
      'body__html',
      'seo',
    ])
    expect(cols('c_projects__draft')).toEqual([
      'id',
      'created_at',
      'updated_at',
      'created_by',
      'updated_by',
      'published_at',
      'review_requested_at',
      'review_requested_by',
      'featured',
      'category',
      'cover',
    ])
    expect(cols('c_projects_locales__draft')).not.toContain('published_at')
    expect(cols('r_projects__tags')).toEqual(['entry_id', 'target_id', 'position'])
  })

  it('maps types and keys', () => {
    const main = byName('c_projects')
    if (main.kind !== 'table') throw new Error('expected table')
    expect(main.columns.find((c) => c.name === 'featured')?.type).toBe('INTEGER')
    expect(main.columns.find((c) => c.name === 'id')?.notNull).toBe(true)
    expect(main.primaryKey).toEqual(['id'])
    expect(main.indexes).toEqual([
      { name: 'ix_c_projects__created_at', columns: ['created_at'], unique: false },
      { name: 'ix_c_projects__published_at', columns: ['published_at'], unique: false },
    ])
    const draftMain = byName('c_projects__draft')
    if (draftMain.kind !== 'table') throw new Error('expected table')
    expect(draftMain.indexes.map((i) => i.name)).toEqual(['ix_c_projects__draft__created_at'])
    // A singleton's one row needs no published_at index.
    const single = byName('c_contact_info')
    if (single.kind !== 'table') throw new Error('expected table')
    expect(single.indexes.map((i) => i.name)).toEqual(['ix_c_contact_info__created_at'])
    const loc = byName('c_projects_locales')
    if (loc.kind !== 'table') throw new Error('expected table')
    expect(loc.primaryKey).toEqual(['entry_id', 'locale'])
    expect(loc.indexes).toEqual([
      { name: 'ux_c_projects_locales__locale_slug', columns: ['locale', 'slug'], unique: true },
    ])
    const draftLoc = byName('c_projects_locales__draft')
    if (draftLoc.kind !== 'table') throw new Error('expected table')
    expect(draftLoc.indexes).toEqual([])
  })
})

describe('ddlFor', () => {
  it('generates idempotent statements', () => {
    expect(ddlFor(byName('r_projects__tags'))).toEqual([
      'CREATE TABLE IF NOT EXISTS r_projects__tags ("entry_id" TEXT NOT NULL, "target_id" TEXT NOT NULL, "position" INTEGER, PRIMARY KEY ("entry_id", "target_id"))',
      'CREATE INDEX IF NOT EXISTS ix_r_projects__tags__target_id ON r_projects__tags ("target_id")',
    ])
  })

  it('generates the FTS5 table', () => {
    expect(ddlFor(byName('c_projects_fts'))[0]).toBe(
      `CREATE VIRTUAL TABLE IF NOT EXISTS c_projects_fts USING fts5("entry_id" UNINDEXED, "locale" UNINDEXED, "v" UNINDEXED, "title", "body", tokenize = 'unicode61 remove_diacritics 2')`,
    )
  })
})

describe('applySchema', () => {
  it('is idempotent and creates every table', async () => {
    await applySchema(env.DB, config)
    await applySchema(env.DB, config)
    const { results } = await env.DB.prepare('SELECT name FROM sqlite_master').all<{
      name: string
    }>()
    const names = new Set(results.map((r) => r.name))
    for (const spec of specs) expect(names.has(spec.name), spec.name).toBe(true)
  })
})
