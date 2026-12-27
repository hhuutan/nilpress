import { spawnSync } from 'node:child_process'
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { validateBackupFile } from '../src/backup.ts'
import type { Io } from '../src/cli.ts'
import { splitSql } from '../src/sql.ts'
import { makeProject, runCli, type TempProject } from './helpers/project.ts'
import {
  buildSeed,
  type D1Handle,
  JSON_SUMMARY,
  loadCreateD1,
  type SeedModule,
  seedDatabase,
} from './helpers/seed.ts'
import { SQLITE_READS_NUL } from './helpers/sqlite-nul.ts'

const here = dirname(fileURLToPath(import.meta.url))
const FAKE = join(here, 'fixtures/fake-wrangler-sqlite.mjs')
/** `database_name` of the DB binding in the site-basic fixture. */
const DB_NAME = 'example-co'

let createD1: (file: string) => D1Handle
let work: string
let template: string
let seed: SeedModule

beforeAll(async () => {
  createD1 = await loadCreateD1()
  work = await mkdtemp(join(tmpdir(), 'nilpress-backup-test-'))
  seed = await buildSeed(work)
  template = join(work, 'template.sqlite')
  await seedDatabase(template, seed)
}, 120_000)

afterAll(async () => {
  await rm(work, { recursive: true, force: true })
})

const projects: TempProject[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(projects.splice(0).map((p) => p.cleanup()))
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))))
})

/** A site project whose `wrangler` is the SQLite fake, with a copy of the seeded database. */
async function site() {
  const p = await makeProject()
  projects.push(p)
  const source = join(p.dir, 'source.sqlite')
  await copyFile(template, source)
  return { p, source, target: join(p.dir, 'target.sqlite'), log: join(p.dir, 'd1.log') }
}

type Site = Awaited<ReturnType<typeof site>>

function env(s: Site, db: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { NILPRESS_WRANGLER_BIN: FAKE, FAKE_D1_DATABASE: db, FAKE_D1_LOG: s.log, ...extra }
}

/** A stdin that is not a terminal. */
function piped(text = ''): Io['stdin'] {
  const s = new PassThrough()
  s.end(text)
  return s
}

const cli = (s: Site, argv: string[], db: string, extra: Record<string, string> = {}) =>
  runCli(argv, { cwd: s.p.dir, env: env(s, db, extra), stdin: piped() })

async function calls(s: Site): Promise<{ argv: string[]; sql?: string }[]> {
  const text = await readFile(s.log, 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l))
}

async function backup(s: Site, extra: string[] = [], fakeEnv: Record<string, string> = {}) {
  const file = join(s.p.dir, 'out.sql')
  const r = await cli(s, ['backup', '--output', file, ...extra], s.source, fakeEnv)
  return { ...r, file, text: await readFile(file, 'utf8').catch(() => '') }
}

const FTS_SHADOW = /_(data|idx|content|docsize|config)$/
const TRANSIENT = ['np_sessions', 'np_webauthn_challenges', 'np_login_attempts', 'np_purge_queue']

/** The tables a backup carries rows of: not virtual, not FTS shadow, not internal, not transient. */
function dataTables(file: string): string[] {
  const db = new DatabaseSync(file)
  try {
    const rows = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as { name: string; sql: string }[]
    return rows
      .filter((r) => !/^CREATE VIRTUAL/i.test(r.sql))
      .filter((r) => !FTS_SHADOW.test(r.name))
      .filter((r) => !/^(sqlite_|_cf_)/.test(r.name) && !TRANSIENT.includes(r.name))
      .map((r) => r.name)
  } finally {
    db.close()
  }
}

function rowsOf(file: string, table: string): unknown[] {
  const db = new DatabaseSync(file)
  try {
    return db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()
  } finally {
    db.close()
  }
}

function query<T>(file: string, sql: string, ...params: (string | number)[]): T[] {
  const db = new DatabaseSync(file)
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

/** Every table of a database (virtual and shadow tables included) with its row count. */
function tableCounts(file: string): Record<string, number> {
  const db = new DatabaseSync(file)
  try {
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as { name: string }[]
    return Object.fromEntries(
      names.map(({ name }) => [
        name,
        Number((db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n),
      ]),
    )
  } finally {
    db.close()
  }
}

function expectSameRows(source: string, target: string) {
  const tables = dataTables(source)
  expect(tables).toContain('c_projects_locales')
  expect(tables).toContain('d1_migrations')
  for (const t of tables)
    expect({ t, rows: rowsOf(target, t) }).toEqual({ t, rows: rowsOf(source, t) })
}

describe('nilpress backup', () => {
  it('writes a private file', async () => {
    const s = await site()
    const r = await cli(s, ['backup'], s.source)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const files = await readdir(join(s.p.dir, 'backups'))
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^example-co-\d{8}-\d{6}\.sql$/)
    const file = join(s.p.dir, 'backups', files[0] as string)
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(r.stdout).toContain('R2 objects (media, form attachments) are not included')
    expect(r.stdout).toMatch(/c_categories__draft\s+60 rows/)
    const text = await readFile(file, 'utf8')
    expect(text).toMatch(/^-- Nilpress backup/)
    expect(text).toContain('password hashes')
    expect(text).toContain('R2 objects are not included')
    // Header, then the pragma, then the schema, then the rows.
    const pragma = text.indexOf('PRAGMA defer_foreign_keys = on;')
    const firstCreate = text.indexOf('CREATE TABLE')
    const firstInsert = text.indexOf('INSERT INTO')
    expect(pragma).toBeGreaterThan(0)
    expect(firstCreate).toBeGreaterThan(pragma)
    expect(firstInsert).toBeGreaterThan(text.lastIndexOf('CREATE '))
  })

  it('skips shadow and transient tables', async () => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    expect(r.text).toContain('CREATE VIRTUAL TABLE IF NOT EXISTS c_projects_fts')
    expect(r.text).not.toMatch(/INSERT INTO "?c_projects_fts/)
    expect(r.text).not.toMatch(/c_projects_fts_(data|idx|content|docsize|config)/)
    expect(r.text).not.toMatch(/sqlite_/)
    // The transient tables keep their schema but not their rows.
    expect(r.text).toContain('CREATE TABLE IF NOT EXISTS np_sessions')
    expect(r.text).not.toContain('INSERT INTO "np_sessions"')
    expect(r.text).toContain('INSERT INTO "d1_migrations"')

    const all = await backup(s, ['--include-transient'])
    expect(all.code).toBe(0)
    expect(all.text).toContain('INSERT INTO "np_sessions"')
    expect(all.text).toContain("'session-hash-1'")
  })

  it('escapes values', async () => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    expect(r.text).toContain("'Pat O''Brien'")
    const restored = await cli(s, ['restore', r.file], s.target)
    expect(restored.code).toBe(0)
    expect(
      query<{ name: string }>(s.target, "SELECT name FROM np_users WHERE id = 'u1'")[0]?.name,
    ).toBe("Pat O'Brien")
    const summaries = query<{ summary: string }>(
      s.target,
      "SELECT summary FROM c_projects_locales WHERE title = 'O''Brien kitchen'",
    )
    expect(summaries.map((x) => x.summary)).toEqual([JSON_SUMMARY])
  })

  it('restores a 300 KB row', async () => {
    const s = await site()
    const sql = "SELECT entry_id, body FROM c_projects_locales WHERE title = 'Câu chuyện dài'"
    const [source] = query<{ entry_id: string; body: string }>(s.source, sql)
    expect(Buffer.byteLength(source?.body ?? '', 'utf8')).toBeGreaterThan(300_000)
    const r = await backup(s)
    expect(r.code).toBe(0)
    const statements = splitSql(r.text)
    const biggest = Math.max(...statements.map((x) => Buffer.byteLength(x, 'utf8')))
    expect(biggest).toBeLessThanOrEqual(90_000)
    expect(statements.some((x) => x.startsWith('UPDATE "c_projects_locales" SET "body"'))).toBe(
      true,
    )
    const restored = await cli(s, ['restore', r.file], s.target)
    expect(restored.stderr).toBe('')
    expect(restored.code).toBe(0)
    const hex = "SELECT hex(body) AS h FROM c_projects_locales WHERE title = 'Câu chuyện dài'"
    expect(query(s.target, hex)).toEqual(query(s.source, hex))
  })

  it('splits a large value of a table without a primary key on code points', async () => {
    const s = await site()
    // 150,000 bytes of 4-byte characters and quotes: cuts would land inside surrogate pairs.
    const value = "🏮'".repeat(30_000)
    const db = new DatabaseSync(s.source)
    db.exec('CREATE TABLE extra_notes (note TEXT, n INTEGER)')
    db.prepare('INSERT INTO extra_notes (note, n) VALUES (?, ?), (?, ?)').run('small', 1, value, 2)
    db.close()
    const r = await backup(s)
    expect(r.code).toBe(0)
    expect(r.text).toMatch(/INSERT INTO "extra_notes" \(rowid, "note", "n"\)/)
    expect(r.text).toMatch(/UPDATE "extra_notes" SET "note" = "note" \|\| '.*' WHERE rowid = 2;/)
    expect(Math.max(...splitSql(r.text).map((x) => Buffer.byteLength(x, 'utf8')))).toBeLessThan(
      80_000,
    )
    expect((await cli(s, ['restore', r.file], s.target)).code).toBe(0)
    expect(rowsOf(s.target, 'extra_notes')).toEqual(rowsOf(s.source, 'extra_notes'))
  })

  // Node 22's node:sqlite truncates TEXT at U+0000 on read; real-wrangler.test.ts covers the NUL path against real D1.
  it.skipIf(!SQLITE_READS_NUL)('round trip keeps a NUL', async () => {
    const s = await site()
    const d1 = createD1(s.source)
    await d1.db
      .prepare('UPDATE c_projects_locales SET summary = ? WHERE title = ?')
      .bind('before\u0000after', 'Oak kitchen island')
      .run()
    d1.close()
    const hex =
      "SELECT hex(summary) AS h FROM c_projects_locales WHERE title = 'Oak kitchen island'"
    expect(query(s.source, hex)).toEqual([{ h: '6265666F7265006166746572' }])
    const r = await backup(s)
    expect(r.code).toBe(0)
    expect(r.text).toContain("CAST(X'")
    expect(r.text).not.toContain('\u0000')
    const restored = await cli(s, ['restore', r.file], s.target)
    expect(restored.stderr).toBe('')
    expect(restored.code).toBe(0)
    expect(query(s.target, hex)).toEqual(query(s.source, hex))
    expectSameRows(s.source, s.target)
  })

  // Node 22's node:sqlite truncates TEXT at U+0000 on read; real-wrangler.test.ts covers the NUL path against real D1.
  it.skipIf(!SQLITE_READS_NUL)(
    'splits a long value with NUL on a table without a primary key',
    async () => {
      const s = await site()
      // About 250 KB: 1-, 2-, 3- and 4-byte characters around a NUL in the middle.
      const half = "Bếp O'Brien 🏮 ánh sáng; ".repeat(4_000)
      const value = `${half}\u0000${half}`
      expect(Buffer.byteLength(value, 'utf8')).toBeGreaterThan(240_000)
      const db = new DatabaseSync(s.source)
      db.exec('CREATE TABLE extra_notes (note TEXT, n INTEGER)')
      db.prepare('INSERT INTO extra_notes (note, n) VALUES (?, ?), (?, ?)').run(
        'small',
        1,
        value,
        2,
      )
      db.close()
      const r = await backup(s)
      expect(r.code).toBe(0)
      expect(r.text).not.toContain('\u0000')
      expect(r.text).toMatch(
        /UPDATE "extra_notes" SET "note" = "note" \|\| CAST\(X'[0-9A-F]+' AS TEXT\) WHERE rowid = 2;/,
      )
      expect(Math.max(...splitSql(r.text).map((x) => Buffer.byteLength(x, 'utf8')))).toBeLessThan(
        80_000,
      )
      const restored = await cli(s, ['restore', r.file], s.target)
      expect(restored.stderr).toBe('')
      expect(restored.code).toBe(0)
      const hex = 'SELECT n, hex(note) AS h FROM extra_notes ORDER BY rowid'
      expect(query(s.target, hex)).toEqual(query(s.source, hex))
      expect(query<{ h: string }>(s.target, hex)[1]?.h).toBe(
        Buffer.from(value, 'utf8').toString('hex').toUpperCase(),
      )
    },
  )

  it('names the table and column of a BLOB value', async () => {
    const s = await site()
    const db = new DatabaseSync(s.source)
    db.exec(
      "CREATE TABLE extra_files (id TEXT PRIMARY KEY, bytes BLOB); INSERT INTO extra_files VALUES ('a', x'0102')",
    )
    db.close()
    const r = await backup(s)
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/extra_files.*bytes|bytes.*extra_files/)
    expect(r.stderr).toMatch(/BLOB/)
    // No partial backup is left behind.
    expect(r.text).toBe('')
  })

  it('round trip', async () => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    const restored = await cli(s, ['restore', r.file], s.target)
    expect(restored.code).toBe(0)
    expectSameRows(s.source, s.target)
    // The transient tables and the FTS table exist, empty.
    expect(query(s.target, 'SELECT * FROM np_sessions')).toEqual([])
    expect(query(s.target, 'SELECT * FROM c_projects_fts')).toEqual([])

    const d1 = createD1(s.target)
    try {
      const repo = seed.repo(d1.db)
      const search = () => repo.list('projects', { locale: 'vi', version: 'live', q: 'dao bep' })
      expect((await search()).items).toEqual([])
      for (const collection of seed.searchable) {
        let cursor: string | null = null
        do {
          cursor = (await repo.reindexBatch(collection, cursor)).cursor
        } while (cursor !== null)
      }
      const found = await search()
      expect(found.items.map((i) => i.fields.title)).toEqual(['Đảo bếp gỗ sồi'])
    } finally {
      d1.close()
    }
  })

  it('detects writes during the dump', async () => {
    const s = await site()
    const after = JSON.stringify({
      match: 'WHERE rowid >',
      // The seeded rows are read in one grouped call: the write lands right after it.
      nth: 1,
      sql: "INSERT INTO d1_migrations (name) VALUES ('0002_meanwhile.sql')",
    })
    const r = await backup(s, [], { FAKE_D1_AFTER: after })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('d1_migrations')
    expect(r.stderr).toContain('run the backup again while the site is quiet')
    // The file is kept.
    expect(r.text).toContain('INSERT INTO')
  })

  it('fails without a file when the database cannot be read', async () => {
    const s = await site()
    const r = await backup(s, [], { FAKE_D1_FAIL: '.' })
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/Could not read the schema of the local database example-co/)
    expect(r.stderr).toContain('injected failure')
    expect(r.text).toBe('')
  })

  it('keeps the previous --output file when a backup fails', async () => {
    const s = await site()
    const good = await backup(s)
    expect(good.code).toBe(0)
    const before = await readFile(good.file)
    const failed = await backup(s, [], { FAKE_D1_FAIL: 'WHERE rowid >' })
    expect(failed.code).toBe(1)
    expect(await readFile(good.file)).toEqual(before)
    expect(await readdir(s.p.dir)).not.toContain('out.sql.partial')
  })

  it('replaces the --output file only when the backup succeeds', async () => {
    const s = await site()
    const file = join(s.p.dir, 'out.sql')
    await writeFile(file, 'old backup\n')
    const r = await backup(s)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.text).toMatch(/^-- Nilpress backup/)
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readdir(s.p.dir)).not.toContain('out.sql.partial')
  })

  it('refuses to start when a partial file is in the way', async () => {
    const s = await site()
    const file = join(s.p.dir, 'out.sql')
    await writeFile(file, 'old backup\n')
    await writeFile(`${file}.partial`, 'another run\n')
    const r = await backup(s)
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('out.sql.partial')
    expect(await readFile(file, 'utf8')).toBe('old backup\n')
    expect(await readFile(`${file}.partial`, 'utf8')).toBe('another run\n')
  })

  it('halves the page size', async () => {
    const s = await site()
    const r = await backup(s, [], {
      FAKE_D1_MAX_ROWS: '50',
      FAKE_D1_MAX_ROWS_MATCH: 'WHERE rowid >',
    })
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.text.match(/INSERT INTO "c_categories__draft" /g)).toHaveLength(60)
    const page = /FROM "c_categories__draft" WHERE rowid > \S+ ORDER BY rowid LIMIT (\d+)/
    const limits = (await calls(s))
      .map((c) => page.exec(c.sql ?? '')?.[1])
      .filter((limit) => limit !== undefined)
      .map(Number)
    // The grouped read of the small tables fails, then the table's own pages halve.
    expect(limits.slice(0, 4)).toEqual([200, 200, 100, 50])
  })

  it('pages through a table of more than 200 rows on its own', async () => {
    const s = await site()
    const db = new DatabaseSync(s.source)
    db.exec(`CREATE TABLE extra_many (n INTEGER);
      WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 450)
      INSERT INTO extra_many (n) SELECT i FROM k;`)
    db.close()
    const r = await backup(s)
    expect(r.code).toBe(0)
    const pages = (await calls(s))
      .map((c) => c.sql ?? '')
      .filter((q) => q.includes('FROM "extra_many" WHERE rowid >'))
    expect(pages.map((q) => q.includes(';'))).toEqual([false, false, false])
    expect((await cli(s, ['restore', r.file], s.target)).code).toBe(0)
    expect(rowsOf(s.target, 'extra_many')).toEqual(rowsOf(s.source, 'extra_many'))
  })

  it('goes on reading a small table that grew to a full page', async () => {
    const s = await site()
    // After the first row counts, 250 more migrations arrive: the grouped read gets 200 of them.
    const after = JSON.stringify({
      match: 'COUNT\\(\\*\\)',
      nth: 1,
      sql: `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 250)
        INSERT INTO d1_migrations (name) SELECT 'm' || i FROM k`,
    })
    const r = await backup(s, [], { FAKE_D1_AFTER: after })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('d1_migrations')
    expect(r.text.match(/INSERT INTO "d1_migrations" /g)).toHaveLength(251)
  })

  it('the fake wrangler enforces D1 limits', async () => {
    const s = await site()
    const wrangler = (args: string[]) =>
      spawnSync(process.execPath, [FAKE, 'd1', 'execute', DB_NAME, '--local', ...args], {
        env: { ...process.env, FAKE_D1_DATABASE: s.source },
        encoding: 'utf8',
      })
    const six = Array.from({ length: 6 }, (_, i) => `SELECT ${i}`).join(' UNION ALL ')
    const compound = wrangler(['--json', '--command', six])
    expect(compound.status).toBe(1)
    expect(compound.stdout).toBe(
      '{"error":{"text":"D1_ERROR: too many terms in compound SELECT: SQLITE_ERROR"}}\n',
    )
    const file = join(s.p.dir, 'nul.sql')
    await writeFile(file, "INSERT INTO d1_migrations (name) VALUES ('a\u0000b');\n")
    const nul = wrangler(['--file', file])
    expect(nul.status).toBe(1)
    expect(nul.stdout).toContain('unrecognized token')
    expect(query(s.source, "SELECT * FROM d1_migrations WHERE name LIKE 'a%'")).toEqual([])
  })

  it('reads an empty database in few calls', async () => {
    const s = await site()
    const empty = join(s.p.dir, 'empty.sqlite')
    const d1 = createD1(empty)
    await d1.db.batch(seed.schema.map((x) => d1.db.prepare(x)))
    d1.close()
    const file = join(s.p.dir, 'out.sql')
    const r = await cli(s, ['backup', '--output', file], empty)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const tables = dataTables(empty).length
    expect(tables).toBeGreaterThan(0)
    const executes = (await calls(s)).filter((c) => c.argv[1] === 'execute')
    // The schema, the columns, the row counts before and after the dump: no row reads.
    expect(executes).toHaveLength(1 + 3 * Math.ceil(tables / 50))
    expect(executes.some((c) => c.sql?.includes('WHERE rowid >'))).toBe(false)
  })

  it('fails when a row count is missing from the answer', async () => {
    // A wrangler that runs the fake, then drops the last count result or renames its table.
    const s = await site()
    const wrapper = join(s.p.dir, 'tampering-wrangler.mjs')
    await writeFile(
      wrapper,
      `import { spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
const r = spawnSync(process.execPath, [${JSON.stringify(FAKE)}, ...args], {
  encoding: 'utf8',
  maxBuffer: 1 << 30,
})
let out = r.stdout
const command = args[args.indexOf('--command') + 1] ?? ''
if (r.status === 0 && args.includes('--command') && command.includes('COUNT(*)')) {
  const parts = JSON.parse(out)
  if (process.env.TAMPER === 'drop') parts.pop()
  else parts[parts.length - 1].results[0].t = 'someone_else'
  out = JSON.stringify(parts)
}
process.stdout.write(out)
process.stderr.write(r.stderr)
process.exitCode = r.status ?? 1
`,
    )
    for (const tamper of ['drop', 'rename']) {
      const r = await backup(s, [], { NILPRESS_WRANGLER_BIN: wrapper, TAMPER: tamper })
      expect({ tamper, code: r.code }).toEqual({ tamper, code: 1 })
      expect(r.stderr).toMatch(/Could not read the row count of "[^"]+" in the local database/)
      expect(r.text).toBe('')
      expect(await readdir(s.p.dir)).not.toContain('out.sql.partial')
    }
  })

  it('groups small tables', async () => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    const withRows = dataTables(s.source).filter((t) => rowsOf(s.source, t).length > 0)
    const reads = (await calls(s)).filter((c) => c.sql?.includes('WHERE rowid >'))
    expect(reads.length).toBeLessThan(withRows.length)
    expect(withRows.length).toBeGreaterThan(1)
  })
})

describe('nilpress restore', () => {
  it('refuses a non-empty target', async () => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    await copyFile(template, s.target)
    // The target drifts from the backup: rows deleted, one added.
    const db = new DatabaseSync(s.target)
    db.exec(
      "DELETE FROM c_categories__draft WHERE rowid > 50; INSERT INTO np_users (id, email) VALUES ('u2', 'new@example.com')",
    )
    db.close()

    const plain = await cli(s, ['restore', r.file], s.target)
    expect(plain.code).toBe(1)
    expect(plain.stderr).toMatch(/not empty/)
    expect(plain.stderr).toContain('--force')

    const wrong = await cli(s, ['restore', r.file, '--force', '--confirm-db', 'wrong'], s.target)
    expect(wrong.code).toBe(1)
    expect(wrong.stderr).toContain(DB_NAME)
    expect((await calls(s)).some((c) => c.argv.includes('--file'))).toBe(false)

    const forced = await cli(
      s,
      ['restore', r.file, '--force', '--confirm-db', DB_NAME, '--yes'],
      s.target,
    )
    expect(forced.stderr).toBe('')
    expect(forced.code).toBe(0)
    expect(forced.stdout).toMatch(/current tables of the local database example-co will be dropped/)
    expect(forced.stdout).toMatch(/leaves the database partial: run nilpress backup --local first/)
    expectSameRows(s.source, s.target)

    const remote = await cli(
      s,
      ['restore', r.file, '--remote', '--force', '--confirm-db', DB_NAME, '--yes'],
      s.target,
    )
    expect(remote.stderr).toBe('')
    expect(remote.code).toBe(0)
    const warning = remote.stdout.indexOf('will be dropped')
    expect(warning).toBeGreaterThanOrEqual(0)
    expect(remote.stdout).toMatch(/partial: the Time Travel bookmark printed next restores it/)
    expect(warning).toBeLessThan(remote.stdout.indexOf('Time Travel bookmark of'))
  })

  it('restore validates before dropping', async () => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    // A raw NUL, as an older nilpress wrote it, spliced into an INSERT.
    const damaged = r.text.replace("'Pat O''Brien'", "'Pat O''Bri\u0000en'")
    expect(damaged).not.toBe(r.text)
    const file = join(s.p.dir, 'damaged.sql')
    await writeFile(file, damaged)
    const statement = splitSql(damaged).findIndex((x) => x.includes('\u0000')) + 1
    expect(statement).toBeGreaterThan(0)
    await copyFile(template, s.target)
    const before = tableCounts(s.target)
    const restored = await cli(s, ['restore', file, '--force', '--confirm-db', DB_NAME], s.target)
    expect(restored.code).toBe(1)
    expect(restored.stderr).toContain(`Statement ${statement} `)
    expect(restored.stderr).toContain(
      'this backup was written by an older nilpress and cannot be restored as is',
    )
    expect(tableCounts(s.target)).toEqual(before)
    const log = await calls(s)
    expect(JSON.stringify(log)).not.toContain('DROP TABLE')
    // Drops go through --file: no --file call, no drop.
    expect(log.filter((c) => c.argv.includes('--file'))).toEqual([])
  })

  it('validateBackupFile names the statement that D1 would refuse', async () => {
    const s = await site()
    const file = join(s.p.dir, 'check.sql')
    const check = async (text: string) => {
      await writeFile(file, text)
      return validateBackupFile(file)
    }
    const head = '-- Nilpress backup (nilpress 0.0.0)\nPRAGMA defer_foreign_keys = on;\n'
    await expect(check(`${head}SELECT 'a;b'; SELECT 2;\n`)).resolves.toEqual({ statements: 3 })
    await expect(check('SELECT 1;\n')).rejects.toThrow(/is not a Nilpress backup/)
    await expect(check(`${head}SELECT 1;\nSELECT 'a\u0000b';\n`)).rejects.toThrow(
      /^Statement 3 of .* raw U\+0000.*cannot be restored as is$/,
    )
    await expect(check(`${head}SELECT '${'x'.repeat(100_001)}';\n`)).rejects.toThrow(
      /^Statement 2 of .* is 100010 bytes, over D1's limit of 100000 bytes/,
    )
    await expect(check(`${head}SELECT 1;\nINSERT INTO t VALUES ('cut off`)).rejects.toThrow(
      /^Statement 3 of .* is cut off inside a quoted literal/,
    )
  })

  it('validateBackupFile says a file over the string limit is too large, not a raw RangeError', async () => {
    const tooBig = async () => {
      throw new RangeError('Invalid string length')
    }
    await expect(validateBackupFile('big.sql', tooBig)).rejects.toThrow(
      /^big\.sql is too large to validate in one piece.* Nothing was changed\.$/,
    )
    const other = async () => {
      throw new Error('EACCES')
    }
    await expect(validateBackupFile('x.sql', other)).rejects.toThrow('EACCES')
  })

  it('restore rehearses before dropping', async () => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    const file = join(s.p.dir, 'broken.sql')
    await writeFile(file, `${r.text}INSERT INTO "nope" VALUES (1);\n`)
    await copyFile(template, s.target)
    const before = tableCounts(s.target)
    const restored = await cli(s, ['restore', file, '--force', '--confirm-db', DB_NAME], s.target)
    expect(restored.code).toBe(1)
    expect(restored.stderr).toContain('does not replay')
    expect(restored.stderr).toContain('nope')
    expect(restored.stderr).toContain('Nothing was dropped.')
    expect(tableCounts(s.target)).toEqual(before)
    const log = await calls(s)
    expect(JSON.stringify(log)).not.toContain('DROP TABLE')
    // The only --file call is the rehearsal, on a fresh --persist-to directory.
    const files = log.filter((c) => c.argv.includes('--file'))
    expect(files).toHaveLength(1)
    expect(files[0]?.argv).toContain('--persist-to')
    expect(files[0]?.argv).toContain('--local')
    expect(files[0]?.argv).toContain(file)
    const dir = files[0]?.argv[(files[0]?.argv.indexOf('--persist-to') ?? 0) + 1] as string
    // The rehearsal directory is removed afterwards.
    await expect(stat(dir)).rejects.toThrow()
  })

  it('asks for the database name at a terminal before --force', async () => {
    const s = await site()
    const r = await backup(s)
    await copyFile(template, s.target)
    const terminal = (answer: string) => {
      const stdin = Object.assign(new PassThrough(), { isTTY: true })
      stdin.end(answer)
      return stdin
    }
    const run = (answer: string) =>
      runCli(['restore', r.file, '--force'], {
        cwd: s.p.dir,
        env: env(s, s.target),
        stdin: terminal(answer),
      })
    const wrong = await run('production\n')
    expect(wrong.code).toBe(1)
    expect(wrong.stderr).toContain('Type the database name')
    expect((await calls(s)).some((c) => c.argv.includes('--file'))).toBe(false)
    const right = await run(`${DB_NAME}\n`)
    expect(right.code).toBe(0)
    expectSameRows(s.source, s.target)
  })

  it('remote needs confirmation', async () => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    const remote = await cli(s, ['restore', r.file, '--remote'], s.target)
    expect(remote.code).toBe(1)
    expect(remote.stderr).toMatch(/--yes/)
    expect((await calls(s)).some((c) => c.argv.includes('--file'))).toBe(false)
  })

  it('restore runs reindex, counters recount and cache purge', async () => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    const seen: string[] = []
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        seen.push(`${req.method} ${req.url} ${req.headers.authorization}`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify(
            req.url === '/api/v1/system/cache/purge'
              ? { mode: 'purge', purged: true, queued: 0 }
              : seen.length === 1
                ? { processed: 50, cursor: 'projects:abc' }
                : { processed: 3, cursor: null },
          ),
        )
      })
    })
    servers.push(server)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const restored = await cli(s, ['restore', r.file, '--url', url], s.target, {
      NILPRESS_TOKEN: 'np_secret',
    })
    expect(restored.stderr).toBe('')
    expect(restored.code).toBe(0)
    expect(seen).toEqual([
      'POST /api/v1/system/reindex Bearer np_secret',
      'POST /api/v1/system/reindex Bearer np_secret',
      'POST /api/v1/system/counters/recount Bearer np_secret',
      'POST /api/v1/system/cache/purge Bearer np_secret',
    ])
  })

  it.each([
    [
      'starts the reindex again when it gave up on old rows',
      409,
      'nilpress reindex --url URL\n',
      'Stop what keeps writing search rows of an older version',
    ],
    [
      'goes on with the reindex after another error',
      500,
      'nilpress reindex --cursor projects:~old:20:7 --url URL\n',
      'Continue with',
    ],
  ])('prints the command that %s', async (_name, status, command, words) => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    let calls = 0
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const first = ++calls === 1
        res.writeHead(first ? 200 : status, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify(
            first
              ? { processed: 50, cursor: 'projects:~old:20:7' }
              : { error: { code: 'x', message: 'the reason' } },
          ),
        )
      })
    })
    servers.push(server)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const restored = await cli(s, ['restore', r.file, '--url', url], s.target, {
      NILPRESS_TOKEN: 'np_secret',
    })
    expect(restored.code).toBe(1)
    expect(calls).toBe(2)
    expect(restored.stderr).toContain('the reason')
    expect(restored.stderr).toContain(words)
    expect(restored.stderr).toContain(`\n  ${command.replace('URL', url)}`)
    expect(restored.stderr).toContain(
      `then run nilpress counters recount --url ${url} and nilpress cache purge --url ${url}.`,
    )
  })

  it.each([
    ['a placeholder site.url', [], 'still a placeholder'],
    ['plain http to a remote host', ['--url', 'http://staging.example.net'], 'not https'],
  ])('refuses %s before anything is dropped', async (_name, extra, message) => {
    const s = await site()
    const r = await backup(s)
    expect(r.code).toBe(0)
    await copyFile(template, s.target)
    const before = tableCounts(s.target)
    const restored = await cli(
      s,
      ['restore', r.file, '--remote', '--yes', '--force', '--confirm-db', DB_NAME, ...extra],
      s.target,
      { NILPRESS_TOKEN: 'np_secret' },
    )
    expect(restored.code).toBe(2)
    expect(restored.stderr).toContain(message)
    expect(tableCounts(s.target)).toEqual(before)
    const log = await calls(s)
    expect(JSON.stringify(log)).not.toContain('DROP TABLE')
    expect(log.some((c) => c.argv.includes('--file'))).toBe(false)
  })

  it('prints the reindex, recount and purge commands without a token', async () => {
    const s = await site()
    const r = await backup(s)
    expect(await readFile(r.file, 'utf8')).toContain(
      'then run nilpress reindex, nilpress counters recount and nilpress cache purge.',
    )
    const restored = await cli(s, ['restore', r.file], s.target)
    expect(restored.code).toBe(0)
    expect(restored.stdout).toContain('nilpress reindex')
    expect(restored.stdout).toContain('nilpress counters recount')
    expect(restored.stdout).toContain('nilpress cache purge')
    expect(restored.stdout).toMatch(/Search stays empty/)
  })
})

describe('auxDatabase', () => {
  const AUX_NAME = `${DB_NAME}-aux`

  /** The site with `auxDatabase: true`, a DB_AUX binding, and an aux database with submissions. */
  async function auxSite() {
    const s = await site()
    await s.p.edit('nilpress.config.ts', (t) =>
      t.replace(
        'export default defineConfig({\n',
        'export default defineConfig({\n  auxDatabase: true,\n',
      ),
    )
    await s.p.edit('wrangler.jsonc', (t) =>
      t.replace(
        '"migrations_dir": "migrations" // nilpress migrate generate writes here\n    }\n',
        `"migrations_dir": "migrations" // nilpress migrate generate writes here\n    },\n    { "binding": "DB_AUX", "database_name": "${AUX_NAME}", "database_id": "7d1e0c2b-3a4f-4b5c-8d6e-9f0a1b2c3d4e", "migrations_dir": "migrations-aux" }\n`,
      ),
    )
    const aux = join(s.p.dir, 'aux.sqlite')
    const db = new DatabaseSync(aux)
    db.exec(`
      CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO d1_migrations (name) VALUES ('0001_initial-schema.sql');
      CREATE TABLE f_quote_request (id TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL, note TEXT, page TEXT, country TEXT, name TEXT, message TEXT, photos TEXT, PRIMARY KEY (id));
      CREATE INDEX ix_f_quote_request__status ON f_quote_request (status);
      INSERT INTO f_quote_request (id, created_at, status, name, message) VALUES
        ('s1', '2026-11-28T01:00:00.000Z', 'new', 'Pat O''Brien', 'A quote, please'),
        ('s2', '2026-11-28T02:00:00.000Z', 'done', 'Lan', 'Tủ bếp 🏮');
      CREATE TABLE np_login_attempts (key TEXT NOT NULL, failures INTEGER NOT NULL, window_start TEXT NOT NULL, locked_until TEXT, PRIMARY KEY (key));
      INSERT INTO np_login_attempts (key, failures, window_start) VALUES ('ip:x', 2, '2026-11-28T00:00:00.000Z');
    `)
    db.close()
    const targets = {
      main: join(s.p.dir, 'target.sqlite'),
      aux: join(s.p.dir, 'target-aux.sqlite'),
    }
    const sources = { [DB_NAME]: s.source, [AUX_NAME]: aux }
    const restoreInto = { [DB_NAME]: targets.main, [AUX_NAME]: targets.aux }
    return { ...s, aux, targets, sources, restoreInto }
  }

  const run = (s: Site, argv: string[], map: Record<string, string>) =>
    cli(s, argv, s.source, { FAKE_D1_DATABASES: JSON.stringify(map) })

  it('writes one file per database, each restorable into its own empty database', async () => {
    const s = await auxSite()
    const r = await run(s, ['backup'], s.sources)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const files = (await readdir(join(s.p.dir, 'backups'))).sort()
    expect(files).toHaveLength(2)
    expect(files[0]).toMatch(/^example-co-\d{8}-\d{6}\.sql$/)
    expect(files[1]).toMatch(/^example-co-aux-\d{8}-\d{6}\.sql$/)
    const [mainFile, auxFile] = files.map((f) => join(s.p.dir, 'backups', f)) as [string, string]
    expect(await readFile(mainFile, 'utf8')).toMatch(
      /^-- nilpress-backup: .* binding=DB database=example-co /m,
    )
    const auxText = await readFile(auxFile, 'utf8')
    expect(auxText).toMatch(/^-- nilpress-backup: .* binding=DB_AUX database=example-co-aux /m)
    expect(auxText).toMatch(/INSERT INTO "?f_quote_request/)
    expect(auxText).not.toMatch(/INSERT INTO "?np_login_attempts/)
    expect(r.stdout).toContain('backups/example-co-aux-')

    const main = await run(s, ['restore', mainFile], s.restoreInto)
    expect(main.stderr).toBe('')
    expect(main.code).toBe(0)
    expect(main.stdout).toContain('nilpress reindex')
    expectSameRows(s.source, s.targets.main)

    const aux = await run(s, ['restore', auxFile], s.restoreInto)
    expect(aux.stderr).toBe('')
    expect(aux.code).toBe(0)
    expect(aux.stdout).toContain(AUX_NAME)
    expect(aux.stdout).not.toContain('nilpress reindex')
    for (const t of ['f_quote_request', 'd1_migrations']) {
      expect({ t, rows: rowsOf(s.targets.aux, t) }).toEqual({ t, rows: rowsOf(s.aux, t) })
    }
    expect(rowsOf(s.targets.aux, 'f_quote_request')).toHaveLength(2)
  })

  it('names the aux file after --output', async () => {
    const s = await auxSite()
    const r = await run(s, ['backup', '--output', 'out.sql'], s.sources)
    expect(r.code).toBe(0)
    expect(await readFile(join(s.p.dir, 'out.sql'), 'utf8')).toContain('binding=DB ')
    expect(await readFile(join(s.p.dir, 'out-aux.sql'), 'utf8')).toContain('binding=DB_AUX ')
  })

  it('restore --db overrides the binding of the header', async () => {
    const s = await auxSite()
    await run(s, ['backup', '--output', 'out.sql'], s.sources)
    const into = { [DB_NAME]: s.targets.main, [AUX_NAME]: s.targets.aux }
    const r = await run(s, ['restore', 'out-aux.sql', '--db', 'main'], into)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(rowsOf(s.targets.main, 'f_quote_request')).toHaveLength(2)
    const bad = await run(s, ['restore', 'out-aux.sql', '--db', 'other'], into)
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('--db')
  })
})
