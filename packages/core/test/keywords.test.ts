import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { defineCollection, defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import { number, richText, select, slug, text } from '../src/fields/builders'
import type { FieldDef } from '../src/fields/types'
import type { RichTextDoc } from '../src/richtext/types'
import { diffSnapshots } from '../src/schema/diff'
import { schemaFor } from '../src/schema/model'
import { toSnapshot } from '../src/schema/snapshot'
import { resetContent } from './helpers/db'

// Every field name is an SQL keyword.
const config = resolveConfig(
  defineConfig({
    site: { url: 'https://example.test', name: 'Test Site' },
    locales: { default: 'en', available: ['en', 'vi'] },
    collections: [
      defineCollection('items', {
        drafts: true,
        fields: {
          default: text({ required: true, localized: true, searchable: true }),
          index: slug({ localized: true, from: 'default' }),
          references: richText({ localized: true, searchable: true }),
          order: number({ integer: true }),
          group: select(['a', 'b']),
        },
      }),
    ],
  }),
)

const doc: RichTextDoc = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body text' }] }],
}

beforeEach(async () => {
  await resetContent(env.DB, config)
})

describe('SQL keyword field names', () => {
  it('survive the whole entry lifecycle', async () => {
    const repo = new ContentRepo(env.DB, config)
    const make = async (title: string, order: number, group: string) => {
      const created = await repo.create(
        'items',
        {
          data: { order, group },
          locales: { en: { default: title, references: { doc } } },
        },
        'u1',
      )
      await repo.publish('items', created.id, ['en'], 'u1')
      return created.id
    }
    const a = await make('Đèn một', 2, 'a')
    const b = await make('Đèn hai', 1, 'a')
    const c = await make('Bảng ba', 3, 'b')
    const clash = await make('Đèn hai', 4, 'b').catch((e: unknown) => e)
    expect(clash).toMatchObject({ code: 'slug_taken', details: { locale: 'en' } })

    const list = await repo.list('items', {
      locale: 'en',
      version: 'live',
      where: { group: 'a' },
      sort: 'order',
      q: 'den',
    })
    expect(list.total).toBe(2)
    expect(list.items.map((i) => i.id)).toEqual([b, a])
    expect(list.items[0]?.fields).toMatchObject({
      default: 'Đèn hai',
      index: 'den-hai',
      order: 1,
      group: 'a',
    })
    const desc = await repo.list('items', { locale: 'en', version: 'live', sort: '-order' })
    expect(desc.items.map((i) => i.id)).toEqual([c, a, b])

    const view = await repo.getView('items', { slug: 'bang-ba' }, 'en', 'live')
    expect(view?.id).toBe(c)
    expect(view?.fields.order).toBe(3)

    await repo.update('items', a, { data: { order: 9 } }, 'u1')
    const draft = await repo.getView('items', { id: a }, 'en', 'draft')
    expect(draft?.fields.order).toBe(9)

    await repo.unpublish('items', a, 'all', 'u1')
    expect(await repo.getView('items', { id: a }, 'en', 'live')).toBeNull()
    await repo.delete('items', a, 'u1')
    expect(await repo.getDocument('items', a)).toBeNull()
    // b, c and the unpublished draft that clashed on its slug.
    expect((await repo.list('items', { locale: 'en', version: 'draft' })).total).toBe(3)
  })

  it('apply as an add-column migration', async () => {
    const configWith = (fields: Record<string, FieldDef>) =>
      resolveConfig(
        defineConfig({
          site: { url: 'https://example.test', name: 'Test Site' },
          locales: { default: 'en', available: ['en'] },
          collections: [
            defineCollection('migrated', {
              drafts: true,
              fields: { default: text({ required: true, localized: true }), ...fields },
            }),
          ],
        }),
      )
    const before = configWith({})
    const after = configWith({ values: text(), limit: number() })
    await env.DB.batch(
      schemaFor(before).map((t) => env.DB.prepare(`DROP TABLE IF EXISTS ${t.name}`)),
    )
    await resetContent(env.DB, before)

    const plan = diffSnapshots(toSnapshot(schemaFor(before)), toSnapshot(schemaFor(after)))
    expect(plan.manual).toEqual([])
    expect(plan.statements).toEqual([
      'ALTER TABLE c_migrated ADD COLUMN "values" TEXT',
      'ALTER TABLE c_migrated ADD COLUMN "limit" REAL',
      'ALTER TABLE c_migrated__draft ADD COLUMN "values" TEXT',
      'ALTER TABLE c_migrated__draft ADD COLUMN "limit" REAL',
    ])
    await env.DB.batch(plan.statements.map((s) => env.DB.prepare(s)))

    const repo = new ContentRepo(env.DB, after)
    const created = await repo.create(
      'migrated',
      { data: { values: 'v', limit: 5 }, locales: { en: { default: 'X' } } },
      null,
    )
    await repo.publish('migrated', created.id, ['en'], null)
    const listed = await repo.list('migrated', {
      locale: 'en',
      version: 'live',
      where: { values: 'v' },
      sort: '-limit',
    })
    expect(listed.items.map((i) => i.fields)).toEqual([{ default: 'X', values: 'v', limit: 5 }])
  })
})
