import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import type { Principal } from '../src/auth/principal'
import { defineConfig } from '../src/content/define'
import { ftsRowId } from '../src/content/fts'
import { resolveConfig } from '../src/content/resolve'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

/**
 * Rows read per operation must not grow with the number of entries: a save, a publish and a
 * reindex batch read about as many rows (real D1 `meta.rows_read`, summed over the request's
 * statements) at 1,000 entries as at 100. A scan of a whole table would show here.
 */
const SITE = 'https://example.test'
const input = defineConfig({
  ...testConfig,
  theme: testTheme,
})
const config = resolveConfig(input)
const OWNER: Principal = { kind: 'user', id: 'owner-1', permissions: new Set(['*']) }

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

let rowsRead = 0

/** `db` with every statement's `meta.rows_read` added to `rowsRead`. */
function meteredDb(db: D1Database): D1Database {
  const add = (r: D1Result) => {
    rowsRead += r.meta.rows_read ?? 0
    return r
  }
  const wrap = (inner: D1PreparedStatement): D1PreparedStatement => {
    const stmt = {
      bind: (...values: unknown[]) => wrap(inner.bind(...values)),
      first: async (column?: string) => {
        const r = await inner.all()
        add(r)
        const row = (r.results[0] ?? null) as Record<string, unknown> | null
        return column === undefined || row === null ? row : row[column]
      },
      all: async () => add(await inner.all()),
      run: async () => add(await inner.run()),
      raw: (opts?: { columnNames?: boolean }) => inner.raw(opts as never),
      inner,
    }
    return stmt as unknown as D1PreparedStatement
  }
  return {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: async (stmts: D1PreparedStatement[]) => {
      const results = await db.batch(
        stmts.map((s) => (s as unknown as { inner: D1PreparedStatement }).inner ?? s),
      )
      for (const r of results) add(r)
      return results
    },
    exec: (sql: string) => db.exec(sql),
  } as unknown as D1Database
}

const doc = (s: string) => ({
  doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] },
})

let caches_n = 0
async function newApp() {
  caches_n += 1
  const cache = await caches.open(`rows-read-${caches_n}`)
  return createApp(input, { resolvePrincipal: async () => OWNER, now, cache, purgeClient: null })
}

// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely
type Json = any
type Api = (method: string, path: string, body?: unknown, db?: D1Database) => Promise<Json>

function apiFor(app: ReturnType<typeof createApp>): Api {
  return async (method, path, body, db = env.DB) => {
    const headers: Record<string, string> = { origin: SITE }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await app.request(
      `${SITE}/api/v1${path}`,
      { method, headers, body: body === undefined ? null : JSON.stringify(body) },
      { ...env, DB: db },
    )
    const text = await res.text()
    if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${text}`)
    return text === '' ? null : JSON.parse(text)
  }
}

/** `n` published projects in two languages, through the API so the path index fills too. */
async function seed(api: Api, n: number): Promise<{ id: string; updatedAt: string }[]> {
  const out: { id: string; updatedAt: string }[] = []
  for (let i = 0; i < n; i++) {
    const created = await api('POST', '/collections/projects', {
      locales: {
        en: { title: `Gamma project ${i}`, body: doc(`Body ${i} lorem ipsum`) },
        vi: { title: `Gamma du an ${i}`, body: doc(`Noi dung ${i}`) },
      },
    })
    const published = await api('POST', `/collections/projects/${created.id}/publish`, {
      locales: 'all',
      expectedUpdatedAt: created.updatedAt,
    })
    out.push({ id: created.id, updatedAt: published.updatedAt })
  }
  return out
}

type Measured = { save: number; publish: number; reindex: number }

/** The rows read by a save, a publish and a 50-entry reindex batch over `n` entries. */
async function measure(n: number): Promise<Measured> {
  await resetContent(env.DB, config)
  const api = apiFor(await newApp())
  const entries = await seed(api, n)
  const target = entries[Math.floor(n / 2)] as { id: string; updatedAt: string }
  const metered = meteredDb(env.DB)

  rowsRead = 0
  const saved = await api(
    'PATCH',
    `/collections/projects/${target.id}`,
    {
      locales: { en: { title: 'Gamma renamed', body: doc('Changed body text') } },
      expectedUpdatedAt: target.updatedAt,
    },
    metered,
  )
  const save = rowsRead

  rowsRead = 0
  await api(
    'POST',
    `/collections/projects/${target.id}/publish`,
    { locales: 'all', expectedUpdatedAt: saved.updatedAt },
    metered,
  )
  const publish = rowsRead

  rowsRead = 0
  const batch = await api('POST', '/system/reindex', { collection: 'projects' }, metered)
  expect(batch.processed).toBe(config.limits.maintenanceBatch)
  const reindex = rowsRead
  return { save, publish, reindex }
}

describe('ftsRowId', () => {
  it('is stable, positive, a safe integer, and distinct per entry, locale and version', () => {
    const ids = new Set<number>()
    for (let i = 0; i < 5000; i++) {
      for (const locale of ['en', 'vi']) {
        for (const v of ['live', 'draft'] as const) {
          const id = ftsRowId(`entry${i}`, locale, v)
          expect(Number.isSafeInteger(id) && id > 0).toBe(true)
          expect(ftsRowId(`entry${i}`, locale, v)).toBe(id)
          ids.add(id)
        }
      }
    }
    expect(ids.size).toBe(20000)
  })
})

describe('rows read do not scale with the number of entries', () => {
  beforeEach(async () => {
    await resetContent(env.DB, config)
  })

  it('the meter sees a full scan (so a flat result means something)', async () => {
    await seed(apiFor(await newApp()), 30)
    const metered = meteredDb(env.DB)
    rowsRead = 0
    await metered
      .prepare('SELECT count(*) AS n FROM c_projects_locales WHERE title IS NOT NULL')
      .first()
    expect(rowsRead).toBeGreaterThan(30)
  })

  it('save, publish and a 50-entry reindex batch read about the same at 1,000 as at 100', async () => {
    const small = await measure(100)
    const large = await measure(1000)
    console.log('rows_read at 100 entries ', small)
    console.log('rows_read at 1000 entries', large)
    for (const op of ['save', 'publish', 'reindex'] as const) {
      expect(small[op], `${op} reads something`).toBeGreaterThan(0)
      expect(large[op], op).toBeLessThanOrEqual(small[op] * 1.2 + 10)
    }
  }, 600_000)
})
