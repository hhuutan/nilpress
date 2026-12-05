#!/usr/bin/env node
// A stand-in for wrangler that runs `d1 execute` against a node:sqlite database file, through the
// D1 shim (scripts/budgets/d1-shim.mjs). It never talks to Cloudflare. Used as
// NILPRESS_WRANGLER_BIN by the backup and restore tests.
//
// Commands:
// - `d1 execute <db> [--local|--remote] --json --command <sql>`: runs each statement of <sql> and
//   prints wrangler's JSON, `[{ results, success, meta }, …]` (one entry per statement).
// - `d1 execute <db> [--local|--remote] --file <path>`: runs every statement of the file in one
//   transaction (rolled back on an error) and prints a short summary.
// - `--persist-to <dir>` (with either): the database is `<dir>/fake-d1.sqlite`, whatever the
//   environment says (a fresh local database, as `nilpress restore` rehearses on).
// - `d1 time-travel info <db> --json`: prints `{ "bookmark": FAKE_D1_BOOKMARK }`.
// - `d1 migrations apply <db> [--local|--remote]`: logged only (nothing is applied), exits 0.
// Like D1, a statement that breaks one of D1's limits (scripts/budgets/d1-limits.mjs: over
// 100,000 bytes, over 5 compound SELECT terms, a NUL in the SQL text) fails the call before
// anything runs, on --command and --file alike. A failed call prints
// `{ "error": { "text" } }` on stdout and the message on stderr, and exits with 1.
//
// Environment:
// - FAKE_D1_DATABASE (required without --persist-to): the database file (created when missing).
// - FAKE_D1_DATABASES: JSON `{ "<database_name>": "<file>" }`; a `d1 execute` of a database it
//   names uses that file instead of FAKE_D1_DATABASE (two databases: DB and DB_AUX).
// - FAKE_D1_LOG: a file; every call appends a JSON line `{ argv, sql }` (`sql` only for --command).
// - FAKE_D1_FAIL: a regular expression; a call whose SQL (the command, or the file's text)
//   matches fails before running anything. `.` fails every d1 execute call.
// - FAKE_D1_MAX_ROWS: a statement returning more rows than this fails the call (a response that
//   is too large). FAKE_D1_MAX_ROWS_MATCH (a regular expression) limits it to matching statements.
// - FAKE_D1_AFTER: JSON `{ "match": "<regex>", "nth": <n>, "sql": "<sql>" }`: after the n-th
//   successful call whose SQL matches, runs <sql> on the database (a write by someone else while a
//   backup reads). The count is kept in `<FAKE_D1_DATABASE>.after-count`.
// - FAKE_D1_BOOKMARK: the Time Travel bookmark (default `00000001-fake-bookmark`).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkD1Statement } from '../../../../scripts/budgets/d1-limits.mjs'
import { createD1 } from '../../../../scripts/budgets/d1-shim.mjs'
import { splitSql } from './split-sql.mjs'

const argv = process.argv.slice(2)
const env = process.env

function fail(message) {
  process.stdout.write(`${JSON.stringify({ error: { text: message } })}\n`)
  process.stderr.write(`✘ [ERROR] ${message}\n`)
  process.exit(1)
}

const option = (name) => {
  const i = argv.indexOf(name)
  return i < 0 ? undefined : argv[i + 1]
}

if (argv[0] === 'd1' && argv[1] === 'time-travel' && argv[2] === 'info') {
  if (env.FAKE_D1_LOG) appendFileSync(env.FAKE_D1_LOG, `${JSON.stringify({ argv })}\n`)
  const bookmark = env.FAKE_D1_BOOKMARK ?? '00000001-fake-bookmark'
  process.stdout.write(`${JSON.stringify({ bookmark, timestamp: new Date().toISOString() })}\n`)
  process.exit(0)
}

if (argv[0] === 'd1' && argv[1] === 'migrations' && argv[2] === 'apply') {
  if (env.FAKE_D1_LOG) appendFileSync(env.FAKE_D1_LOG, `${JSON.stringify({ argv })}\n`)
  process.stdout.write('Migrations applied (fake).\n')
  process.exit(0)
}

if (argv[0] !== 'd1' || argv[1] !== 'execute')
  fail(`fake wrangler: unsupported command ${argv.join(' ')}`)
const persistTo = option('--persist-to')
if (persistTo === undefined && !env.FAKE_D1_DATABASE) {
  fail('fake wrangler: FAKE_D1_DATABASE is not set')
}
const databases = env.FAKE_D1_DATABASES ? JSON.parse(env.FAKE_D1_DATABASES) : {}
const databaseFile =
  persistTo === undefined
    ? (databases[argv[2]] ?? env.FAKE_D1_DATABASE)
    : join(persistTo, 'fake-d1.sqlite')

const command = option('--command')
const file = option('--file')
if ((command === undefined) === (file === undefined)) fail('Pass --command or --file')
if (env.FAKE_D1_LOG) {
  appendFileSync(
    env.FAKE_D1_LOG,
    `${JSON.stringify({ argv, ...(command === undefined ? {} : { sql: command }) })}\n`,
  )
}
if (file !== undefined && !existsSync(file)) fail(`Unable to read SQL text file "${file}"`)
const sql = command ?? readFileSync(file, 'utf8')

if (env.FAKE_D1_FAIL && new RegExp(env.FAKE_D1_FAIL).test(sql)) fail('D1_ERROR: injected failure')

const statements = splitSql(sql)
for (const s of statements) {
  try {
    checkD1Statement(s)
  } catch (err) {
    fail(err.message)
  }
}

const d1 = createD1(databaseFile)
const maxRows = env.FAKE_D1_MAX_ROWS === undefined ? Infinity : Number(env.FAKE_D1_MAX_ROWS)
const maxRowsMatch = new RegExp(env.FAKE_D1_MAX_ROWS_MATCH ?? '')
let output
try {
  if (file !== undefined) {
    d1.sqlite.exec('BEGIN')
    try {
      for (const s of statements) await d1.db.prepare(s).all()
      d1.sqlite.exec('COMMIT')
    } catch (err) {
      d1.sqlite.exec('ROLLBACK')
      throw err
    }
    output = `🚣 Executed ${statements.length} commands.\n`
  } else {
    const results = []
    for (const s of statements) {
      const r = await d1.db.prepare(s).all()
      if (r.results.length > maxRows && maxRowsMatch.test(s)) {
        throw new Error(`D1_ERROR: response too large (${r.results.length} rows)`)
      }
      results.push({ results: r.results, success: true, meta: r.meta })
    }
    output = `${JSON.stringify(results, null, 2)}\n`
  }
  if (env.FAKE_D1_AFTER) {
    const hook = JSON.parse(env.FAKE_D1_AFTER)
    if (new RegExp(hook.match).test(sql)) {
      const counter = `${databaseFile}.after-count`
      const count = (existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0) + 1
      writeFileSync(counter, String(count))
      if (count === hook.nth) d1.sqlite.exec(hook.sql)
    }
  }
} catch (err) {
  d1.close()
  fail(err instanceof Error ? err.message : String(err))
}
d1.close()
process.stdout.write(output)
