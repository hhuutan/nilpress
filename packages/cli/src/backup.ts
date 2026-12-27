import { access, mkdir, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { CommandContext, Io } from './cli.ts'
import { isObject, loadProject } from './config.ts'
import { ProjectError, UsageError } from './errors.ts'
import { formatPurge, howToGoOn, purgeCache, runBatches, type SystemTarget } from './maintenance.ts'
import {
  AUX_TARGET,
  databaseName,
  MAIN_TARGET,
  parseOptions,
  readBookmark,
  restoreCommand,
  targetsOf,
  wranglerJson,
} from './migrate.ts'
import { sendableOrigin } from './origin.ts'
import { askLine } from './prompt.ts'
import { hexText, literal, scanSql } from './sql.ts'
import { confirmRemote, executeStatements, type Mode, modeOf } from './user.ts'
import { spawnWrangler } from './wrangler.ts'

/**
 * Logical backup and restore of a D1 database. `wrangler d1 export` refuses databases with
 * virtual (FTS5) tables, so the backup reads the schema and the rows through
 * `wrangler d1 execute --json --command` and writes SQL that `wrangler d1 execute --file`
 * replays.
 *
 * The reusable steps (`backupDatabase`, `readBackupHeader`, `validateBackupFile`,
 * `rehearseRestore`, `targetTables`, `restoreDatabase`) never prompt, print or exit; the
 * commands at the end of the file do that.
 */

/** What wrangler needs to run: the site root and the environment. */
export type WranglerIo = Pick<Io, 'cwd' | 'env'>

/** One D1 database of the site, as wrangler names it. */
export interface DatabaseRef {
  /** The D1 binding in `wrangler.jsonc` (`DB`, or `DB_AUX` with `auxDatabase`). */
  binding: string
  /** Its `database_name`. */
  database: string
  mode: Mode
}

/** Every statement the backup writes stays under this many bytes (D1 refuses 100 KB). */
export const STATEMENT_BUDGET = 80_000
/** Rows per page at first; a failed page is retried with half as many, down to 1. */
export const FIRST_PAGE = 200
/** Tables whose rows are skipped unless `--include-transient` (their schema is kept). */
export const TRANSIENT_TABLES = [
  'np_sessions',
  'np_webauthn_challenges',
  'np_login_attempts',
  'np_purge_queue',
]
/** The tables an FTS5 table `<t>` keeps its index in: `<t>_data`, `<t>_idx`, … */
const FTS_SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config']
/** Tables of SQLite and of Cloudflare: never backed up, never dropped. */
const INTERNAL = /^(sqlite_|_cf_)/
/** The tables `restore --force` drops: Nilpress's and wrangler's migration list. */
const DROPPABLE = /^(np_|c_|r_|f_|p_)|^d1_migrations$/
/** The first line of every backup file. */
export const BACKUP_MAGIC = '-- Nilpress backup'
/** Statements per `wrangler d1 execute --command` call (COUNT, PRAGMA and grouped row reads). */
const STATEMENTS_PER_CALL = 50
/** Below every SQLite rowid, for the first page. */
const MIN_ROWID = '-9223372036854775808'

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`
const bytes = (s: string) => Buffer.byteLength(s, 'utf8')
const describeDb = (db: DatabaseRef) => `the ${db.mode} database ${db.database}`
const output = (r: { stdout: string; stderr: string }) =>
  [r.stdout.trim(), r.stderr.trim()].filter((s) => s !== '').join('\n')

type Row = Record<string, unknown>

/** One `wrangler d1 execute --json --command` call: the rows of each statement, or its output. */
async function d1Query(
  db: DatabaseRef,
  sql: string,
  io: WranglerIo,
): Promise<{ ok: true; results: Row[][] } | { ok: false; text: string }> {
  const r = await spawnWrangler(
    ['d1', 'execute', db.database, `--${db.mode}`, '--json', '--command', sql],
    { cwd: io.cwd, env: io.env },
  )
  const value = r.code === 0 ? wranglerJson(r.stdout, '[') : undefined
  if (
    !Array.isArray(value) ||
    !value.every((part) => isObject(part) && Array.isArray(part.results))
  ) {
    return { ok: false, text: `wrangler d1 execute exited with ${r.code}:\n${output(r)}` }
  }
  return { ok: true, results: value.map((part) => (part as { results: Row[] }).results) }
}

async function d1QueryOrThrow(
  db: DatabaseRef,
  sql: string,
  io: WranglerIo,
  what: string,
): Promise<Row[][]> {
  const r = await d1Query(db, sql, io)
  if (!r.ok) throw new ProjectError(`Could not read ${what} of ${describeDb(db)} (${r.text})`)
  return r.results
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** A table whose rows the backup can carry. */
export interface TableInfo {
  name: string
  sql: string
  columns: string[]
  /** Primary key columns in key order; empty: rows are addressed by `rowid`. */
  primaryKey: string[]
}

export interface DatabaseSchema {
  /** Ordinary tables, by name. */
  tables: TableInfo[]
  /** `CREATE INDEX` statements of those tables, by name. */
  indexes: string[]
  /** `CREATE VIRTUAL TABLE` statements (FTS5), by name: schema only, no rows. */
  virtualTables: string[]
  /** Triggers and views, which the backup leaves out. */
  ignored: string[]
}

/** Reads `sqlite_master` and the columns of every ordinary table. */
export async function readSchema(db: DatabaseRef, io: WranglerIo): Promise<DatabaseSchema> {
  const [master = []] = await d1QueryOrThrow(
    db,
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') ORDER BY name",
    io,
    'the schema',
  )
  const entries = master.map((r) => ({
    type: String(r.type),
    name: String(r.name),
    table: String(r.tbl_name),
    sql: typeof r.sql === 'string' ? r.sql : null,
  }))
  const isVirtual = (sql: string | null) =>
    sql !== null && /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql)
  const virtual = entries.filter((e) => e.type === 'table' && isVirtual(e.sql))
  const shadows = new Set(virtual.flatMap((v) => FTS_SHADOW_SUFFIXES.map((s) => `${v.name}${s}`)))
  const plain = entries.filter(
    (e) =>
      e.type === 'table' &&
      e.sql !== null &&
      !isVirtual(e.sql) &&
      !INTERNAL.test(e.name) &&
      !shadows.has(e.name),
  )
  for (const t of plain) {
    if (/\bWITHOUT\s+ROWID\s*$/i.test(t.sql ?? '')) {
      throw new ProjectError(
        `Table "${t.name}" is a WITHOUT ROWID table, which nilpress backup cannot page through.`,
      )
    }
  }
  const names = new Set(plain.map((t) => t.name))
  const tables: TableInfo[] = []
  for (const group of chunks(plain, STATEMENTS_PER_CALL)) {
    const sql = group.map((t) => `PRAGMA table_info(${quoteIdent(t.name)})`).join('; ')
    const results = await d1QueryOrThrow(db, sql, io, 'the table columns')
    group.forEach((t, i) => {
      const cols = results[i] ?? []
      if (cols.length === 0) {
        throw new ProjectError(`Could not read the columns of "${t.name}" in ${describeDb(db)}.`)
      }
      tables.push({
        name: t.name,
        sql: t.sql as string,
        columns: cols.map((c) => String(c.name)),
        primaryKey: cols
          .filter((c) => Number(c.pk) > 0)
          .sort((a, b) => Number(a.pk) - Number(b.pk))
          .map((c) => String(c.name)),
      })
    })
  }
  return {
    tables,
    indexes: entries
      .filter((e) => e.type === 'index' && e.sql !== null && names.has(e.table))
      .map((e) => e.sql as string),
    virtualTables: virtual.filter((e) => !INTERNAL.test(e.name)).map((e) => e.sql as string),
    ignored: entries
      .filter((e) => (e.type === 'trigger' || e.type === 'view') && !INTERNAL.test(e.name))
      .map((e) => `${e.type} ${e.name}`),
  }
}

/** `CREATE TABLE x` → `CREATE TABLE IF NOT EXISTS x` (also indexes and virtual tables). */
export function ifNotExists(sql: string): string {
  return sql
    .trim()
    .replace(
      /^CREATE\s+(UNIQUE\s+INDEX|INDEX|VIRTUAL\s+TABLE|TABLE)\s+(?!IF\s+NOT\s+EXISTS\b)/i,
      (_m, kind: string) => `CREATE ${kind.replace(/\s+/g, ' ').toUpperCase()} IF NOT EXISTS `,
    )
}

/** The row count of a table, and `"<count>/<max rowid>"` to tell whether it changed. */
interface TableStat {
  rows: number
  stamp: string
}

/**
 * `COUNT(*)` and `MAX(rowid)` of each table: one statement per table (D1 refuses a compound
 * SELECT of more than 5 terms), `STATEMENTS_PER_CALL` statements per call.
 */
async function tableStats(
  db: DatabaseRef,
  tables: TableInfo[],
  io: WranglerIo,
): Promise<Map<string, TableStat>> {
  const stats = new Map<string, TableStat>()
  for (const group of chunks(tables, STATEMENTS_PER_CALL)) {
    const sql = group
      .map(
        (t) =>
          `SELECT ${literal(t.name, t.name)} AS t, COUNT(*) AS n, MAX(rowid) AS m FROM ${quoteIdent(t.name)}`,
      )
      .join('; ')
    const results = await d1QueryOrThrow(db, sql, io, 'the row counts')
    for (const r of results.flat()) {
      stats.set(String(r.t), { rows: Number(r.n), stamp: `${r.n}/${r.m}` })
    }
    // The count decides whether a table is read: a missing one must not pass for an empty table.
    for (const t of group) {
      if (!stats.has(t.name)) {
        throw new ProjectError(`Could not read the row count of "${t.name}" in ${describeDb(db)}.`)
      }
    }
  }
  return stats
}

/**
 * Splits `text` after the longest prefix whose SQL literal body fits in `maxBytes`: UTF-8 with
 * `'` doubled, or with `hex`, two hex digits per UTF-8 byte (`hexText`). Never splits a
 * surrogate pair, so both parts stay valid text and no UTF-8 sequence is cut.
 */
export function cutText(text: string, maxBytes: number, hex = false): [string, string] {
  let used = 0
  let i = 0
  while (i < text.length) {
    const c = text.charCodeAt(i)
    let size = 3
    let width = 1
    if (c < 0x80) size = c === 0x27 && !hex ? 2 : 1
    else if (c < 0x800) size = 2
    else if (c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      size = 4
      width = 2
    }
    if (hex) size *= 2
    if (used + size > maxBytes) break
    used += size
    i += width
  }
  return [text.slice(0, i), text.slice(i)]
}

/** A piece of a TEXT value: hex (`hexText`) when the whole value holds a U+0000, as `literal`. */
const pieceLiteral = (s: string, hex: boolean) =>
  hex ? hexText(s) : `'${s.replaceAll("'", "''")}'`

/**
 * The statements that recreate one row (`row.__rowid` is its rowid): an INSERT, followed, when
 * the INSERT would reach `budget` bytes, by UPDATEs that append the rest of its longest TEXT
 * values in pieces (hex pieces for a value holding a U+0000). Tables without a primary key
 * insert and address the rowid.
 */
export function rowStatements(
  table: TableInfo,
  row: Row,
  budget: number = STATEMENT_BUDGET,
): string[] {
  const useRowid = table.primaryKey.length === 0
  const names = useRowid ? ['rowid', ...table.columns] : table.columns
  const values = names.map((name, i) => {
    const value = useRowid && i === 0 ? row.__rowid : row[name]
    const where = `Table "${table.name}" column "${name}"`
    if (value === undefined) throw new ProjectError(`${where} is missing from the rows read.`)
    if (typeof value === 'object' && value !== null) {
      throw new ProjectError(
        `${where} holds a BLOB value, which nilpress backup cannot write (no Nilpress table declares BLOB columns).`,
      )
    }
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new ProjectError(
        `${where} holds the integer ${value}, which wrangler's JSON output cannot carry exactly.`,
      )
    }
    return value
  })
  const rendered = values.map((v, i) => literal(v, `table "${table.name}" column "${names[i]}"`))
  const refs = names.map((n, i) => (useRowid && i === 0 ? 'rowid' : quoteIdent(n)))
  const insert = (parts: string[]) =>
    `INSERT INTO ${quoteIdent(table.name)} (${refs.join(', ')}) VALUES (${parts.join(', ')});`
  const whole = insert(rendered)
  if (bytes(whole) < budget) return [whole]

  const keyIndexes = useRowid ? [0] : table.primaryKey.map((k) => names.indexOf(k))
  const where = keyIndexes.map((i) => `${refs[i]} = ${rendered[i]}`).join(' AND ')
  // Empty the longest TEXT values (never a key) until the INSERT fits.
  const parts = [...rendered]
  const deferred: number[] = []
  const candidates = values
    .map((_, i) => i)
    .filter((i) => typeof values[i] === 'string' && !keyIndexes.includes(i))
    .sort((a, b) => bytes(rendered[b] as string) - bytes(rendered[a] as string))
  const isHex = (i: number) => (values[i] as string).includes('\u0000')
  for (const i of candidates) {
    if (bytes(insert(parts)) < budget) break
    parts[i] = pieceLiteral('', isHex(i))
    deferred.push(i)
  }
  if (bytes(insert(parts)) >= budget) {
    throw new ProjectError(
      `A row of "${table.name}" does not fit in a ${budget}-byte statement, even with its text values split.`,
    )
  }
  // The INSERT carries the first piece of each value, the UPDATEs the rest.
  // (`parts[i]` holds the empty literal of its kind, so the room left is the body's.)
  const rest = new Map<number, string>()
  for (const i of deferred) {
    const hex = isHex(i)
    const [head, tail] = cutText(values[i] as string, budget - 1 - bytes(insert(parts)), hex)
    parts[i] = pieceLiteral(head, hex)
    rest.set(i, tail)
  }
  const out = [insert(parts)]
  for (const [i, text] of rest) {
    const hex = isHex(i)
    const column = refs[i] as string
    const prefix = `UPDATE ${quoteIdent(table.name)} SET ${column} = ${column} || `
    const suffix = ` WHERE ${where};`
    const room = budget - 1 - bytes(prefix) - bytes(suffix) - bytes(pieceLiteral('', hex))
    // Room for the widest character: 4 UTF-8 bytes, or 8 hex digits.
    if (room < (hex ? 8 : 4)) {
      throw new ProjectError(`The primary key of a row of "${table.name}" is too long to back up.`)
    }
    let remaining = text
    while (remaining !== '') {
      const [piece, tail] = cutText(remaining, room, hex)
      out.push(`${prefix}${pieceLiteral(piece, hex)}${suffix}`)
      remaining = tail
    }
  }
  return out
}

/** `backups/<database>-<YYYYMMDD-HHmmss>.sql` (UTC) in the site root. */
export function defaultBackupFile(cwd: string, database: string, now: Date): string {
  const stamp = now.toISOString().replace(/\..*$/, '').replace(/[-:]/g, '').replace('T', '-')
  return join(cwd, 'backups', `${database.replace(/[^A-Za-z0-9._-]/g, '-')}-${stamp}.sql`)
}

/** A header value on one comment line. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ')

function header(db: DatabaseRef, version: string, created: string): string {
  return [
    `${BACKUP_MAGIC} (nilpress ${version})`,
    `-- nilpress-backup: version=${oneLine(version)} binding=${oneLine(db.binding)} database=${oneLine(db.database)} source=${db.mode} created=${created}`,
    `-- Source: ${oneLine(describeDb(db))} (binding ${oneLine(db.binding)}), ${created}`,
    '-- WARNING: this file contains password hashes, API-token hashes, passkey public keys,',
    '-- user emails and form submissions. Keep it private.',
    '-- R2 objects are not included: media and form attachments live in R2, back them up separately.',
    '-- Restore with nilpress restore <file>, then run nilpress reindex, nilpress counters recount and nilpress cache purge.',
    '',
  ].join('\n')
}

export interface BackupOptions {
  /** The file to write (mode 0600). */
  file: string
  /** Keep the rows of the transient tables (sessions, login attempts, …). */
  includeTransient?: boolean
  /** Replace an existing file (default: refuse). */
  overwrite?: boolean
  /** The Nilpress version written in the header. */
  version: string
  now?: Date
  /** Called after each table's rows are written. */
  onTable?: (t: { name: string; rows: number }) => void
}

export interface BackupResult {
  file: string
  bytes: number
  /** The tables whose rows were written, with their row counts. */
  tables: { name: string; rows: number }[]
  /** Tables whose row count or largest rowid changed while the rows were read. */
  changed: string[]
  /** Triggers and views, which are not in the file. */
  ignored: string[]
}

/**
 * Backs up one database into `opts.file`: the header, `PRAGMA defer_foreign_keys = on`, the
 * schema (`IF NOT EXISTS`), then every row in rowid pages, into `<file>.partial`, renamed over
 * `opts.file` at the end. Throws a `ProjectError` (removing only the partial file, so a previous
 * backup at `opts.file` is kept) when the database cannot be read; a database that changed
 * during the dump is reported in `changed` and the file is kept.
 */
export async function backupDatabase(
  db: DatabaseRef,
  opts: BackupOptions,
  io: WranglerIo,
): Promise<BackupResult> {
  const schema = await readSchema(db, io)
  const kept = schema.tables.filter(
    (t) => opts.includeTransient === true || !TRANSIENT_TABLES.includes(t.name),
  )
  const before = await tableStats(db, kept, io)
  await mkdir(dirname(opts.file), { recursive: true })
  if (opts.overwrite !== true && (await exists(opts.file))) {
    throw new ProjectError(`${opts.file} already exists: nothing was written.`)
  }
  // The rows go to `<file>.partial`, renamed over the file only once the dump is complete, so a
  // failed backup never truncates or removes the previous one.
  const partial = `${opts.file}.partial`
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(partial, 'wx', 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    throw new ProjectError(
      `${partial} already exists: another backup may be running. Remove it if none is, then run the backup again.`,
    )
  }
  let written = 0
  const write = async (text: string) => {
    await handle.write(text)
    written += bytes(text)
  }
  const tables: { name: string; rows: number }[] = []
  try {
    await handle.chmod(0o600)
    await write(header(db, opts.version, (opts.now ?? new Date()).toISOString()))
    await write('PRAGMA defer_foreign_keys = on;\n')
    for (const t of schema.tables) await write(`${ifNotExists(t.sql)};\n`)
    for (const sql of schema.indexes) await write(`${ifNotExists(sql)};\n`)
    for (const sql of schema.virtualTables) await write(`${ifNotExists(sql)};\n`)
    const done = (name: string, rows: number) => {
      tables.push({ name, rows })
      opts.onTable?.({ name, rows })
    }
    // Small and empty tables wait here, in order, until the small ones are read in one call.
    let pending: CountedTable[] = []
    const flush = async () => {
      await dumpSmallTables(db, pending, write, io, done)
      pending = []
    }
    for (const table of kept) {
      const rows = before.get(table.name)?.rows ?? 0
      if (rows > FIRST_PAGE) {
        await flush()
        done(table.name, await dumpTable(db, table, write, io))
        continue
      }
      const reads = pending.filter((p) => p.rows > 0)
      const counted = reads.reduce((sum, p) => sum + p.rows, 0)
      if (rows > 0 && (reads.length === STATEMENTS_PER_CALL || counted + rows > FIRST_PAGE)) {
        await flush()
      }
      pending.push({ table, rows })
    }
    await flush()
    const after = await tableStats(db, kept, io)
    await handle.close()
    await rename(partial, opts.file)
    return {
      file: opts.file,
      bytes: written,
      tables,
      changed: kept
        .map((t) => t.name)
        .filter((name) => before.get(name)?.stamp !== after.get(name)?.stamp),
      ignored: schema.ignored,
    }
  } catch (err) {
    await handle.close().catch(() => {})
    await rm(partial, { force: true })
    throw err
  }
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  )

/** A table and its row count when the backup started. */
interface CountedTable {
  table: TableInfo
  rows: number
}

/** The statement that reads up to `limit` rows of `table` after rowid `after`. */
const pageQuery = (table: TableInfo, after: string, limit: number) =>
  `SELECT rowid AS __rowid, * FROM ${quoteIdent(table.name)} WHERE rowid > ${after} ORDER BY rowid LIMIT ${limit}`

/** The statements that recreate `rows`, one per line. */
function pageText(table: TableInfo, rows: Row[]): string {
  let text = ''
  for (const row of rows) text += `${rowStatements(table, row).join('\n')}\n`
  return text
}

/** The rowid of the last of `rows`, to read the next page after it. */
function lastRowid(table: TableInfo, rows: Row[]): string {
  const last = rows[rows.length - 1]?.__rowid
  if (typeof last !== 'number' || !Number.isSafeInteger(last)) {
    throw new ProjectError(`Table "${table.name}" has a rowid wrangler cannot carry exactly.`)
  }
  return String(last)
}

/**
 * Writes the rows of tables counted with at most `FIRST_PAGE` rows, read together: one
 * `SELECT … LIMIT FIRST_PAGE` per table that has rows, all in one call (empty tables are not
 * read). A table that has grown to a full page meanwhile goes on page by page. When the call
 * fails, each table is read on its own (`dumpTable`, which halves its pages).
 */
async function dumpSmallTables(
  db: DatabaseRef,
  group: CountedTable[],
  write: (text: string) => Promise<void>,
  io: WranglerIo,
  done: (name: string, rows: number) => void,
): Promise<void> {
  const reads = group.filter((g) => g.rows > 0).map((g) => g.table)
  const r =
    reads.length === 0
      ? { ok: true as const, results: [] }
      : await d1Query(db, reads.map((t) => pageQuery(t, MIN_ROWID, FIRST_PAGE)).join('; '), io)
  const results = r.ok && r.results.length === reads.length ? r.results : null
  let index = 0
  for (const { table, rows } of group) {
    if (rows === 0) {
      done(table.name, 0)
      continue
    }
    const page = results?.[index++]
    if (page === undefined) {
      done(table.name, await dumpTable(db, table, write, io))
      continue
    }
    await write(pageText(table, page))
    const more =
      page.length < FIRST_PAGE ? 0 : await dumpTable(db, table, write, io, lastRowid(table, page))
    done(table.name, page.length + more)
  }
}

/** Writes the rows of one table after rowid `start`, page by page; returns the number of rows. */
async function dumpTable(
  db: DatabaseRef,
  table: TableInfo,
  write: (text: string) => Promise<void>,
  io: WranglerIo,
  start: string = MIN_ROWID,
): Promise<number> {
  let after = start
  let limit = FIRST_PAGE
  let count = 0
  for (;;) {
    const r = await d1Query(db, pageQuery(table, after, limit), io)
    if (!r.ok) {
      if (limit > 1) {
        limit = Math.max(1, Math.floor(limit / 2))
        continue
      }
      throw new ProjectError(
        `Could not read the rows of "${table.name}" after rowid ${after} from ${describeDb(db)}, even one at a time (${r.text})`,
      )
    }
    const rows = r.results[0] ?? []
    await write(pageText(table, rows))
    count += rows.length
    if (rows.length < limit) return count
    after = lastRowid(table, rows)
  }
}

/** What the header of a backup file says. */
export interface BackupHeader {
  version: string | null
  binding: string | null
  database: string | null
  source: string | null
  created: string | null
}

/** The header of a backup file; `null` when the file is not a Nilpress backup. */
export async function readBackupHeader(file: string): Promise<BackupHeader | null> {
  const handle = await open(file, 'r')
  let text: string
  try {
    const buffer = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    text = buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
  if (!text.startsWith(BACKUP_MAGIC)) return null
  const line = /^-- nilpress-backup: (.*)$/m.exec(text)?.[1] ?? ''
  const fields = new Map(
    line
      .split(' ')
      .map((pair) => pair.split('='))
      .filter((kv) => kv.length === 2) as [string, string][],
  )
  const get = (key: string) => fields.get(key) ?? null
  return {
    version: get('version'),
    binding: get('binding'),
    database: get('database'),
    source: get('source'),
    created: get('created'),
  }
}

/** D1 refuses a statement longer than this many bytes (UTF-8). */
const D1_STATEMENT_BYTES = 100_000

/**
 * Checks a backup file before anything is dropped: it starts with the magic line, and every
 * statement is one D1 can run (no raw U+0000, at most 100,000 bytes), up to a file that does not
 * end inside a quoted literal. Throws a `ProjectError` naming the 1-based statement; returns
 * the number of statements.
 */
export async function validateBackupFile(
  file: string,
  read: (path: string, encoding: 'utf8') => Promise<string> = readFile,
): Promise<{ statements: number }> {
  let text: string
  try {
    text = await read(file, 'utf8')
  } catch (err) {
    if (err instanceof RangeError) {
      throw new ProjectError(
        `${file} is too large to validate in one piece (over the maximum string length). Nothing was changed.`,
      )
    }
    throw err
  }
  if (!text.startsWith(BACKUP_MAGIC)) {
    throw new ProjectError(
      `${file} is not a Nilpress backup (it does not start with "${BACKUP_MAGIC}").`,
    )
  }
  const { statements, unterminated } = scanSql(text)
  statements.forEach((statement, i) => {
    const n = i + 1
    if (statement.includes('\u0000')) {
      throw new ProjectError(
        `Statement ${n} of ${file} holds a raw U+0000 character, which D1 refuses: this backup was written by an older nilpress and cannot be restored as is`,
      )
    }
    const size = bytes(statement)
    if (size > D1_STATEMENT_BYTES) {
      throw new ProjectError(
        `Statement ${n} of ${file} is ${size} bytes, over D1's limit of ${D1_STATEMENT_BYTES} bytes per statement. Nothing was changed.`,
      )
    }
  })
  if (unterminated) {
    throw new ProjectError(
      `Statement ${statements.length} of ${file} is cut off inside a quoted literal: the file is truncated or damaged. Nothing was changed.`,
    )
  }
  return { statements: statements.length }
}

/**
 * Replays a backup file on a fresh, empty local database (`--local --persist-to <temp dir>`),
 * so a file that D1 would refuse part-way fails before the target's tables are dropped. Throws a
 * `ProjectError` when the replay fails; always removes the temp dir.
 */
export async function rehearseRestore(
  db: DatabaseRef,
  file: string,
  io: WranglerIo,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'nilpress-rehearse-'))
  try {
    const r = await spawnWrangler(
      ['d1', 'execute', db.database, '--local', '--persist-to', dir, '--file', file],
      { cwd: io.cwd, env: io.env },
    )
    if (r.code !== 0) {
      throw new ProjectError(
        `The backup does not replay on an empty local database (${output(r)}). Nothing was dropped.`,
      )
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** A table of the target database (not `sqlite_*` or `_cf_*`). */
export interface TargetTable {
  name: string
  virtual: boolean
}

/** The tables of a database, leaving out SQLite's and Cloudflare's own. */
export async function targetTables(db: DatabaseRef, io: WranglerIo): Promise<TargetTable[]> {
  const [rows = []] = await d1QueryOrThrow(
    db,
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name",
    io,
    'the tables',
  )
  return rows
    .map((r) => ({
      name: String(r.name),
      virtual: typeof r.sql === 'string' && /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(r.sql),
    }))
    .filter((t) => !INTERNAL.test(t.name))
}

/**
 * `DROP TABLE` statements for the Nilpress tables (`np_*`, `c_*`, `r_*`, `f_*`, `p_*`) and
 * `d1_migrations`: virtual tables first, whose shadow tables go with them.
 */
export function dropStatements(tables: TargetTable[]): string[] {
  const droppable = tables.filter((t) => DROPPABLE.test(t.name))
  const virtual = droppable.filter((t) => t.virtual)
  const shadows = new Set(virtual.flatMap((v) => FTS_SHADOW_SUFFIXES.map((s) => `${v.name}${s}`)))
  return [...virtual, ...droppable.filter((t) => !t.virtual && !shadows.has(t.name))].map(
    (t) => `DROP TABLE IF EXISTS ${quoteIdent(t.name)}`,
  )
}

/**
 * Restores a backup file into one database: drops `opts.drop` first (see `dropStatements`),
 * then runs the file with `wrangler d1 execute --file`. Throws a `ProjectError` on failure.
 */
export async function restoreDatabase(
  db: DatabaseRef,
  file: string,
  opts: { drop?: TargetTable[] },
  io: WranglerIo,
): Promise<void> {
  const drops = dropStatements(opts.drop ?? [])
  if (drops.length > 0) {
    const r = await executeStatements(
      db.database,
      db.mode,
      drops.map((sql) => ({ sql, params: [] })),
      io,
    )
    if (r.code !== 0) {
      throw new ProjectError(
        `${r.text}\nCould not drop the tables of ${describeDb(db)} (wrangler d1 execute exited with ${r.code}). Nothing was restored.`,
      )
    }
  }
  const r = await spawnWrangler(['d1', 'execute', db.database, '--file', file, `--${db.mode}`], {
    cwd: io.cwd,
    env: io.env,
  })
  if (r.code !== 0) {
    throw new ProjectError(
      `${output(r)}\nThe restore failed (wrangler d1 execute exited with ${r.code}): ${describeDb(db)} may hold part of the backup.`,
    )
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** The file of the aux database next to `--output <file>`: `<name>-aux.sql`. */
export const auxOutputFile = (file: string) => file.replace(/(\.sql)?$/i, (ext) => `-aux${ext}`)

/**
 * `nilpress backup [--local | --remote] [--output <file>] [--include-transient]`: one file per
 * database (`DB`, then `DB_AUX` with `auxDatabase`), each header naming its binding.
 */
export async function backupCommand({ args, io }: CommandContext): Promise<number> {
  const v = parseOptions(args, {
    local: { type: 'boolean' },
    remote: { type: 'boolean' },
    output: { type: 'string' },
    'include-transient': { type: 'boolean' },
  })
  const mode = modeOf(v)
  const project = await loadProject(io.cwd)
  const now = new Date()
  let code = 0
  for (const target of targetsOf(project.config)) {
    const db: DatabaseRef = {
      binding: target.binding,
      database: databaseName(project, target.binding),
      mode,
    }
    const output =
      v.output === undefined
        ? undefined
        : target === MAIN_TARGET
          ? resolve(io.cwd, v.output)
          : auxOutputFile(resolve(io.cwd, v.output))
    const file = output ?? defaultBackupFile(project.cwd, db.database, now)
    const r = await backupDatabase(
      db,
      {
        file,
        includeTransient: v['include-transient'] === true,
        overwrite: v.output !== undefined,
        version: project.core.VERSION,
        now,
      },
      io,
    )
    const rel = relative(io.cwd, r.file) || r.file
    const width = Math.max(0, ...r.tables.map((t) => t.name.length)) + 2
    const total = r.tables.reduce((sum, t) => sum + t.rows, 0)
    io.stdout.write(
      [
        `Backed up ${describeDb(db)} to ${rel} (${(r.bytes / 1024).toFixed(1)} KB):`,
        ...r.tables.map((t) => `  ${t.name.padEnd(width)}${plural(t.rows, 'row', 'rows')}`),
        `  ${plural(r.tables.length, 'table', 'tables')}, ${plural(total, 'row', 'rows')}${v['include-transient'] === true ? '' : ' (sessions, login attempts, passkey challenges and the purge queue left out)'}`,
        ...(r.ignored.length > 0 ? [`Not included: ${r.ignored.join(', ')}.`] : []),
        '',
      ].join('\n'),
    )
    if (r.changed.length > 0) {
      io.stderr.write(
        `These tables changed while they were read:\n${r.changed.map((t) => `  ${t}\n`).join('')}${rel} was kept, but it may not be consistent: run the backup again while the site is quiet.\n`,
      )
      code = 1
    }
  }
  io.stdout.write(
    [
      'R2 objects (media, form attachments) are not included: back up the buckets separately.',
      'The backup contains password hashes, API-token hashes, passkey public keys, user emails and form submissions: keep it private.',
      '',
    ].join('\n'),
  )
  return code
}

function restoreOptions(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        local: { type: 'boolean' },
        remote: { type: 'boolean' },
        yes: { type: 'boolean' },
        force: { type: 'boolean' },
        'confirm-db': { type: 'string' },
        url: { type: 'string' },
        db: { type: 'string' },
      },
      strict: true,
      allowPositionals: true,
    })
  } catch (err) {
    throw new UsageError((err as Error).message)
  }
}

/** The second confirmation of `--force`: the database name, typed or from `--confirm-db`. */
async function confirmDatabaseName(
  database: string,
  given: string | undefined,
  io: Io,
): Promise<boolean> {
  let name = given
  if (name === undefined) {
    if (!io.stdin.isTTY) {
      io.stderr.write(
        `--force drops the tables of ${database}: without a terminal, confirm with --confirm-db ${database}. Nothing was changed.\n`,
      )
      return false
    }
    name = await askLine(
      `--force drops every Nilpress table of ${database} before the restore. Type the database name to go on: `,
      io,
    )
  }
  if (name === database) return true
  io.stderr.write(
    `The name ${JSON.stringify(name)} is not the database name (${database}). Nothing was changed.\n`,
  )
  return false
}

/** The binding `restore` targets: `--db main|aux`, else the backup header's, else `DB`. */
function restoreBinding(given: 'main' | 'aux' | undefined, header: BackupHeader): string {
  if (given === 'main') return MAIN_TARGET.binding
  if (given === 'aux') return AUX_TARGET.binding
  const binding = header.binding ?? MAIN_TARGET.binding
  if (binding !== MAIN_TARGET.binding && binding !== AUX_TARGET.binding) {
    throw new ProjectError(
      `The backup names the binding ${binding}, which nilpress does not restore into: pass --db main or --db aux.`,
    )
  }
  return binding
}

/** `nilpress restore <file> [--local | --remote] [--db main|aux] [--yes] [--force] [--confirm-db <name>] [--url <origin>]` */
export async function restoreBackupCommand({ args, io }: CommandContext): Promise<number> {
  const { values: v, positionals } = restoreOptions(args)
  if (positionals.length !== 1) {
    throw new UsageError('Pass one backup file: nilpress restore <file>.')
  }
  const dbOption = v.db
  if (dbOption !== undefined && dbOption !== 'main' && dbOption !== 'aux') {
    throw new UsageError(`--db must be main or aux; got ${dbOption}.`)
  }
  const mode = modeOf(v)
  const file = resolve(io.cwd, positionals[0] as string)
  let header: BackupHeader | null
  try {
    header = await readBackupHeader(file)
  } catch (err) {
    throw new ProjectError(`Cannot read ${file}: ${(err as Error).message}`)
  }
  if (header === null) {
    throw new ProjectError(
      `${file} is not a Nilpress backup (it does not start with "${BACKUP_MAGIC}").`,
    )
  }
  await validateBackupFile(file)
  let origin: string | undefined
  if (v.url !== undefined) {
    try {
      origin = new URL(v.url).origin
    } catch {
      throw new UsageError(
        `--url must be a site origin such as https://www.example.com; got ${v.url}.`,
      )
    }
  }
  if (mode === 'remote' && v.yes !== true && !io.stdin.isTTY) {
    io.stderr.write(
      'Cannot ask for confirmation: stdin is not a terminal. Rerun with --yes to restore into the remote database. Nothing was changed.\n',
    )
    return 1
  }
  const project = await loadProject(io.cwd)
  const binding = restoreBinding(dbOption, header)
  const db: DatabaseRef = { binding, database: databaseName(project, binding), mode }
  // The reindex, recount and purge step sends the token: refuse a target it cannot go to before anything changes.
  const sendTo = origin ?? (mode === 'remote' ? project.config.site.url : undefined)
  if (io.env.NILPRESS_TOKEN && sendTo !== undefined && binding === MAIN_TARGET.binding) {
    sendableOrigin(sendTo, v.url === undefined ? 'config' : 'flag')
  }
  const existing = await targetTables(db, io)
  if (existing.length > 0 && v.force !== true) {
    const names = existing.map((t) => t.name)
    io.stderr.write(
      `${describeDb(db)} is not empty (${plural(names.length, 'table', 'tables')}: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''}).\nRestore into an empty database, or rerun with --force to drop its Nilpress tables first. Nothing was changed.\n`,
    )
    return 1
  }
  if (
    mode === 'remote' &&
    !(await confirmRemote(
      `Restore ${relative(io.cwd, file) || file} into the remote database ${db.database}?`,
      v.yes === true,
      io,
    ))
  ) {
    return 1
  }
  if (existing.length > 0) {
    io.stdout.write(
      `--force: the current tables of ${describeDb(db)} will be dropped before the restore. A restore that fails part-way leaves the database partial: ${
        mode === 'remote'
          ? 'the Time Travel bookmark printed next restores it.'
          : 'run nilpress backup --local first if you want to keep a copy.'
      }\n`,
    )
    if (!(await confirmDatabaseName(db.database, v['confirm-db'], io))) return 1
  }
  // Last check before anything is dropped: the file replays on an empty local database.
  await rehearseRestore(db, file, io)
  if (mode === 'remote') {
    const bookmark = await readBookmark(io, db.database)
    io.stdout.write(
      `Time Travel bookmark of ${db.database} before the restore: ${bookmark}\nTo undo the restore: ${restoreCommand(db.database, bookmark)}\n`,
    )
  }
  await restoreDatabase(db, file, { drop: existing }, io)
  io.stdout.write(
    `Restored ${relative(io.cwd, file) || file} into ${describeDb(db)}${header.created === null ? '' : ` (backup of ${header.created})`}.\nRun nilpress migrate apply${mode === 'remote' ? ' --remote' : ''} if the site has migrations newer than the backup.\n`,
  )
  // Search and the edge cache come from the content database: nothing to redo for DB_AUX.
  if (binding !== MAIN_TARGET.binding) return 0
  return finishRestore(
    mode,
    origin ?? (mode === 'remote' ? project.config.site.url : undefined),
    v.url,
    io,
  )
}

/** Rebuilds search and the counters and purges the cache over HTTP, or prints the commands to run. */
async function finishRestore(
  mode: Mode,
  url: string | undefined,
  givenUrl: string | undefined,
  io: Io,
): Promise<number> {
  const token = io.env.NILPRESS_TOKEN
  const urlArg = givenUrl === undefined ? '' : ` --url ${givenUrl}`
  if (!token || url === undefined) {
    const shownUrl =
      mode === 'local' && givenUrl === undefined ? ' --url http://localhost:8787' : urlArg
    io.stdout.write(
      [
        'Search stays empty and the edge cache stays old until these have run:',
        `  nilpress reindex${shownUrl}`,
        `  nilpress counters recount${shownUrl}`,
        `  nilpress cache purge${shownUrl}`,
        `(They need NILPRESS_TOKEN, an API token with settings.manage${mode === 'local' && givenUrl === undefined ? ', and the local site running: use its port' : ''}.)`,
        '',
      ].join('\n'),
    )
    return 0
  }
  let target: SystemTarget
  try {
    target = { url: sendableOrigin(url, givenUrl === undefined ? 'config' : 'flag'), token }
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    io.stderr.write(
      `The backup is restored, but the reindex, counter recount and cache purge were not sent: ${err.message}\nPass --url <real origin> to nilpress reindex, nilpress counters recount and nilpress cache purge.\n`,
    )
    return 1
  }
  const r = await runBatches(target, 'reindex', {}, (b) =>
    io.stdout.write(`reindex: processed ${b.processed} (${b.total} so far)\n`),
  )
  if (r.error !== undefined) {
    const { words, cursor } = howToGoOn(r)
    io.stderr.write(
      `${r.error}\nThe backup is restored, but the reindex stopped after ${r.processed} entries. ${words}\n  nilpress reindex${cursor === null ? '' : ` --cursor ${cursor}`}${urlArg}\nthen run nilpress counters recount${urlArg} and nilpress cache purge${urlArg}.\n`,
    )
    return 1
  }
  io.stdout.write(`Reindexed ${r.processed} entries.\n`)
  const counted = await runBatches(target, 'counters/recount', {})
  if (counted.error !== undefined) {
    io.stderr.write(
      `${counted.error}\nThe backup is restored and reindexed, but the counter recount stopped after ${counted.processed} entries. Continue with:\n  nilpress counters recount${counted.failedAt === null ? '' : ` --cursor ${counted.failedAt}`}${urlArg}\nthen run nilpress cache purge${urlArg}.\n`,
    )
    return 1
  }
  io.stdout.write(`Recounted ${counted.processed} entries.\n`)
  try {
    const p = await purgeCache(target)
    io.stdout.write(`${formatPurge(p)}\n`)
  } catch (err) {
    io.stderr.write(
      `The backup is restored, reindexed and recounted, but the cache purge failed: ${(err as Error).message}\nRun nilpress cache purge${urlArg}.\n`,
    )
    return 1
  }
  return 0
}
