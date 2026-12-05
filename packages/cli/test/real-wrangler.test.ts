import { randomUUID } from 'node:crypto'
import { readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { spawnWrangler, type WranglerResult } from '../src/wrangler.ts'
import { makeProject, runCli, type TempProject } from './helpers/project.ts'

// Runs the pinned wrangler (examples/starter's) against local D1 only: `--local`, metrics off,
// never a remote account. It checks that the fake wrangler fails where local D1 fails, and that a
// backup survives a round trip through the real thing.

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '../../..')
const STARTER = join(ROOT, 'examples/starter')
const FAKE = join(here, 'fixtures/fake-wrangler-sqlite.mjs')
const SCHEMA = join(STARTER, 'migrations/0001_initial-schema.sql')
/** `database_name` of the DB binding in the site-basic fixture. */
const DB_NAME = 'example-co'
const TRANSIENT = ['np_sessions', 'np_webauthn_challenges', 'np_login_attempts', 'np_purge_queue']
const FTS_SHADOW = /_(data|idx|content|docsize|config)$/

const projects: TempProject[] = []
afterEach(async () => {
  await Promise.all(projects.splice(0).map((p) => p.cleanup()))
})

/** A site-basic project whose `node_modules/wrangler` is the starter's real wrangler. */
async function project() {
  const p = await makeProject()
  projects.push(p)
  const wrangler = await realpath(join(STARTER, 'node_modules/wrangler'))
  await symlink(wrangler, join(p.dir, 'node_modules/wrangler'), 'dir')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_LOG_PATH: join(p.dir, 'wrangler-logs'),
  }
  delete env.NILPRESS_WRANGLER_BIN
  const exec = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnWrangler(['d1', 'execute', DB_NAME, '--local', ...args], {
      cwd: p.dir,
      env: { ...env, ...extra },
    })
  return { p, env, exec }
}

const text = (r: WranglerResult) => `${r.stdout}\n${r.stderr}`

type Row = Record<string, unknown>

/** The rows of each statement of `sql`, read with `--json --command`. */
async function select(
  exec: (args: string[]) => Promise<WranglerResult>,
  sql: string,
): Promise<Row[][]> {
  const r = await exec(['--json', '--command', sql])
  expect({ code: r.code, output: r.code === 0 ? '' : text(r) }).toEqual({ code: 0, output: '' })
  return (JSON.parse(r.stdout) as { results: Row[] }[]).map((part) => part.results)
}

/**
 * Every data table (not virtual, FTS shadow, internal or transient) with `SELECT *, hex(<each
 * text column>)` of its rows, in rowid order.
 */
async function snapshot(
  exec: (args: string[]) => Promise<WranglerResult>,
): Promise<Record<string, Row[]>> {
  const [master = []] = await select(
    exec,
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name",
  )
  const tables = master
    .filter((t) => !/^\s*CREATE\s+VIRTUAL/i.test(String(t.sql)))
    .map((t) => String(t.name))
    .filter((name) => !FTS_SHADOW.test(name) && !/^(sqlite_|_cf_)/.test(name))
    .filter((name) => !TRANSIENT.includes(name))
  const out: Record<string, Row[]> = {}
  for (let i = 0; i < tables.length; i += 50) {
    const group = tables.slice(i, i + 50)
    const columns = await select(exec, group.map((t) => `PRAGMA table_info("${t}")`).join('; '))
    const reads = group.map((t, j) => {
      const hexes = (columns[j] ?? [])
        .filter((c) => /TEXT/i.test(String(c.type)))
        .map((c) => `, hex("${c.name}") AS "hex(${c.name})"`)
        .join('')
      return `SELECT *${hexes} FROM "${t}" ORDER BY rowid`
    })
    const rows = await select(exec, reads.join('; '))
    group.forEach((t, j) => {
      out[t] = rows[j] ?? []
    })
  }
  return out
}

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`
const hexOf = (s: string) => Buffer.from(s, 'utf8').toString('hex').toUpperCase()

describe('real wrangler (local D1)', { timeout: 300_000 }, () => {
  it('fake parity', async () => {
    const { p, exec } = await project()
    const nul = join(p.dir, 'nul.sql')
    await writeFile(nul, "SELECT 'a\u0000b';\n")
    const terms = (n: number) =>
      Array.from({ length: n }, (_, i) => `SELECT ${i}`).join(' UNION ALL ')
    const doubles: [string, NodeJS.ProcessEnv][] = [
      ['real', {}],
      ['fake', { NILPRESS_WRANGLER_BIN: FAKE, FAKE_D1_DATABASE: join(p.dir, 'fake.sqlite') }],
    ]
    for (const [which, extra] of doubles) {
      const five = await exec(['--json', '--command', terms(5)], extra)
      const six = await exec(['--json', '--command', terms(6)], extra)
      const file = await exec(['--file', nul], extra)
      expect({ which, five: five.code, six: six.code, file: file.code }).toEqual({
        which,
        five: 0,
        six: 1,
        file: 1,
      })
      expect(JSON.parse(five.stdout)[0].results).toHaveLength(5)
      expect(text(six)).toContain('too many terms in compound SELECT')
      expect(text(file)).toContain('unrecognized token')
    }
  })

  it('backup and restore round trip on local D1', async () => {
    const { p, env, exec } = await project()
    const schema = await exec(['--file', SCHEMA])
    expect({ code: schema.code, output: schema.code === 0 ? '' : text(schema) }).toEqual({
      code: 0,
      output: '',
    })

    const vietnamese = 'Bếp Việt: tủ bếp gỗ sồi đỏ'
    const unit = 'Tủ bếp 🏮 ánh đèn. '
    // A U+0000 inside the large value sends the hex split path through real local D1.
    const part = unit.repeat(Math.ceil(60_000 / Buffer.byteLength(unit, 'utf8')))
    const long = `${part}\u0000${part}`
    expect(Buffer.byteLength(long, 'utf8')).toBeGreaterThanOrEqual(120_000)
    const user = (id: string, name: string, hash = 'NULL') =>
      `INSERT INTO np_users (id, email, name, password_hash, disabled, created_at) VALUES ('${id}', '${id}@example.com', ${name}, ${hash}, 0, '2026-11-28T00:00:00.000Z');`
    const rows = [
      user('nfc', quote(vietnamese), quote(vietnamese.normalize('NFD'))),
      user('quotes', quote(`O'Brien said "hi"; then left; '' "" ;`)),
      user('crlf', quote('line one\r\nline two\r\n')),
      user('c0', quote('a\u0001b\u001fc')),
      user('nul', `CAST(X'${hexOf('before\u0000after')}' AS TEXT)`),
      // 120 KB does not fit in one statement: an INSERT, then UPDATEs that append the U+0000 (as
      // hex, since a raw U+0000 in SQL text fails) and the rest.
      user('long', quote(part)),
      `UPDATE np_users SET name = name || CAST(X'00' AS TEXT) WHERE id = 'long';`,
      `UPDATE np_users SET name = name || ${quote(part)} WHERE id = 'long';`,
    ]
    await writeFile(join(p.dir, 'rows.sql'), `${rows.join('\n')}\n`)
    const inserted = await exec(['--file', join(p.dir, 'rows.sql')])
    expect({ code: inserted.code, output: inserted.code === 0 ? '' : text(inserted) }).toEqual({
      code: 0,
      output: '',
    })

    const before = await snapshot(exec)
    const users = new Map((before.np_users ?? []).map((u) => [u.id, u]))
    expect(users.size).toBe(6)
    expect(users.get('nul')?.['hex(name)']).toBe(hexOf('before\u0000after'))
    expect(users.get('c0')?.['hex(name)']).toBe(hexOf('a\u0001b\u001fc'))
    expect(users.get('nfc')?.['hex(password_hash)']).toBe(hexOf(vietnamese.normalize('NFD')))
    expect(users.get('long')?.['hex(name)']).toBe(hexOf(long))

    const stdin = () => {
      const s = new PassThrough()
      s.end()
      return s
    }
    const backup = await runCli(['backup', '--local', '--output', 'out.sql'], {
      cwd: p.dir,
      env,
      stdin: stdin(),
    })
    expect(backup.stderr).toBe('')
    expect(backup.code).toBe(0)
    const file = await readFile(join(p.dir, 'out.sql'), 'utf8')
    expect(file).toContain("CAST(X'")
    expect(file).not.toContain('\u0000')

    const restore = await runCli(
      ['restore', 'out.sql', '--local', '--force', '--confirm-db', DB_NAME],
      { cwd: p.dir, env, stdin: stdin() },
    )
    expect(restore.stderr).toBe('')
    expect(restore.code).toBe(0)
    expect(restore.stdout).toContain('will be dropped')

    expect(await snapshot(exec)).toEqual(before)
  })

  it('replacing the TODO id keeps local data', async () => {
    const { p, exec } = await project()
    const withIds = (databaseId: string) =>
      p.edit('wrangler.jsonc', (t) =>
        t.replace(
          /"database_id": "[^"]*"/,
          `"database_id": "${databaseId}", "preview_database_id": "example-co-local"`,
        ),
      )
    await withIds('TODO-db-id')
    const created = await exec([
      '--command',
      "CREATE TABLE kept (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO kept (v) VALUES ('stays');",
    ])
    expect({ code: created.code, output: created.code === 0 ? '' : text(created) }).toEqual({
      code: 0,
      output: '',
    })
    await p.edit('wrangler.jsonc', (t) =>
      t.replace(/"database_id": "TODO-db-id"/, `"database_id": "${randomUUID()}"`),
    )
    const [rows = []] = await select(exec, 'SELECT v FROM kept')
    expect(rows).toEqual([{ v: 'stays' }])
  })
})
