import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ContentRepo, EntryInput } from '@nilpress/core'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
export const ROOT = resolve(here, '../../../..')
export const STARTER = join(ROOT, 'examples/starter')

export interface D1Handle {
  db: D1Database
  sqlite: DatabaseSync
  close(): void
}

export interface SeedModule {
  schema: string[]
  searchable: string[]
  repo(db: D1Database): ContentRepo
}

/**
 * The starter's schema and core's ContentRepo, bundled together (one core instance, as a site
 * runs it), so the seeded database has exactly the tables and FTS rows a starter site has.
 */
export const SEED_ENTRY = `
import { allTablesFor, ContentRepo, ddlFor, resolveConfig } from '@nilpress/core'
import starter from './nilpress.config'
const config = resolveConfig(starter)
export const schema = allTablesFor(config).flatMap(ddlFor)
export const searchable = [...config.collections.values()]
  .filter((c) => c.tables.fts !== null)
  .map((c) => c.name)
// The 310 KB body is past what a free site stores in one language: seeded as a paid site.
const paid = resolveConfig({ ...starter, platform: 'paid' })
export const repo = (db) => new ContentRepo(db, paid)
`

/** `O'Brien` and a JSON string with quotes, stored as a project summary. */
export const JSON_SUMMARY = '{"quote":"say \\"hi\\"","name":"O\'Brien","list":[1,"two"]}'
const SENTENCE = "Tủ bếp gỗ sồi 🏮 của O'Brien sáng bóng, ánh đèn ấm áp trên mặt bàn đá mới. "
/** A Vietnamese rich text body of about 310 KB (850 paragraphs, under 200,000 characters). */
const BIG_BODY = {
  doc: {
    type: 'doc',
    content: Array.from({ length: 850 }, () => ({
      type: 'paragraph',
      content: [{ type: 'text', text: SENTENCE.repeat(3) }],
    })),
  },
}

/** The D1 shim's `createD1` (an untyped JS module: loaded by URL, so TypeScript does not look for declarations). */
export async function loadCreateD1(): Promise<(file: string) => D1Handle> {
  const url = pathToFileURL(join(ROOT, 'scripts/budgets/d1-shim.mjs')).href
  return ((await import(url)) as { createD1: (file: string) => D1Handle }).createD1
}

/** Bundles `SEED_ENTRY` into `<dir>/seed.mjs` and imports it. */
export async function buildSeed(dir: string): Promise<SeedModule> {
  const out = join(dir, 'seed.mjs')
  await build({
    stdin: { contents: SEED_ENTRY, resolveDir: STARTER, sourcefile: 'seed-entry.ts', loader: 'ts' },
    absWorkingDir: STARTER,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    jsx: 'automatic',
    jsxImportSource: 'hono/jsx',
    external: ['node:*'],
    outfile: out,
    logLevel: 'error',
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
  })
  return (await import(pathToFileURL(out).href)) as SeedModule
}

/**
 * Creates the starter's tables in `file` (through the D1 shim) with a user, a session, 60
 * categories and three published projects, one of them with a 310 KB body.
 */
export async function seedDatabase(file: string, seed: SeedModule): Promise<void> {
  const d1 = (await loadCreateD1())(file)
  await d1.db.batch(seed.schema.map((s) => d1.db.prepare(s)))
  d1.sqlite.exec(`
    CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO d1_migrations (name) VALUES ('0001_initial-schema.sql');
    INSERT INTO np_users (id, email, name, password_hash, disabled, created_at, updated_at)
      VALUES ('u1', 'pat@example.com', 'Pat O''Brien', 'pbkdf2-sha256$100000$c2FsdA$aGFzaA', 0, '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z');
    INSERT INTO np_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, absolute_expires_at)
      VALUES ('session-hash-1', 'u1', '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z', '2027-11-28T00:00:00.000Z');
  `)
  const repo = seed.repo(d1.db)
  const publishNew = async (collection: string, input: EntryInput) => {
    const doc = await repo.create(collection, input, 'u1')
    return repo.publish(collection, doc.id, 'all', 'u1')
  }
  for (let i = 0; i < 60; i++) {
    await repo.create(
      'categories',
      { locales: { en: { name: `Category ${i}` }, vi: { name: `Danh mục ${i}` } } },
      'u1',
    )
  }
  await publishNew('projects', {
    locales: {
      en: { title: 'Oak kitchen island', summary: 'An oak island for an open kitchen.' },
      vi: { title: 'Đảo bếp gỗ sồi', summary: 'Đảo bếp gỗ sồi cho căn bếp mở.' },
    },
  })
  await publishNew('projects', {
    locales: { en: { title: "O'Brien kitchen", summary: JSON_SUMMARY } },
  })
  await publishNew('projects', {
    locales: { en: { title: 'A long story' }, vi: { title: 'Câu chuyện dài', body: BIG_BODY } },
  })
  d1.close()
}
