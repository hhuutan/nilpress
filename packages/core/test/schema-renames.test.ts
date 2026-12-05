import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import {
  defineCollection,
  defineConfig,
  defineSingleton,
  type NilpressConfigInput,
} from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { type ResolvedConfig, resolveConfig } from '../src/content/resolve'
import { group, relation, richText, slug, text, textarea } from '../src/fields/builders'
import { defineForm } from '../src/forms/define'
import { SubmissionStore } from '../src/forms/store'
import * as core from '../src/index'
import { cleanupStatements } from '../src/schema/cleanup'
import { ddlFor } from '../src/schema/ddl'
import { diffSnapshots, renderMigration } from '../src/schema/diff'
import { allTablesFor } from '../src/schema/model'
import { planRenames, type Renames } from '../src/schema/renames'
import { type SchemaSnapshot, snapshotFor } from '../src/schema/snapshot'
import { PathIndex } from '../src/site/paths'
import { buildRouteTable } from '../src/site/router'

const db = env.DB
const HOST = 'example.test'
const NOW = '2026-11-28T09:00:00.000Z'

let t = Date.UTC(2026, 10, 27)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

const site = { url: `https://${HOST}`, name: 'Example Co.' }
const locales = { default: 'en', available: ['en', 'vi'] }
const config = (input: Partial<NilpressConfigInput>): ResolvedConfig =>
  resolveConfig(defineConfig({ site, locales, ...input }))

/**
 * Drops every table, so each test starts from the old config's schema: D1 is not reset
 * between the tests of a file, and renamed tables would otherwise stay behind.
 */
async function freshSchema(cfg: ResolvedConfig) {
  const { results } = await db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
    .all<{ name: string; sql: string | null }>()
  const virtual = results.filter((r) => /^CREATE VIRTUAL/i.test(r.sql ?? ''))
  const shadow = new Set(
    virtual.flatMap((v) =>
      ['data', 'idx', 'content', 'docsize', 'config'].map((s) => `${v.name}_${s}`),
    ),
  )
  const plain = results.filter(
    (r) => !virtual.includes(r) && !shadow.has(r.name) && !/^(sqlite_|_cf_|d1_)/.test(r.name),
  )
  const drops = [...virtual, ...plain].map((r) => db.prepare(`DROP TABLE IF EXISTS "${r.name}"`))
  if (drops.length > 0) await db.batch(drops)
  await db.batch(
    allTablesFor(cfg)
      .flatMap(ddlFor)
      .map((s) => db.prepare(s)),
  )
}

async function run(statements: string[]) {
  if (statements.length > 0) await db.batch(statements.map((s) => db.prepare(s)))
}

/** planRenames, then the cleanup, the rename statements and the rest of the diff, applied to D1. */
async function migrate(
  renames: Renames,
  prev: SchemaSnapshot,
  next: SchemaSnapshot,
  cleanup: string[] = [],
) {
  const plan = planRenames(renames, prev, next, { defaultLocale: 'en' })
  expect(plan.problems).toEqual([])
  const diff = diffSnapshots(prev, next, { renames: plan })
  await run([...cleanup, ...plan.statements, ...diff.statements])
  return { plan, diff }
}

const count = async (sql: string) =>
  ((await db.prepare(sql).first<{ n: number }>()) as { n: number }).n

const tables = async () =>
  (
    await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all<{ name: string }>()
  ).results.map((r) => r.name)

const permissions = async (role: string) =>
  (
    await db
      .prepare('SELECT permission FROM np_role_permissions WHERE role_id = ? ORDER BY permission')
      .bind(role)
      .all<{ permission: string }>()
  ).results.map((r) => r.permission)

async function seedRole(id: string, perms: string[]) {
  await run([
    `INSERT INTO np_roles (id, name, builtin, created_at, updated_at) VALUES ('${id}', '${id}', 0, '${NOW}', '${NOW}')`,
    ...perms.map(
      (p) => `INSERT INTO np_role_permissions (role_id, permission) VALUES ('${id}', '${p}')`,
    ),
  ])
}

async function seedToken(id: string, perms: string[]) {
  await db
    .prepare(
      'INSERT INTO np_api_tokens (id, user_id, name, secret_hash, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind(id, 'u1', id, `hash-${id}`, JSON.stringify(perms), NOW)
    .run()
}

const tokenPermissions = async (id: string) =>
  JSON.parse(
    (
      (await db
        .prepare('SELECT permissions FROM np_api_tokens WHERE id = ?')
        .bind(id)
        .first<{ permissions: string }>()) as { permissions: string }
    ).permissions,
  ) as string[]

const queued = async () =>
  (
    await db.prepare('SELECT tag FROM np_purge_queue ORDER BY tag').all<{ tag: string }>()
  ).results.map((r) => r.tag)

const body = (words: string) => ({
  doc: {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: words }] }],
  },
})

describe('planRenames against D1', () => {
  const blogFields = {
    title: text({ required: true, localized: true, searchable: true }),
    slug: slug({ localized: true, from: 'title' }),
    body: richText({ localized: true, searchable: true }),
    tags: relation('categories', { many: true }),
  }
  const categories = defineCollection('categories', {
    fields: { name: text({ required: true, localized: true }) },
  })
  const blog = (name: string) =>
    config({
      collections: [
        defineCollection(name, {
          drafts: true,
          access: { read: 'public' },
          routes: { item: `/${name}/:slug` },
          fields: blogFields,
        }),
        categories,
      ],
    })

  it('renames a collection', async () => {
    const before = blog('articles')
    const after = blog('posts')
    await freshSchema(before)
    const repo = new ContentRepo(db, before, { now })
    const cat = await repo.create('categories', { locales: { en: { name: 'Kitchens' } } }, null)
    const ids: string[] = []
    for (const [en, vi] of [
      ['Oak kitchen island', 'Đảo bếp gỗ sồi'],
      ['Tiled splashback', 'Ốp gạch chống thấm'],
    ] as const) {
      const doc = await repo.create(
        'articles',
        {
          data: { tags: [cat.id] },
          locales: { en: { title: en, body: body(en) }, vi: { title: vi } },
        },
        null,
      )
      await repo.publish('articles', doc.id, 'all', null)
      ids.push(doc.id)
    }
    const routes = buildRouteTable(before, [])
    for (const id of ids) await new PathIndex(db, before, routes, now).sync('articles', id)
    await run([
      `INSERT INTO np_media_usage (media_id, collection, entry_id) VALUES ('m1', 'articles', '${ids[0]}')`,
      'DELETE FROM np_purge_queue',
    ])
    await seedRole('writer', ['articles.update', 'categories.read'])
    await seedRole('both', ['articles.update', 'posts.update', 'articles.*'])
    await seedToken('t1', ['articles.read'])
    await seedToken('t2', ['articles.read', 'posts.read', 'media.upload'])
    const counts = {
      main: await count('SELECT count(*) AS n FROM c_articles'),
      locales: await count('SELECT count(*) AS n FROM c_articles_locales'),
      draft: await count('SELECT count(*) AS n FROM c_articles__draft'),
      tags: await count('SELECT count(*) AS n FROM r_articles__tags'),
      paths: await count("SELECT count(*) AS n FROM np_entry_paths WHERE collection = 'articles'"),
    }
    expect(counts.paths).toBe(4)

    const prev = snapshotFor(before)
    const next = snapshotFor(after)
    const cleanup = cleanupStatements(
      'renamed',
      { type: 'collection', name: 'articles', table: 'c_articles', to: 'posts' },
      { host: HOST, now: NOW },
    )
    const { plan, diff } = await migrate(
      { collections: { articles: 'posts' } },
      prev,
      next,
      cleanup,
    )
    // A completed rename leaves nothing for the diff: no drop/add pair.
    expect(diff.statements).toEqual([])
    expect(diff.destructive).toBe(false)
    expect(plan.consumed).toEqual({ collections: { articles: 'posts' } })
    expect(plan.tableMap).toMatchObject({
      c_articles: 'c_posts',
      c_articles_locales: 'c_posts_locales',
      c_articles__draft: 'c_posts__draft',
      c_articles_locales__draft: 'c_posts_locales__draft',
      r_articles__tags: 'r_posts__tags',
      r_articles__tags__draft: 'r_posts__tags__draft',
    })
    expect(plan.ftsRebuilt).toEqual({ c_articles_fts: 'c_posts_fts' })
    expect(plan.warnings.join('\n')).toContain('nilpress reindex --collection posts')

    expect(await count('SELECT count(*) AS n FROM c_posts')).toBe(counts.main)
    expect(await count('SELECT count(*) AS n FROM c_posts_locales')).toBe(counts.locales)
    expect(await count('SELECT count(*) AS n FROM c_posts__draft')).toBe(counts.draft)
    expect(await count('SELECT count(*) AS n FROM r_posts__tags')).toBe(counts.tags)
    expect((await tables()).filter((n) => n.includes('articles'))).toEqual([])
    const indexes = (
      await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%articles%'")
        .all()
    ).results
    expect(indexes).toEqual([])

    const repo2 = new ContentRepo(db, after, { now })
    const doc = await repo2.getDocument('posts', ids[0] as string)
    expect(doc?.locales.en?.title).toBe('Oak kitchen island')
    expect(doc?.data.tags).toEqual([cat.id])
    const search = () => repo2.list('posts', { locale: 'vi', version: 'live', q: 'dao bep' })
    expect((await search()).total).toBe(0)
    let cursor: string | null = null
    do cursor = (await repo2.reindexBatch('posts', cursor)).cursor
    while (cursor !== null)
    expect((await search()).items.map((i) => i.id)).toEqual([ids[0]])

    expect(await count("SELECT count(*) AS n FROM np_entry_paths WHERE collection = 'posts'")).toBe(
      4,
    )
    expect(await count("SELECT count(*) AS n FROM np_media_usage WHERE collection = 'posts'")).toBe(
      1,
    )
    expect(await permissions('writer')).toEqual(['categories.read', 'posts.update'])
    expect(await permissions('both')).toEqual(['posts.*', 'posts.update'])
    expect(await tokenPermissions('t1')).toEqual(['posts.read'])
    expect(await tokenPermissions('t2')).toEqual(['posts.read', 'media.upload'])
    expect(await queued()).toEqual([`${HOST}:all`])
  })

  it('renames a hyphenated singleton', async () => {
    const single = (name: string) =>
      config({
        singletons: [
          defineSingleton(name, {
            drafts: true,
            fields: { phone: text(), hours: text({ localized: true }) },
          }),
        ],
      })
    const before = single('contact-info')
    const after = single('contact')
    await freshSchema(before)
    const repo = new ContentRepo(db, before, { now })
    await repo.update(
      'contact-info',
      '_',
      { data: { phone: '+1 555 0100' }, locales: { en: { hours: '9-5' } } },
      null,
    )
    await repo.publish('contact-info', '_', 'all', null)

    const prev = snapshotFor(before)
    const next = snapshotFor(after)
    expect(prev.collections['contact-info']?.table).toBe('c_contact_info')
    const { plan, diff } = await migrate({ collections: { 'contact-info': 'contact' } }, prev, next)
    expect(plan.tableMap.c_contact_info).toBe('c_contact')
    expect(diff.statements).toEqual([])
    const names = await tables()
    expect(names).toEqual(
      expect.arrayContaining([
        'c_contact',
        'c_contact_locales',
        'c_contact__draft',
        'c_contact_locales__draft',
      ]),
    )
    expect(names.filter((n) => n.startsWith('c_contact_info'))).toEqual([])
    const doc = await new ContentRepo(db, after, { now }).getDocument('contact', '_')
    expect(doc?.data.phone).toBe('+1 555 0100')
    expect(doc?.locales.en?.hours).toBe('9-5')
  })

  it('renames a field', async () => {
    const items = (field: string) =>
      config({
        collections: [
          defineCollection('items', {
            drafts: true,
            fields: {
              [field]: text({ required: true, localized: true, searchable: true }),
              note: richText({ localized: true }),
            },
          }),
        ],
      })
    const before = items('name')
    const after = items('title')
    await freshSchema(before)
    const repo = new ContentRepo(db, before, { now })
    const doc = await repo.create(
      'items',
      { locales: { en: { name: 'Lamp' }, vi: { name: 'Đèn' } } },
      null,
    )
    await repo.publish('items', doc.id, 'all', null)
    await repo.update('items', doc.id, { locales: { en: { name: 'Desk lamp' } } }, null)

    const { plan, diff } = await migrate(
      { fields: { 'items.name': 'items.title' } },
      snapshotFor(before),
      snapshotFor(after),
    )
    expect(diff.statements).toEqual([])
    expect(plan.columnMap.c_items_locales).toEqual({ name: 'title' })
    expect(plan.warnings.join('\n')).toMatch(/c_items_fts.*nilpress reindex --collection items/)
    const live = await db
      .prepare('SELECT locale, title FROM c_items_locales ORDER BY locale')
      .all<{ locale: string; title: string }>()
    expect(live.results).toEqual([
      { locale: 'en', title: 'Lamp' },
      { locale: 'vi', title: 'Đèn' },
    ])
    const draft = await db
      .prepare("SELECT title FROM c_items_locales__draft WHERE locale = 'en'")
      .first<{ title: string }>()
    expect(draft?.title).toBe('Desk lamp')
    const read = await new ContentRepo(db, after, { now }).getDocument('items', doc.id)
    expect(read?.locales.en?.title).toBe('Desk lamp')
  })

  it('renames a richText field and a many-relation', async () => {
    const pages = (text: string, links: string) =>
      config({
        collections: [
          defineCollection('pages', {
            drafts: true,
            fields: {
              [text]: richText(),
              [links]: relation('pages', { many: true }),
            },
          }),
        ],
      })
    const before = pages('content', 'related')
    const after = pages('body', 'links')
    await freshSchema(before)
    const repo = new ContentRepo(db, before, { now })
    const a = await repo.create('pages', { data: { content: body('Hello') } }, null)
    const b = await repo.create(
      'pages',
      { data: { content: body('World'), related: [a.id] } },
      null,
    )
    await repo.publish('pages', b.id, 'all', null)
    const { diff } = await migrate(
      { fields: { 'pages.content': 'pages.body', 'pages.related': 'pages.links' } },
      snapshotFor(before),
      snapshotFor(after),
    )
    expect(diff.statements).toEqual([])
    const read = await new ContentRepo(db, after, { now }).getDocument('pages', b.id)
    expect((read?.data.body as { html: string } | undefined)?.html).toContain('World')
    expect(read?.data.links).toEqual([a.id])
    expect((await tables()).filter((n) => n.includes('related'))).toEqual([])
  })

  it('moves a field to localized', async () => {
    const notes = (localized: boolean) =>
      config({
        collections: [
          defineCollection('notes', {
            drafts: true,
            fields: {
              title: text({ required: true, localized: true }),
              summary: textarea({ localized }),
            },
          }),
        ],
      })
    const before = notes(false)
    const after = notes(true)
    await freshSchema(before)
    const repo = new ContentRepo(db, before, { now })
    const doc = await repo.create(
      'notes',
      { data: { summary: 'Shared text' }, locales: { en: { title: 'One' }, vi: { title: 'Một' } } },
      null,
    )
    await repo.publish('notes', doc.id, 'all', null)
    await repo.update(
      'notes',
      doc.id,
      { data: { summary: 'Draft text' }, locales: { en: { title: 'One!' } } },
      null,
    )

    const prev = snapshotFor(before)
    const next = snapshotFor(after)
    const plain = diffSnapshots(prev, next)
    expect(plain.destructive).toBe(true)
    const { plan, diff } = await migrate({}, prev, next)
    expect(diff.destructive).toBe(false)
    expect(plan.destructive).toBe(false)
    expect(diff.statements).toEqual([])
    expect(plan.statements.join('\n')).toContain(
      'UPDATE c_notes_locales SET "summary" = (SELECT "summary" FROM c_notes WHERE c_notes.id = c_notes_locales.entry_id)',
    )
    const rows = async (table: string) =>
      (
        await db
          .prepare(`SELECT locale, summary FROM ${table} ORDER BY locale`)
          .all<{ locale: string; summary: string }>()
      ).results
    expect(await rows('c_notes_locales')).toEqual([
      { locale: 'en', summary: 'Shared text' },
      { locale: 'vi', summary: 'Shared text' },
    ])
    // The draft rows take the draft main row's value.
    expect(await rows('c_notes_locales__draft')).toEqual([{ locale: 'en', summary: 'Draft text' }])
    const columns = (
      await db.prepare('PRAGMA table_info(c_notes)').all<{ name: string }>()
    ).results.map((c) => c.name)
    expect(columns).not.toContain('summary')

    // And back: the default locale's value becomes the shared one.
    await run([`UPDATE c_notes_locales SET summary = 'Tóm tắt' WHERE locale = 'vi'`])
    const back = await migrate({}, next, prev)
    expect(back.diff.statements).toEqual([])
    expect(back.plan.warnings.join('\n')).toContain('notes.summary')
    // The other locales' values are dropped: a destructive plan.
    expect(back.plan.destructive).toBe(true)
    const shared = await db.prepare('SELECT summary FROM c_notes').first<{ summary: string }>()
    expect(shared?.summary).toBe('Shared text')
  })

  it('removes a collection', async () => {
    const notes = defineCollection('notes', {
      access: { read: 'public' },
      routes: { item: '/notes/:slug' },
      fields: { title: text({ required: true }), slug: slug({ from: 'title' }) },
    })
    const cats = defineCollection('categories', {
      access: { read: 'public' },
      routes: { item: '/categories/:slug' },
      fields: { name: text({ required: true }), slug: slug({ from: 'name' }) },
    })
    const before = config({ collections: [notes, cats] })
    const after = config({ collections: [notes] })
    await freshSchema(before)
    const repo = new ContentRepo(db, before, { now })
    const routes = buildRouteTable(before, [])
    const cat = await repo.create('categories', { data: { name: 'Kitchens' } }, null)
    const note = await repo.create('notes', { data: { title: 'Hello' } }, null)
    await new PathIndex(db, before, routes, now).sync('categories', cat.id)
    await new PathIndex(db, before, routes, now).sync('notes', note.id)
    await run([
      `INSERT INTO np_redirects (from_path, to_path, code, created_at, source) VALUES ('/old-kitchens', '/categories/kitchens', 301, '${NOW}', 'manual')`,
      `INSERT INTO np_redirects (from_path, to_path, code, created_at, source) VALUES ('/old-hello', '/notes/hello', 301, '${NOW}', 'manual')`,
      `INSERT INTO np_media_usage (media_id, collection, entry_id) VALUES ('m1', 'categories', '${cat.id}')`,
      `INSERT INTO np_media_usage (media_id, collection, entry_id) VALUES ('m1', 'notes', '${note.id}')`,
      'DELETE FROM np_purge_queue',
    ])
    await seedRole('cats', ['categories.update'])

    const prev = snapshotFor(before)
    const next = snapshotFor(after)
    const cleanup = cleanupStatements(
      'removed',
      { type: 'collection', name: 'categories', table: 'c_categories' },
      { host: HOST, now: NOW },
    )
    const { diff } = await migrate({}, prev, next, cleanup)
    expect(diff.destructive).toBe(true)

    const redirects = await db
      .prepare('SELECT from_path, to_path, code, source FROM np_redirects ORDER BY from_path')
      .all()
    expect(redirects.results).toEqual([
      { from_path: '/categories/kitchens', to_path: null, code: 410, source: 'auto' },
      { from_path: '/old-hello', to_path: '/notes/hello', code: 301, source: 'manual' },
      { from_path: '/old-kitchens', to_path: null, code: 410, source: 'manual' },
    ])
    expect(
      await count("SELECT count(*) AS n FROM np_entry_paths WHERE collection = 'categories'"),
    ).toBe(0)
    expect(await count("SELECT count(*) AS n FROM np_entry_paths WHERE collection = 'notes'")).toBe(
      1,
    )
    expect(
      await count("SELECT count(*) AS n FROM np_media_usage WHERE collection = 'categories'"),
    ).toBe(0)
    expect(await count('SELECT count(*) AS n FROM np_media_usage')).toBe(1)
    expect(await queued()).toEqual([`${HOST}:all`])
    expect((await tables()).filter((n) => n.includes('categories'))).toEqual([])
    // Role permissions stay: doctor lists them.
    expect(await permissions('cats')).toEqual(['categories.update'])
  })

  it('renames a form', async () => {
    const forms = (name: string) =>
      config({
        forms: [
          defineForm(name, {
            fields: { name: text({ required: true }), message: textarea() },
            statuses: { new: 'New' },
          }),
        ],
      })
    const before = forms('contact')
    const after = forms('quote-request')
    await freshSchema(before)
    const store = new SubmissionStore(db, { now, emit: () => {} })
    const form = before.forms.get('contact')
    if (form === undefined) throw new Error('no form')
    await store.create(form, { name: "Pat O'Brien", message: 'Hi' }, { page: null, country: null })
    await store.create(form, { name: 'Sam', message: 'Hello' }, { page: null, country: null })
    await seedRole('inbox', ['forms.contact.read', 'forms.contact.update'])
    await seedToken('t3', ['forms.contact.read'])
    await run(['DELETE FROM np_purge_queue'])

    const cleanup = cleanupStatements(
      'renamed',
      { type: 'form', name: 'contact', table: 'f_contact', to: 'quote-request' },
      { host: HOST, now: NOW },
    )
    const { plan, diff } = await migrate(
      { forms: { contact: 'quote-request' } },
      snapshotFor(before),
      snapshotFor(after),
      cleanup,
    )
    expect(plan.tableMap).toEqual({ f_contact: 'f_quote_request' })
    expect(diff.statements).toEqual([])
    expect(await count('SELECT count(*) AS n FROM f_quote_request')).toBe(2)
    expect(await permissions('inbox')).toEqual([
      'forms.quote-request.read',
      'forms.quote-request.update',
    ])
    expect(await tokenPermissions('t3')).toEqual(['forms.quote-request.read'])
    expect(await queued()).toEqual([`${HOST}:all`])
  })
})

describe('planRenames problems', () => {
  const people = (fields: Parameters<typeof defineCollection>[1]['fields']) =>
    snapshotFor(config({ collections: [defineCollection('people', { fields })] }))

  it('reports problems', () => {
    const prev = people({
      name: text(),
      address: group({ street: text(), city: text() }),
      bio: text(),
    })
    const next = people({
      title: text(),
      address: group({ road: text(), city: text() }),
      about: richText(),
    })
    const unknown = planRenames({ collections: { article: 'posts' } }, prev, next)
    expect(unknown.problems.join('\n')).toContain('article')
    expect(unknown.statements).toEqual([])

    const inGroup = planRenames(
      { fields: { 'people.address.street': 'people.address.road' } },
      prev,
      next,
    )
    expect(inGroup.problems.join('\n')).toMatch(/people\.address\.street.*group.*manually/)

    const kind = planRenames({ fields: { 'people.bio': 'people.about' } }, prev, next)
    expect(kind.problems.join('\n')).toMatch(/people\.bio.*kind.*manually/)

    const missingTo = planRenames({ fields: { 'people.name': 'people.label' } }, prev, next)
    expect(missingTo.problems.join('\n')).toContain('people.label')

    const v1 = planRenames(
      { fields: { 'people.name': 'people.title' } },
      { version: 1, tables: prev.tables },
      next,
    )
    expect(v1.problems).toEqual([
      expect.stringContaining(
        'run `nilpress migrate generate` once without renames to upgrade the snapshot',
      ),
    ])

    const ok = planRenames({ fields: { 'people.name': 'people.title' } }, prev, next)
    expect(ok.problems).toEqual([])
    expect(ok.consumed).toEqual({ fields: { 'people.name': 'people.title' } })
  })

  it('accepts a field key that uses the new collection name', () => {
    const before = snapshotFor(
      config({ collections: [defineCollection('articles', { fields: { name: text() } })] }),
    )
    const after = snapshotFor(
      config({ collections: [defineCollection('posts', { fields: { title: text() } })] }),
    )
    const plan = planRenames(
      { collections: { articles: 'posts' }, fields: { 'posts.name': 'posts.title' } },
      before,
      after,
    )
    expect(plan.problems).toEqual([])
    expect(diffSnapshots(before, after, { renames: plan }).statements).toEqual([])
    expect(plan.statements).toContain('ALTER TABLE c_posts RENAME COLUMN "name" TO "title"')
  })
})

describe('cleanupStatements', () => {
  it('escapes literals and keeps the purge row a separate statement', () => {
    const out = cleanupStatements(
      'removed',
      { type: 'form', name: 'contact', table: 'f_contact' },
      { host: HOST, now: "2026-11-28T09:00:00.000Z'" },
    )
    expect(out).toEqual([
      `INSERT OR IGNORE INTO np_purge_queue (tag, enqueued_at, attempts) VALUES ('${HOST}:all', '2026-11-28T09:00:00.000Z''', 0)`,
    ])
  })
})

describe('renderMigration marks', () => {
  it('marks destructive and rename migrations in the header', () => {
    const out = renderMigration(
      { statements: ['A'], warnings: [], destructive: true, manual: [], renames: true },
      't',
    )
    expect(out).toBe('-- t\n-- nilpress: destructive\n-- nilpress: renames\n\nA;\n')
  })
})

describe('exports', () => {
  it('exports planRenames and cleanupStatements', () => {
    expect(typeof core.planRenames).toBe('function')
    expect(typeof core.cleanupStatements).toBe('function')
  })
})
