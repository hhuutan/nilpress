import { existsSync } from 'node:fs'
import { cp, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { Io } from '../src/cli.ts'
import {
  type FakeWrangler,
  FIXTURES,
  fakeWrangler,
  makeProject,
  runCli,
  type TempProject,
} from './helpers/project.ts'
import { STARTER } from './helpers/seed.ts'

const projects: TempProject[] = []
async function site() {
  const p = await makeProject()
  projects.push(p)
  return p
}
afterEach(async () => {
  await Promise.all(projects.splice(0).map((p) => p.cleanup()))
})

const DB = 'example-co'
const SELECT = 'SELECT name FROM d1_migrations ORDER BY id'

/** A stdin that is (or is not) a terminal, answering `answer` to a prompt. */
function stdin(isTTY: boolean, answer?: string): Io['stdin'] {
  const s = new PassThrough() as PassThrough & { isTTY?: boolean }
  s.isTTY = isTTY
  if (answer !== undefined) s.end(answer)
  return s
}

const migrations = async (p: TempProject) =>
  (await readdir(join(p.dir, 'migrations'))).filter((f) => f.endsWith('.sql')).sort()

/** Adds a field line after `summary: textarea(),` and the builder import when needed. */
async function editFields(p: TempProject, fn: (fields: string) => string) {
  await p.edit('nilpress.config.ts', (text) => {
    const withImport = text.replace(
      "  textarea,\n} from '@nilpress/core'",
      "  textarea,\n  number,\n} from '@nilpress/core'",
    )
    return withImport.replace('        summary: textarea(),\n', (m) => fn(m))
  })
}

/** The fake answers for `d1 execute` (the applied migrations) and `time-travel info`. */
function appliedResponse(names: string[]) {
  return {
    argv: ['d1', 'execute'],
    stdout: JSON.stringify([
      { results: names.map((name) => ({ name })), success: true, meta: { duration: 0.1 } },
    ]),
  }
}

const generated = (p: TempProject, ...argv: string[]) =>
  runCli(['migrate', 'generate', ...argv], { cwd: p.dir })

describe('nilpress migrate generate', () => {
  it('first generate', async () => {
    const p = await site()
    const r = await generated(p)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
    const sql = await p.read('migrations/0001_initial-schema.sql')
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS c_services (')
    expect(sql).toContain('CREATE VIRTUAL TABLE IF NOT EXISTS c_services_fts')
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS f_quote_request (')
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS np_users (')
    const snap = JSON.parse(await p.read('migrations/_snapshot.json'))
    expect(snap.version).toBe(2)
    expect(snap.collections.services.table).toBe('c_services')
    expect(snap.collections.services.fields.summary).toEqual({ kind: 'textarea', localized: false })
    expect(snap.forms).toEqual({ 'quote-request': { table: 'f_quote_request' } })
    expect(r.stdout).toContain('migrations/0001_initial-schema.sql')
  })

  it('reports no schema changes', async () => {
    const p = await site()
    await generated(p)
    const before = await p.read('migrations/_snapshot.json')
    const r = await generated(p)
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('No schema changes')
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
    expect(await p.read('migrations/_snapshot.json')).toBe(before)
  })

  it('adding a field', async () => {
    const p = await site()
    await generated(p)
    await editFields(p, (m) => `${m}        subtitle: text(),\n`)
    const r = await generated(p)
    expect(r.code).toBe(0)
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql', '0002_schema-update.sql'])
    const sql = await p.read('migrations/0002_schema-update.sql')
    expect(sql).toContain('ALTER TABLE c_services ADD COLUMN "subtitle" TEXT;')
    expect(sql).toContain('ALTER TABLE c_services__draft ADD COLUMN "subtitle" TEXT;')
    expect(sql).not.toContain('CREATE TABLE')
    const snap = JSON.parse(await p.read('migrations/_snapshot.json'))
    expect(snap.collections.services.fields.subtitle).toEqual({ kind: 'text', localized: false })
  })

  it('names the migration with --name and checks the name', async () => {
    const p = await site()
    await generated(p)
    await editFields(p, (m) => `${m}        subtitle: text(),\n`)
    const bad = await generated(p, '--name', 'Add Subtitle')
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('--name')
    const r = await generated(p, '--name', 'add-subtitle')
    expect(r.code).toBe(0)
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql', '0002_add-subtitle.sql'])
  })

  it('upgrades a version-1 snapshot without writing a migration', async () => {
    const p = await site()
    await generated(p)
    const snap = JSON.parse(await p.read('migrations/_snapshot.json'))
    await p.write(
      'migrations/_snapshot.json',
      `${JSON.stringify({ version: 1, tables: snap.tables }, null, 2)}\n`,
    )
    const r = await generated(p)
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('No schema changes')
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
    expect(JSON.parse(await p.read('migrations/_snapshot.json'))).toEqual(snap)
  })

  it('rejects a snapshot that is not one', async () => {
    const p = await site()
    await p.write('migrations/_snapshot.json', '{"tables": 3}\n')
    const r = await generated(p)
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('migrations/_snapshot.json')
    expect(existsSync(join(p.dir, 'migrations/0001_initial-schema.sql'))).toBe(false)
  })

  it('the drop refusal mentions renames.json', async () => {
    const p = await site()
    await generated(p)
    await editFields(p, () => '')
    const refused = await generated(p)
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('migrations/renames.json')
  })

  it('removing a field', async () => {
    const p = await site()
    await generated(p)
    const snap = await p.read('migrations/_snapshot.json')
    await editFields(p, () => '')
    const refused = await generated(p)
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('column summary will be dropped from c_services')
    expect(refused.stderr).toContain('--allow-destructive')
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
    expect(await p.read('migrations/_snapshot.json')).toBe(snap)

    const r = await generated(p, '--allow-destructive')
    expect(r.code).toBe(0)
    const sql = await p.read('migrations/0002_schema-update.sql')
    expect(sql).toContain('ALTER TABLE c_services DROP COLUMN "summary";')
    expect(sql).toContain('-- WARNING: column summary will be dropped from c_services')
    expect(r.stdout).toContain('column summary will be dropped from c_services')
  })

  it('manual entries', async () => {
    const p = await site()
    const wrangler = fakeWrangler(p.dir)
    await editFields(p, (m) => `${m}        price: number(),\n`)
    await generated(p)
    await p.edit('nilpress.config.ts', (t) =>
      t.replace('price: number()', 'price: number({ integer: true })'),
    )
    const refused = await generated(p)
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('c_services.price')
    expect(refused.stderr).toContain('--write-manual')
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])

    const r = await generated(p, '--write-manual')
    expect(r.code).toBe(0)
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql', '0002_schema-update.sql'])
    const sql = await p.read('migrations/0002_schema-update.sql')
    expect(sql).toMatch(/^-- MANUAL: c_services\.price: /m)
    expect(r.stdout).toContain('edit migrations/0002_schema-update.sql before applying')

    const again = await generated(p)
    expect(again.code).toBe(0)
    expect(again.stdout).toContain('No schema changes')

    await wrangler.respond([appliedResponse(['0001_initial-schema.sql'])])
    const apply = await runCli(['migrate', 'apply', '--local'], {
      cwd: p.dir,
      env: wrangler.env,
    })
    expect(apply.code).toBe(1)
    expect(apply.stderr).toContain('migrations/0002_schema-update.sql')
    expect(apply.stderr).toContain('-- MANUAL:')
    const calls = await wrangler.calls()
    expect(calls.some((c) => c.argv.includes('migrations'))).toBe(false)
  })
})

/**
 * A site made from the starter before its row-scaling migration: today's config, with the
 * migrations before `0007` and the snapshot they left (`fixtures/starter-previous-snapshot.json`).
 */
describe('nilpress migrate generate on the previous starter', () => {
  const FIRST_NEW = '0007'
  let dir = ''
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('generate on the previous starter snapshot writes one migration with the sort indexes, the copies, the counters and their backfills, and the index warning', async () => {
    dir = await mkdtemp(join(tmpdir(), 'nilpress-cli-starter-'))
    for (const name of ['nilpress.config.ts', 'package.json', 'wrangler.jsonc', 'migrations-aux']) {
      await cp(join(STARTER, name), join(dir, name), { recursive: true })
    }
    await symlink(join(STARTER, 'node_modules'), join(dir, 'node_modules'), 'dir')
    const old = (await readdir(join(STARTER, 'migrations')))
      .filter((f) => f.endsWith('.sql') && f < FIRST_NEW)
      .sort()
    for (const f of old) await cp(join(STARTER, 'migrations', f), join(dir, 'migrations', f))
    await cp(
      join(FIXTURES, 'starter-previous-snapshot.json'),
      join(dir, 'migrations/_snapshot.json'),
    )
    const aux = await readdir(join(dir, 'migrations-aux'))

    const r = await runCli(['migrate', 'generate', '--name', 'row-scaling'], { cwd: dir })
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const file = `${FIRST_NEW}_row-scaling.sql`
    const files = (await readdir(join(dir, 'migrations'))).filter((f) => f.endsWith('.sql')).sort()
    expect(files).toEqual([...old, file])
    expect(await readdir(join(dir, 'migrations-aux'))).toEqual(aux)

    const sql = await readFile(join(dir, 'migrations', file), 'utf8')
    const at = (part: string) => {
      expect(sql).toContain(part)
      return sql.indexOf(part)
    }
    const table = at('CREATE TABLE IF NOT EXISTS np_counters ')
    const column = at('ALTER TABLE c_projects_locales ADD COLUMN "main__created_at" TEXT;')
    const copies = at('UPDATE c_projects_locales SET main__created_at = (SELECT created_at')
    const counters = at("INSERT INTO np_counters (collection, key, n) SELECT 'projects'")
    const copyIndex = at('CREATE INDEX IF NOT EXISTS ix_c_projects_locales__locale_main__created')
    at('CREATE INDEX IF NOT EXISTS ix_c_projects__created_at_id ON c_projects ')
    at('CREATE INDEX IF NOT EXISTS ix_c_projects__featured_created_at_id ON c_projects ')
    // Filled once the columns and the table exist, and before the indexes on the columns do.
    expect([table, column, copies, counters, copyIndex]).toEqual(
      [table, column, copies, counters, copyIndex].sort((a, b) => a - b),
    )

    // The warnings are in the file and in the output.
    const indexes = sql.match(/^CREATE INDEX /gm)?.length
    for (const warning of [
      `new indexes on existing tables (${indexes}): creating one writes about one row per row`,
      'fills copied columns: writes one row per row of c_projects_locales',
    ]) {
      expect(sql).toContain(`-- WARNING: ${warning}`)
      expect(r.stdout).toContain(warning)
    }
    expect(sql).not.toContain('-- MANUAL:')
    expect(sql).not.toContain('-- nilpress: destructive')

    // It applies after the earlier migrations, on a database that holds an entry.
    const db = new DatabaseSync(':memory:')
    for (const f of old) db.exec(await readFile(join(dir, 'migrations', f), 'utf8'))
    db.exec(
      "INSERT INTO c_projects (id, created_at, published_at) VALUES ('p1', 'c', 'p');" +
        "INSERT INTO c_projects_locales (entry_id, locale) VALUES ('p1', 'en')",
    )
    db.exec(sql)
    expect(
      db
        .prepare('SELECT main__created_at AS c, main__published_at AS p FROM c_projects_locales')
        .get(),
    ).toEqual({ c: 'c', p: 'p' })
    expect(
      db
        .prepare("SELECT key FROM np_counters WHERE collection = 'projects' AND n = 1 ORDER BY key")
        .all(),
    ).toEqual([{ key: 'locale:en' }, { key: 'published' }, { key: 'total' }])
    db.close()
  })
})

describe('nilpress migrate apply', () => {
  async function twoMigrations() {
    const p = await site()
    await generated(p)
    await editFields(p, (m) => `${m}        subtitle: text(),\n`)
    await generated(p)
    return { p, wrangler: fakeWrangler(p.dir) }
  }

  const apply = (p: TempProject, wrangler: FakeWrangler, argv: string[], input?: Io['stdin']) =>
    runCli(['migrate', 'apply', ...argv], {
      cwd: p.dir,
      env: wrangler.env,
      ...(input ? { stdin: input } : {}),
    })

  it('pending files', async () => {
    const { p, wrangler } = await twoMigrations()
    await wrangler.respond([appliedResponse(['0001_initial-schema.sql'])])
    const r = await apply(p, wrangler, ['--local'])
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('0002_schema-update.sql')
    expect(r.stdout).not.toContain('0001_initial-schema.sql')
    const calls = await wrangler.calls()
    expect(calls.map((c) => c.argv)).toEqual([
      ['d1', 'execute', DB, '--local', '--json', '--command', SELECT],
      ['d1', 'migrations', 'apply', DB, '--local'],
    ])
    expect(calls[1]?.env.CI).toBe('1')
  })

  it('treats a missing d1_migrations table as nothing applied', async () => {
    const { p, wrangler } = await twoMigrations()
    await wrangler.respond([
      {
        argv: ['d1', 'execute'],
        code: 1,
        stderr: '✘ [ERROR] no such table: d1_migrations: SQLITE_ERROR\n',
      },
    ])
    const r = await apply(p, wrangler, [])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('0001_initial-schema.sql')
    expect(r.stdout).toContain('0002_schema-update.sql')
    const calls = await wrangler.calls()
    expect(calls.map((c) => c.argv[c.argv.length - 1])).toEqual([SELECT, '--local'])
  })

  it('stops when wrangler cannot list the applied migrations', async () => {
    const { p, wrangler } = await twoMigrations()
    await wrangler.respond([{ argv: ['d1', 'execute'], code: 1, stderr: 'Not logged in.\n' }])
    const r = await apply(p, wrangler, ['--local'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('Not logged in.')
    expect((await wrangler.calls()).length).toBe(1)
  })

  it('has nothing to do when every migration is applied', async () => {
    const { p, wrangler } = await twoMigrations()
    await wrangler.respond([appliedResponse(['0001_initial-schema.sql', '0002_schema-update.sql'])])
    const r = await apply(p, wrangler, ['--local'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('No pending migrations')
    expect((await wrangler.calls()).length).toBe(1)
  })

  it('reports a failed wrangler apply', async () => {
    const { p, wrangler } = await twoMigrations()
    await wrangler.respond([
      appliedResponse([]),
      { argv: ['d1', 'migrations', 'apply'], code: 1, stderr: 'SQLITE_ERROR: boom\n' },
    ])
    const r = await apply(p, wrangler, ['--local'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('SQLITE_ERROR: boom')
  })

  it('rejects --local with --remote', async () => {
    const { p, wrangler } = await twoMigrations()
    const r = await apply(p, wrangler, ['--local', '--remote'])
    expect(r.code).toBe(2)
    expect((await wrangler.calls()).length).toBe(0)
  })

  it('says --local is the default in its help', async () => {
    const r = await runCli(['migrate', 'apply', '--help'], { cwd: '/' })
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/--local.*default/i)
    expect(r.stdout).toContain('--remote')
    expect(r.stdout).toContain('--yes')
  })

  describe('remote apply', () => {
    const BOOKMARK = '00000085-0000024c-00004e05-7f0e8b2a5e3c4d1f9a6b8c0d2e4f6a8b'
    const timeTravel = (stdout: string, code = 0) => ({
      argv: ['d1', 'time-travel', 'info'],
      stdout,
      code,
    })

    it('refuses without a terminal or --yes', async () => {
      const { p, wrangler } = await twoMigrations()
      await wrangler.respond([
        appliedResponse(['0001_initial-schema.sql']),
        timeTravel(JSON.stringify({ bookmark: BOOKMARK })),
      ])
      const r = await apply(p, wrangler, ['--remote'], stdin(false))
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('--yes')
      const calls = await wrangler.calls()
      expect(calls.some((c) => c.argv[1] === 'migrations')).toBe(false)
    })

    it('applies with --yes after printing the bookmark and the restore command', async () => {
      const { p, wrangler } = await twoMigrations()
      await wrangler.respond([
        appliedResponse(['0001_initial-schema.sql']),
        timeTravel(JSON.stringify({ bookmark: BOOKMARK, timestamp: '2026-11-28T08:00:00Z' })),
      ])
      const r = await apply(p, wrangler, ['--remote', '--yes'], stdin(false))
      expect(r.stderr).toBe('')
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('0002_schema-update.sql')
      expect(r.stdout).toContain(BOOKMARK)
      expect(r.stdout).toContain(`wrangler d1 time-travel restore ${DB} --bookmark ${BOOKMARK}`)
      const calls = await wrangler.calls()
      expect(calls.map((c) => c.argv)).toEqual([
        ['d1', 'execute', DB, '--remote', '--json', '--command', SELECT],
        ['d1', 'time-travel', 'info', DB, '--json'],
        ['d1', 'migrations', 'apply', DB, '--remote'],
      ])
    })

    it('asks in a terminal and stops on no', async () => {
      const { p, wrangler } = await twoMigrations()
      await wrangler.respond([
        appliedResponse(['0001_initial-schema.sql']),
        timeTravel(JSON.stringify({ bookmark: BOOKMARK })),
      ])
      const no = await apply(p, wrangler, ['--remote'], stdin(true, 'n\n'))
      expect(no.code).toBe(1)
      expect(no.stderr).toContain('[y/N]')
      expect((await wrangler.calls()).some((c) => c.argv[1] === 'migrations')).toBe(false)

      const yes = await apply(p, wrangler, ['--remote'], stdin(true, 'y\n'))
      expect(yes.code).toBe(0)
      expect((await wrangler.calls()).at(-1)?.argv).toEqual([
        'd1',
        'migrations',
        'apply',
        DB,
        '--remote',
      ])
    })

    it('aborts when the bookmark cannot be read', async () => {
      for (const answer of [
        timeTravel('not json'),
        timeTravel(JSON.stringify({ bookmark: 42 })),
        timeTravel('', 1),
      ]) {
        const { p, wrangler } = await twoMigrations()
        await wrangler.respond([appliedResponse(['0001_initial-schema.sql']), answer])
        const r = await apply(p, wrangler, ['--remote', '--yes'])
        expect(r.code).toBe(1)
        expect(r.stderr).toContain('Time Travel bookmark')
        const calls = await wrangler.calls()
        expect(calls.some((c) => c.argv[1] === 'migrations')).toBe(false)
      }
    })
  })
})

describe('renames and removals', () => {
  const renameServices = (p: TempProject) =>
    p.edit('nilpress.config.ts', (t) =>
      t.replace("defineCollection('services'", "defineCollection('offerings'"),
    )

  it('consumes renames.json', async () => {
    const p = await site()
    await generated(p)
    await renameServices(p)
    await p.write('migrations/renames.json', '{ "collections": { "services": "offerings" } }\n')
    const r = await generated(p)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql', '0002_schema-update.sql'])
    const sql = await p.read('migrations/0002_schema-update.sql')
    expect(sql).toMatch(/^-- nilpress: renames$/m)
    expect(sql).not.toMatch(/^-- nilpress: destructive$/m)
    expect(sql).toContain('ALTER TABLE c_services RENAME TO c_offerings;')
    expect(sql).not.toContain('DROP TABLE IF EXISTS c_services;')
    expect(sql).toContain(
      "INSERT OR IGNORE INTO np_purge_queue (tag, enqueued_at, attempts) VALUES ('www.example.com:all',",
    )
    expect(sql.indexOf("UPDATE np_entry_paths SET collection = 'offerings'")).toBeLessThan(
      sql.indexOf('ALTER TABLE c_services RENAME TO'),
    )
    expect(r.stdout).toContain('nilpress reindex --collection offerings')
    expect(r.stdout).toContain('nilpress paths reconcile')
    expect(existsSync(join(p.dir, 'migrations/renames.json'))).toBe(false)
    // Both migrations run on SQLite, and the rows follow the rename.
    const db = new DatabaseSync(':memory:')
    db.exec(await p.read('migrations/0001_initial-schema.sql'))
    db.exec(
      "INSERT INTO c_services (id) VALUES ('e1'); INSERT INTO np_entry_paths (collection, entry_id, locale, path) VALUES ('services', 'e1', 'en', '/services/a'); INSERT INTO np_role_permissions (role_id, permission) VALUES ('r', 'services.update')",
    )
    db.exec(sql)
    expect(db.prepare('SELECT id FROM c_offerings').all()).toEqual([{ id: 'e1' }])
    expect(db.prepare('SELECT collection FROM np_entry_paths').all()).toEqual([
      { collection: 'offerings' },
    ])
    expect(db.prepare('SELECT permission FROM np_role_permissions').all()).toEqual([
      { permission: 'offerings.update' },
    ])
    db.close()
    const snap = JSON.parse(await p.read('migrations/_snapshot.json'))
    expect(Object.keys(snap.collections)).toContain('offerings')
    expect(Object.keys(snap.collections)).not.toContain('services')

    const again = await generated(p)
    expect(again.code).toBe(0)
    expect(again.stdout).toContain('No schema changes')
  })

  it('keeps the entries it did not use', async () => {
    const p = await site()
    await generated(p)
    await p.edit('nilpress.config.ts', (t) => t.replace('summary: textarea()', 'intro: textarea()'))
    await p.write(
      'migrations/renames.json',
      `${JSON.stringify({ fields: { 'services.summary': 'services.intro' }, forms: {} })}\n`,
    )
    const r = await generated(p)
    expect(r.code).toBe(0)
    const sql = await p.read('migrations/0002_schema-update.sql')
    expect(sql).toContain('ALTER TABLE c_services RENAME COLUMN "summary" TO "intro";')
    expect(sql).toContain('ALTER TABLE c_services__draft RENAME COLUMN "summary" TO "intro";')
    expect(sql).not.toContain('np_purge_queue')
    expect(existsSync(join(p.dir, 'migrations/renames.json'))).toBe(false)
  })

  it('treats moving a field from localized to shared as destructive', async () => {
    const p = await site()
    await generated(p)
    await p.edit('nilpress.config.ts', (t) =>
      t.replace('summary: textarea()', 'summary: textarea({ localized: true })'),
    )
    const forward = await generated(p)
    expect(forward.code).toBe(0)
    const sql2 = await p.read('migrations/0002_schema-update.sql')
    expect(sql2).not.toMatch(/^-- nilpress: destructive$/m)
    expect(sql2).toContain('ALTER TABLE c_services DROP COLUMN "summary";')

    await p.edit('nilpress.config.ts', (t) =>
      t
        .replace('summary: textarea({ localized: true })', 'summary: textarea()')
        .replace("defineForm('quote-request'", "defineForm('quote'"),
    )
    const text = '{ "forms": { "quote-request": "quote" } }\n'
    await p.write('migrations/renames.json', text)
    const snap = await p.read('migrations/_snapshot.json')
    const refused = await generated(p)
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('services.summary becomes shared')
    expect(refused.stderr).toContain('--allow-destructive')
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql', '0002_schema-update.sql'])
    expect(await p.read('migrations/_snapshot.json')).toBe(snap)
    expect(await p.read('migrations/renames.json')).toBe(text)

    const r = await generated(p, '--allow-destructive')
    expect(r.code).toBe(0)
    const sql3 = await p.read('migrations/0003_schema-update.sql')
    expect(sql3).toMatch(/^-- nilpress: destructive$/m)
    expect(sql3).toMatch(/^-- nilpress: renames$/m)
    expect(sql3).toContain('ALTER TABLE c_services ADD COLUMN "summary" TEXT;')
    expect(existsSync(join(p.dir, 'migrations/renames.json'))).toBe(false)
  })

  it('rejects a typo', async () => {
    const p = await site()
    await generated(p)
    await renameServices(p)
    const snap = await p.read('migrations/_snapshot.json')
    const text = '{ "collections": { "service": "offerings" } }\n'
    await p.write('migrations/renames.json', text)
    const r = await generated(p, '--allow-destructive')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('"service"')
    expect(r.stderr).toContain('Nothing was written')
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
    expect(await p.read('migrations/_snapshot.json')).toBe(snap)
    expect(await p.read('migrations/renames.json')).toBe(text)
  })

  it('rejects a renames.json that does not parse', async () => {
    const p = await site()
    await generated(p)
    for (const text of [
      '{ "collections": ',
      '[]',
      '{ "collection": {} }',
      '{ "forms": { "a": 1 } }',
    ]) {
      await p.write('migrations/renames.json', text)
      const r = await generated(p)
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('migrations/renames.json')
      expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
    }
  })

  it('refuses renames against a version-1 snapshot', async () => {
    const p = await site()
    await generated(p)
    const snap = JSON.parse(await p.read('migrations/_snapshot.json'))
    await p.write('migrations/_snapshot.json', JSON.stringify({ version: 1, tables: snap.tables }))
    await renameServices(p)
    await p.write('migrations/renames.json', '{ "collections": { "services": "offerings" } }\n')
    const r = await generated(p)
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('once without renames to upgrade the snapshot')
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
  })

  it('refuses removals against a version-1 snapshot', async () => {
    const p = await site()
    await generated(p)
    const snap = JSON.parse(await p.read('migrations/_snapshot.json'))
    await p.write('migrations/_snapshot.json', JSON.stringify({ version: 1, tables: snap.tables }))
    await p.edit('nilpress.config.ts', (t) =>
      t.replace(/ {4}defineForm\('quote-request'[\s\S]*?\n {4}\}\),\n/, ''),
    )
    const r = await generated(p, '--allow-destructive')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('f_quote_request')
    expect(r.stderr).toContain('version-1')
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
  })

  it('cleans up a removed form and prints its attachments prefix', async () => {
    const p = await site()
    await generated(p)
    await p.edit('nilpress.config.ts', (t) =>
      t.replace(/ {4}defineForm\('quote-request'[\s\S]*?\n {4}\}\),\n/, ''),
    )
    const refused = await generated(p)
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('f_quote_request')
    const r = await generated(p, '--allow-destructive')
    expect(r.code).toBe(0)
    const sql = await p.read('migrations/0002_schema-update.sql')
    expect(sql).toMatch(/^-- nilpress: destructive$/m)
    expect(sql).toContain('np_purge_queue')
    expect(sql).toContain('DROP TABLE IF EXISTS f_quote_request;')
    expect(r.stdout).toContain('forms/quote-request/')
    expect(r.stdout).toContain('FORM_FILES')
  })

  it('cleans up a removed collection', async () => {
    const p = await site()
    await generated(p)
    await p.edit('nilpress.config.ts', (t) =>
      t.replace(
        'collections: [',
        "collections: [\n    defineCollection('notes', { fields: { title: text() } }),",
      ),
    )
    await generated(p)
    await p.edit('nilpress.config.ts', (t) =>
      t.replace("\n    defineCollection('notes', { fields: { title: text() } }),", ''),
    )
    const r = await generated(p, '--allow-destructive')
    expect(r.code).toBe(0)
    const sql = await p.read('migrations/0003_schema-update.sql')
    expect(sql).toContain("DELETE FROM np_entry_paths WHERE collection = 'notes';")
    expect(sql).toContain("DELETE FROM np_media_usage WHERE collection = 'notes';")
    expect(sql).toContain("DELETE FROM np_counters WHERE collection = 'notes';")
    expect(sql).toContain("DELETE FROM np_counter_recounts WHERE collection = 'notes';")
    expect(sql.indexOf('np_entry_paths')).toBeLessThan(sql.indexOf('DROP TABLE IF EXISTS c_notes;'))
  })

  it('a rename in the migration that creates the counters table runs, and fills them', async () => {
    const p = await site()
    await generated(p)
    // The site as a version without the counters left it.
    const initial = (await p.read('migrations/0001_initial-schema.sql'))
      .split('\n')
      .filter((line) => !line.includes('np_counter'))
      .join('\n')
    const snap = JSON.parse(await p.read('migrations/_snapshot.json'))
    snap.tables = snap.tables.filter((t: { name: string }) => !t.name.startsWith('np_counter'))
    await p.write('migrations/_snapshot.json', JSON.stringify(snap))
    await renameServices(p)
    await p.write('migrations/renames.json', '{ "collections": { "services": "offerings" } }\n')
    const r = await generated(p)
    expect(r.code).toBe(0)
    const db = new DatabaseSync(':memory:')
    db.exec(initial)
    db.exec("INSERT INTO c_services (id) VALUES ('e1')")
    db.exec(await p.read('migrations/0002_schema-update.sql'))
    expect(
      db.prepare("SELECT collection, n FROM np_counters WHERE key = 'total' AND n > 0").all(),
    ).toEqual([{ collection: 'offerings', n: 1 }])
    db.close()
  })
})

describe('backups before risky migrations', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const FAKE = join(here, 'fixtures/fake-wrangler-sqlite.mjs')

  /** A site whose database (SQLite, through the fake) has 0001 applied, and a pending 0002. */
  async function pending(sql: string) {
    const p = await site()
    await generated(p)
    const file = join(p.dir, 'd1.sqlite')
    const db = new DatabaseSync(file)
    db.exec(await p.read('migrations/0001_initial-schema.sql'))
    db.exec(
      "CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP); INSERT INTO d1_migrations (name) VALUES ('0001_initial-schema.sql');",
    )
    db.close()
    await p.write('migrations/0002_hand-written.sql', sql)
    const log = join(p.dir, 'd1.log')
    const env = { NILPRESS_WRANGLER_BIN: FAKE, FAKE_D1_DATABASE: file, FAKE_D1_LOG: log }
    const calls = async () =>
      (await readFile(log, 'utf8').catch(() => ''))
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as { argv: string[]; sql?: string })
    const run = (argv: string[], extra: Record<string, string> = {}) =>
      runCli(['migrate', 'apply', ...argv], {
        cwd: p.dir,
        env: { ...env, ...extra },
        stdin: stdin(false),
      })
    return { p, run, calls }
  }

  /** The calls as steps: the pending query, time-travel, backup reads, migrations apply. */
  const steps = (calls: { argv: string[]; sql?: string }[]) =>
    calls.map((c) =>
      c.argv[1] === 'time-travel'
        ? 'time-travel'
        : c.argv[1] === 'migrations'
          ? `apply ${c.argv.at(-1)}`
          : c.sql === SELECT
            ? 'pending'
            : 'backup',
    )
  const collapse = (s: string[]) => s.filter((v, i) => v !== 'backup' || s[i - 1] !== 'backup')

  it('backs up before a risky apply', async () => {
    const { p, run, calls } = await pending(
      '-- 0002\n-- nilpress: destructive\nALTER TABLE c_services ADD COLUMN extra TEXT;\n',
    )
    const r = await run(['--remote', '--yes'])
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(collapse(steps(await calls()))).toEqual([
      'pending',
      'time-travel',
      'backup',
      'apply --remote',
    ])
    const backups = await readdir(join(p.dir, 'backups'))
    expect(backups).toEqual([expect.stringMatching(/^example-co-\d{8}-\d{6}\.sql$/)])
    expect(r.stdout).toContain(`backups/${backups[0]}`)
    expect(r.stdout.indexOf('Time Travel bookmark')).toBeLessThan(r.stdout.indexOf('backups/'))
  })

  it('treats hand-written drops as risky', async () => {
    for (const sql of [
      'DROP TABLE x;\n',
      'drop index ix_c_services__created_at;\n',
      "UPDATE c_services SET summary = '';\n",
      'DELETE\n  FROM np_redirects;\n',
      'ALTER TABLE c_services RENAME COLUMN summary TO intro;\n',
      '-- nilpress: renames\nSELECT 1;\n',
    ]) {
      const { run, calls } = await pending(sql)
      const r = await run(['--remote', '--yes'])
      expect(r.code).toBe(0)
      expect(collapse(steps(await calls()))).toEqual([
        'pending',
        'time-travel',
        'backup',
        'apply --remote',
      ])
    }
  })

  it('ignores the words in comments and strings', async () => {
    const { p, run, calls } = await pending(
      [
        '-- DROP TABLE c_services (not really)',
        '/* UPDATE c_services SET x = 1;',
        '   DELETE FROM np_redirects */',
        "INSERT INTO np_redirects (from_path, to_path, code) VALUES ('/drop', 'UPDATE it; DELETE FROM x', 301);",
        'ALTER TABLE c_services ADD COLUMN "update" TEXT;',
        '',
      ].join('\n'),
    )
    const r = await run(['--remote', '--yes'])
    expect(r.code).toBe(0)
    expect(steps(await calls())).toEqual(['pending', 'time-travel', 'apply --remote'])
    expect(existsSync(join(p.dir, 'backups'))).toBe(false)
  })

  it('skip-backup warns', async () => {
    const { run, calls } = await pending('DROP TABLE x;\n')
    const r = await run(['--remote', '--yes', '--skip-backup'])
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/--skip-backup.*no backup/i)
    expect(steps(await calls())).toEqual(['pending', 'time-travel', 'apply --remote'])
  })

  it('failed backup aborts', async () => {
    const { p, run, calls } = await pending('DROP TABLE x;\n')
    const r = await run(['--remote', '--yes'], { FAKE_D1_FAIL: 'sqlite_master' })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('backup')
    expect(r.stderr).toContain('Nothing was applied')
    expect((await calls()).some((c) => c.argv[1] === 'migrations')).toBe(false)
    expect(existsSync(join(p.dir, 'backups')) ? await readdir(join(p.dir, 'backups')) : []).toEqual(
      [],
    )
  })

  it('warns about form submissions during the backup, refuses other changes', async () => {
    // The backup reads the rows of these small tables in one grouped call: the write follows it.
    const during = (sql: string) => ({
      FAKE_D1_AFTER: JSON.stringify({ match: 'WHERE rowid >', nth: 1, sql }),
    })
    const forms = await pending('DROP TABLE x;\n')
    const r = await forms.run(
      ['--remote', '--yes'],
      during(
        "INSERT INTO f_quote_request (id, created_at, status) VALUES ('s9', '2026-11-28T00:00:00.000Z', 'new')",
      ),
    )
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/Warning: .*f_quote_request/)
    expect(collapse(steps(await forms.calls()))).toEqual([
      'pending',
      'time-travel',
      'backup',
      'apply --remote',
    ])

    const content = await pending('DROP TABLE x;\n')
    const refused = await content.run(
      ['--remote', '--yes'],
      during("INSERT INTO d1_migrations (name) VALUES ('0009_meanwhile.sql')"),
    )
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('d1_migrations')
    expect(refused.stderr).toContain('Nothing was applied')
    expect(refused.stderr).toContain('while the site is quiet')
    expect((await content.calls()).some((c) => c.argv[1] === 'migrations')).toBe(false)
  })

  it('backs up a local database only with --backup', async () => {
    const plain = await pending('DROP TABLE x;\n')
    expect((await plain.run(['--local'])).code).toBe(0)
    expect(steps(await plain.calls())).toEqual(['pending', 'apply --local'])

    const backed = await pending('DROP TABLE x;\n')
    const r = await backed.run(['--local', '--backup'])
    expect(r.code).toBe(0)
    expect(collapse(steps(await backed.calls()))).toEqual(['pending', 'backup', 'apply --local'])

    const both = await pending('DROP TABLE x;\n')
    expect((await both.run(['--backup', '--skip-backup'])).code).toBe(2)
  })

  it('lists the backup options in the help', async () => {
    const r = await runCli(['migrate', 'apply', '--help'], { cwd: '/' })
    expect(r.stdout).toContain('--skip-backup')
    expect(r.stdout).toContain('--backup')
    const deploy = await runCli(['deploy', '--help'], { cwd: '/' })
    expect(deploy.stdout).toContain('--skip-backup')
  })
})

/** Turns `auxDatabase` on in the config and adds the `DB_AUX` binding to `wrangler.jsonc`. */
async function enableAux(p: TempProject) {
  await p.edit('nilpress.config.ts', (t) =>
    t.replace(
      'export default defineConfig({\n',
      'export default defineConfig({\n  auxDatabase: true,\n',
    ),
  )
  await p.edit('wrangler.jsonc', (t) =>
    t.replace(
      '"migrations_dir": "migrations" // nilpress migrate generate writes here\n    }\n',
      '"migrations_dir": "migrations" // nilpress migrate generate writes here\n    },\n    {\n      "binding": "DB_AUX",\n      "database_name": "example-co-aux",\n      "database_id": "7d1e0c2b-3a4f-4b5c-8d6e-9f0a1b2c3d4e",\n      "migrations_dir": "migrations-aux"\n    }\n',
    ),
  )
}

const AUX_TABLES = [
  'f_quote_request',
  'np_login_attempts',
  'np_webauthn_challenges',
  'np_purge_queue',
]
const auxMigrations = async (p: TempProject) =>
  existsSync(join(p.dir, 'migrations-aux'))
    ? (await readdir(join(p.dir, 'migrations-aux'))).filter((f) => f.endsWith('.sql')).sort()
    : []

describe('auxDatabase', () => {
  it('first generate splits the tables between the two databases', async () => {
    const p = await site()
    await enableAux(p)
    const r = await generated(p)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
    expect(await auxMigrations(p)).toEqual(['0001_initial-schema.sql'])
    const main = await p.read('migrations/0001_initial-schema.sql')
    const aux = await p.read('migrations-aux/0001_initial-schema.sql')
    expect(main).toContain('CREATE TABLE IF NOT EXISTS c_services (')
    expect(main).toContain('CREATE TABLE IF NOT EXISTS np_sessions (')
    expect(main).toContain('CREATE TABLE IF NOT EXISTS np_audit_log (')
    expect(main).not.toMatch(/\bf_/)
    for (const table of AUX_TABLES) {
      expect(main).not.toContain(`CREATE TABLE IF NOT EXISTS ${table} (`)
      expect(aux).toContain(`CREATE TABLE IF NOT EXISTS ${table} (`)
    }
    expect(aux).not.toContain('c_services')
    expect(aux).not.toContain('np_sessions')
    expect(r.stdout).toContain('migrations/0001_initial-schema.sql')
    expect(r.stdout).toContain('migrations-aux/0001_initial-schema.sql')
    expect(existsSync(join(p.dir, 'migrations-aux/_snapshot.json'))).toBe(false)
    const snap = JSON.parse(await p.read('migrations/_snapshot.json'))
    const dbOf = (name: string) => snap.tables.find((t: { name: string }) => t.name === name)?.db
    expect(dbOf('f_quote_request')).toBe('aux')
    expect(dbOf('np_purge_queue')).toBe('aux')
    expect(dbOf('c_services')).toBe('main')
    expect(dbOf('np_purge_failure')).toBe('main')

    const again = await generated(p)
    expect(again.stdout).toContain('No schema changes')
    // Each file runs on its own empty database.
    for (const sql of [main, aux]) {
      const db = new DatabaseSync(':memory:')
      db.exec(sql)
      db.close()
    }
  })

  it('numbers each directory on its own', async () => {
    const p = await site()
    await enableAux(p)
    await generated(p)
    await p.edit('nilpress.config.ts', (t) =>
      t.replace('message: textarea(),', 'message: textarea(),\n        company: text(),'),
    )
    const r = await generated(p)
    expect(r.code).toBe(0)
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
    expect(await auxMigrations(p)).toEqual(['0001_initial-schema.sql', '0002_schema-update.sql'])
    expect(await p.read('migrations-aux/0002_schema-update.sql')).toContain(
      'ALTER TABLE f_quote_request ADD COLUMN "company" TEXT;',
    )
  })

  it('refuses to move tables between databases', async () => {
    const p = await site()
    await generated(p)
    const before = await p.read('migrations/_snapshot.json')
    await enableAux(p)
    const r = await generated(p)
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(
      'moving tables between databases is not supported in v1; see https://github.com/hhuutan/nilpress/blob/main/docs/scaling.md#auxdatabase-and-why-it-cannot-be-switched-later',
    )
    expect(r.stderr).toContain('Nothing was written')
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])
    expect(await auxMigrations(p)).toEqual([])
    expect(await p.read('migrations/_snapshot.json')).toBe(before)
  })

  it('reads a version-2 snapshot without db as the main database', async () => {
    const p = await site()
    await generated(p)
    const snap = JSON.parse(await p.read('migrations/_snapshot.json'))
    for (const t of snap.tables) delete t.db
    await p.write('migrations/_snapshot.json', `${JSON.stringify(snap, null, 2)}\n`)
    const r = await generated(p)
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('No schema changes')
    expect(await migrations(p)).toEqual(['0001_initial-schema.sql'])

    await enableAux(p)
    const moved = await generated(p)
    expect(moved.code).toBe(1)
    expect(moved.stderr).toContain('moving tables between databases is not supported in v1')
  })

  it('puts the purge row of a removal in the aux migration', async () => {
    const p = await site()
    await enableAux(p)
    await generated(p)
    await p.edit('nilpress.config.ts', (t) =>
      t.replace(
        'collections: [',
        "collections: [\n    defineCollection('notes', { fields: { title: text() } }),",
      ),
    )
    await generated(p)
    await p.edit('nilpress.config.ts', (t) =>
      t.replace("\n    defineCollection('notes', { fields: { title: text() } }),", ''),
    )
    const r = await generated(p, '--allow-destructive')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const main = await p.read('migrations/0003_schema-update.sql')
    expect(main).toContain('UPDATE np_redirects SET to_path = NULL, code = 410')
    expect(main).toContain("DELETE FROM np_entry_paths WHERE collection = 'notes';")
    expect(main).toContain('DROP TABLE IF EXISTS c_notes;')
    expect(main).not.toContain('np_purge_queue')
    expect(await auxMigrations(p)).toEqual(['0001_initial-schema.sql', '0002_schema-update.sql'])
    const aux = await p.read('migrations-aux/0002_schema-update.sql')
    expect(aux).toContain(
      "INSERT OR IGNORE INTO np_purge_queue (tag, enqueued_at, attempts) VALUES ('www.example.com:all',",
    )
    expect(aux).not.toContain('np_entry_paths')
  })

  it('renames a form in the aux database', async () => {
    const p = await site()
    await enableAux(p)
    await generated(p)
    await p.edit('nilpress.config.ts', (t) =>
      t.replace("defineForm('quote-request'", "defineForm('quote'"),
    )
    await p.write('migrations/renames.json', '{ "forms": { "quote-request": "quote" } }\n')
    const r = await generated(p)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    const aux = await p.read('migrations-aux/0002_schema-update.sql')
    expect(aux).toMatch(/^-- nilpress: renames$/m)
    expect(aux).toContain('ALTER TABLE f_quote_request RENAME TO f_quote;')
    expect(aux).toContain('np_purge_queue')
    const main = await p.read('migrations/0002_schema-update.sql')
    expect(main).toContain("'forms.quote.'")
    expect(main).not.toContain('f_quote')
    expect(existsSync(join(p.dir, 'migrations/renames.json'))).toBe(false)
    // The aux migration runs on the aux database.
    const db = new DatabaseSync(':memory:')
    db.exec(await p.read('migrations-aux/0001_initial-schema.sql'))
    db.exec(
      "INSERT INTO f_quote_request (id, created_at, status, name) VALUES ('s1', 'now', 'new', 'Pat')",
    )
    db.exec(aux)
    expect(db.prepare('SELECT id FROM f_quote').all()).toEqual([{ id: 's1' }])
    db.close()
  })

  it('apply --local applies DB, then DB_AUX', async () => {
    const p = await site()
    await enableAux(p)
    await generated(p)
    const wrangler = fakeWrangler(p.dir)
    await wrangler.respond([appliedResponse([])])
    const r = await runCli(['migrate', 'apply', '--local'], { cwd: p.dir, env: wrangler.env })
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('migrations/0001_initial-schema.sql')
    expect(r.stdout).toContain('migrations-aux/0001_initial-schema.sql')
    expect((await wrangler.calls()).map((c) => c.argv)).toEqual([
      ['d1', 'execute', DB, '--local', '--json', '--command', SELECT],
      ['d1', 'migrations', 'apply', DB, '--local'],
      ['d1', 'execute', 'example-co-aux', '--local', '--json', '--command', SELECT],
      ['d1', 'migrations', 'apply', 'example-co-aux', '--local'],
    ])
  })

  it('apply --remote reads a bookmark for each database', async () => {
    const p = await site()
    await enableAux(p)
    await generated(p)
    const wrangler = fakeWrangler(p.dir)
    await wrangler.respond([
      appliedResponse([]),
      { argv: ['d1', 'time-travel', 'info'], stdout: '{"bookmark":"bm-1"}' },
    ])
    const r = await runCli(['migrate', 'apply', '--remote', '--yes'], {
      cwd: p.dir,
      env: wrangler.env,
    })
    expect(r.code).toBe(0)
    const argv = (await wrangler.calls()).map((c) => c.argv.slice(0, 4).join(' '))
    expect(argv).toEqual([
      `d1 execute ${DB} --remote`,
      `d1 time-travel info ${DB}`,
      `d1 migrations apply ${DB}`,
      'd1 execute example-co-aux --remote',
      'd1 time-travel info example-co-aux',
      'd1 migrations apply example-co-aux',
    ])
    expect(r.stdout).toContain('wrangler d1 time-travel restore example-co-aux --bookmark bm-1')
  })
})
