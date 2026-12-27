import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import type {
  MigrationPlan,
  Renames,
  SchemaSnapshot,
  SchemaSnapshotV1,
  TableDb,
} from '@nilpress/core'
import { backupDatabase, defaultBackupFile } from './backup.ts'
import type { CommandContext, Io } from './cli.ts'
import { isObject, loadProject, type Project } from './config.ts'
import { ProjectError, UsageError } from './errors.ts'
import { confirm } from './prompt.ts'
import { spawnWrangler } from './wrangler.ts'

/**
 * One D1 database and the directory of its migrations (relative to the site root, as
 * `migrations_dir` in `wrangler.jsonc`). Each generate and apply step works on one target.
 */
export interface MigrationTarget {
  /** The D1 binding in `wrangler.jsonc`. */
  binding: string
  dir: string
}

/** The content database. */
export const MAIN_TARGET: MigrationTarget = { binding: 'DB', dir: 'migrations' }
/** The database of the anonymous, high-churn tables, with `auxDatabase: true`. */
export const AUX_TARGET: MigrationTarget = { binding: 'DB_AUX', dir: 'migrations-aux' }

/** The databases of a site, in apply order: `DB`, then `DB_AUX` with `auxDatabase`. */
export const targetsOf = (config: { auxDatabase?: boolean }): MigrationTarget[] =>
  config.auxDatabase === true ? [MAIN_TARGET, AUX_TARGET] : [MAIN_TARGET]

const TARGET_OF: Record<TableDb, MigrationTarget> = { main: MAIN_TARGET, aux: AUX_TARGET }

export const MOVE_PROBLEM =
  'moving tables between databases is not supported in v1; see https://github.com/hhuutan/nilpress/blob/main/docs/scaling.md#auxdatabase-and-why-it-cannot-be-switched-later'

export const SNAPSHOT_FILE = '_snapshot.json'
/** Declared renames, consumed by the next `migrate generate`. */
export const RENAMES_FILE = 'renames.json'
const RENAME_KINDS = ['collections', 'fields', 'forms'] as const

/** A migration file name as wrangler orders them: `<NNNN>_<slug>.sql`. */
const MIGRATION_FILE = /^(\d{4,})_.+\.sql$/
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/** A line `renderMigration` writes for a step the generator cannot do. */
const MANUAL_LINE = /^-- MANUAL:/m

export function parseOptions<T extends Record<string, { type: 'string' | 'boolean' }>>(
  args: string[],
  options: T,
) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: false }).values
  } catch (err) {
    throw new UsageError((err as Error).message)
  }
}

/** The `.sql` migrations in a directory, in apply order (none when it does not exist). */
export async function listMigrations(dirPath: string): Promise<string[]> {
  if (!existsSync(dirPath)) return []
  return (await readdir(dirPath)).filter((f) => MIGRATION_FILE.test(f)).sort()
}

/** Reads `<dir>/_snapshot.json`: `null` when absent, either version, anything else an error. */
export async function readSnapshot(
  cwd: string,
  target: MigrationTarget,
): Promise<SchemaSnapshot | SchemaSnapshotV1 | null> {
  const rel = `${target.dir}/${SNAPSHOT_FILE}`
  const file = join(cwd, target.dir, SNAPSHOT_FILE)
  if (!existsSync(file)) return null
  let value: unknown
  try {
    value = JSON.parse(await readFile(file, 'utf8'))
  } catch (err) {
    throw new ProjectError(`${rel}: ${(err as Error).message}`)
  }
  const bad = (why: string) =>
    new ProjectError(`${rel} is not a Nilpress schema snapshot (${why}); restore it from git.`)
  if (!isObject(value) || !Array.isArray(value.tables)) throw bad('no tables list')
  if (typeof value.version === 'number' && value.version > 2) {
    throw new ProjectError(`${rel} was written by a newer nilpress: update nilpress.`)
  }
  if (value.version === 1) return value as unknown as SchemaSnapshotV1
  const dbs = value.tables.map((t) => (isObject(t) ? t.db : undefined))
  if (dbs.some((db) => db !== undefined && db !== 'main' && db !== 'aux')) {
    throw bad('a table has a database other than "main" or "aux"')
  }
  if (value.version === 2 && isObject(value.collections) && isObject(value.forms)) {
    return value as unknown as SchemaSnapshot
  }
  throw bad(`version ${JSON.stringify(value.version ?? null)}`)
}

const snapshotText = (s: SchemaSnapshot) => `${JSON.stringify(s, null, 2)}\n`

/**
 * Reads `<dir>/renames.json`: `null` when absent. Anything but an object of `collections`,
 * `fields` and `forms` maps from name to name is an error.
 */
export async function readRenames(cwd: string, target: MigrationTarget): Promise<Renames | null> {
  const rel = `${target.dir}/${RENAMES_FILE}`
  const file = join(cwd, target.dir, RENAMES_FILE)
  if (!existsSync(file)) return null
  let value: unknown
  try {
    value = JSON.parse(await readFile(file, 'utf8'))
  } catch (err) {
    throw new ProjectError(`${rel}: ${(err as Error).message}. Nothing was written.`)
  }
  const bad = (why: string) =>
    new ProjectError(
      `${rel} ${why}: write { "collections": { "<old>": "<new>" }, "fields": { "<collection>.<old>": "<collection>.<new>" }, "forms": { "<old>": "<new>" } }. Nothing was written.`,
    )
  if (!isObject(value)) throw bad('is not an object')
  const renames: Renames = {}
  for (const [key, map] of Object.entries(value)) {
    if (!(RENAME_KINDS as readonly string[]).includes(key)) throw bad(`has an unknown key "${key}"`)
    if (!isObject(map) || Object.values(map).some((v) => typeof v !== 'string')) {
      throw bad(`"${key}" is not a map of names to names`)
    }
    renames[key as (typeof RENAME_KINDS)[number]] = map as Record<string, string>
  }
  return renames
}

/** The entries of `renames` that `consumed` does not hold; `null` when none are left. */
function remainingRenames(renames: Renames, consumed: Renames): Renames | null {
  const left: Renames = {}
  for (const kind of RENAME_KINDS) {
    const rest = Object.entries(renames[kind] ?? {}).filter(
      ([k]) => !Object.hasOwn(consumed[kind] ?? {}, k),
    )
    if (rest.length > 0) left[kind] = Object.fromEntries(rest)
  }
  return Object.keys(left).length > 0 ? left : null
}

export interface GenerateOptions {
  name?: string | undefined
  allowDestructive: boolean
  writeManual: boolean
}

/** One migration file a generate run writes. */
export interface MigrationFile {
  target: MigrationTarget
  file: string
  sql: string
  plan: MigrationPlan
}

/**
 * What one generate run does: one migration per database that changes (`DB` in `migrations/`,
 * `DB_AUX` in `migrations-aux/`), and one snapshot in `migrations/`.
 */
export type Generation =
  /** No migration; the snapshot is rewritten only when its text changed (e.g. version 1). */
  | { kind: 'unchanged'; snapshot: SchemaSnapshot }
  /** Nothing is written: `renames.json` does not fit the snapshots, or removals cannot be cleaned up. */
  | { kind: 'problems'; problems: string[] }
  /**
   * Nothing is written: a plan drops data or needs manual steps the options did not allow
   * (`plan` merges the warnings and manual steps of every database).
   */
  | { kind: 'refused'; plan: MigrationPlan; destructive: boolean; manual: boolean }
  | {
      kind: 'write'
      /** In apply order: `DB`, then `DB_AUX`. */
      files: MigrationFile[]
      snapshot: SchemaSnapshot
      /** The renames the migration applies: removed from `renames.json` once it is written. */
      consumed: Renames
      /** Steps for after the apply (path reconcile, attachments to delete by hand). */
      notes: string[]
    }

/** What the generator needs from the site besides the snapshots. */
export interface GenerateContext {
  /** `renames.json`, or `null` when there is none. */
  renames: Renames | null
  /** The hostname of `site.url` (cache tags start with it). */
  host: string
  /** The time written into the cleanup rows (ISO). */
  now: string
  defaultLocale: string
  /** Collections whose items have public routes in the new config. */
  routed: string[]
  /** The site keeps its anonymous, high-churn tables in `DB_AUX` (`migrations-aux/`). */
  auxDatabase?: boolean
}

/** The existing migration files of each database. */
export type ExistingMigrations = Record<TableDb, string[]>

type AnySnapshot = SchemaSnapshot | SchemaSnapshotV1

/** The database of a snapshot table: one written before tables had a database is in `main`. */
const dbOf = (t: object): TableDb => ((t as { db?: unknown }).db === 'aux' ? 'aux' : 'main')

/**
 * The part of a snapshot in one database: its tables, and for `aux` no collections (no content
 * table lives there, so the diff's collection checks run once, on `main`).
 */
function partOf<S extends AnySnapshot>(s: S, db: TableDb): S {
  const tables = s.tables.filter((t) => dbOf(t) === db)
  if (s.version === 1 || db === 'main') return { ...s, tables }
  return { ...s, tables, collections: {} }
}

/** The table a statement writes (for an index statement, its table), when it can tell. */
const STATEMENT_TABLE =
  /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM|ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+\S+\s+ON)\s+"?(\w+)/i
const DROP_INDEX = /^\s*DROP\s+INDEX(?:\s+IF\s+EXISTS)?\s+"?(?:ix|ux)_(\w+)/i

/**
 * The database a cleanup or rename statement runs in: `aux` when the table it writes is an aux
 * table (an index `ix_<table>__<columns>` belongs to its table), else `main`.
 */
function statementDb(core: Project['core'], sql: string): TableDb {
  const table = STATEMENT_TABLE.exec(sql)?.[1] ?? DROP_INDEX.exec(sql)?.[1]?.split('__')[0]
  return table !== undefined && core.isAuxTable(table) ? 'aux' : 'main'
}

const isEmptyPlan = (p: MigrationPlan) =>
  p.statements.length === 0 && p.manual.length === 0 && p.warnings.length === 0

const hasRenames = (r: Renames | null) =>
  r !== null && RENAME_KINDS.some((k) => Object.keys(r[k] ?? {}).length > 0)

/**
 * The plan → files step (no I/O): plans the renames and field moves, diffs `prev` (rewritten
 * through them) against `next`, adds the system-data cleanup of renamed and removed
 * collections and forms, and names the next migration after the `existing` files.
 */
export function planGeneration(
  core: Project['core'],
  prev: SchemaSnapshot | SchemaSnapshotV1 | null,
  next: SchemaSnapshot,
  existing: ExistingMigrations,
  opts: GenerateOptions,
  ctx: GenerateContext,
): Generation {
  const declared = ctx.renames ?? {}
  if (prev === null) {
    if (hasRenames(ctx.renames)) {
      return {
        kind: 'problems',
        problems: [
          `there is no ${SNAPSHOT_FILE} yet, so there is nothing to rename: delete ${RENAMES_FILE}`,
        ],
      }
    }
  }
  const renames =
    prev === null
      ? null
      : core.planRenames(declared, prev, next, { defaultLocale: ctx.defaultLocale })
  if (renames !== null && renames.problems.length > 0) {
    return { kind: 'problems', problems: renames.problems }
  }
  if (prev !== null) {
    // A table keeps its database for life: moving one needs a data copy (roadmap).
    const nextDb = new Map(next.tables.map((t) => [t.name, dbOf(t)]))
    const moved = prev.tables.filter((t) => {
      const db = nextDb.get(renames?.tableMap[t.name] ?? t.name)
      return db !== undefined && db !== dbOf(t)
    })
    if (moved.length > 0) {
      const names = moved.map((t) => t.name)
      const shown = names.length > 4 ? [...names.slice(0, 4), '…'] : names
      return {
        kind: 'problems',
        problems: [
          `${MOVE_PROBLEM} (${shown.join(', ')} would move: auxDatabase changed since ${SNAPSHOT_FILE} was written)`,
        ],
      }
    }
  }
  const dbs: TableDb[] = ctx.auxDatabase === true ? ['main', 'aux'] : ['main']
  const diffs = dbs.map((db) =>
    core.diffSnapshots(
      prev === null ? null : partOf(prev, db),
      partOf(next, db),
      renames === null ? {} : { renames },
    ),
  )
  const diffStatements = diffs.flatMap((d) => d.statements)

  const cleanup: string[] = []
  const notes: string[] = []
  // The cleanup runs before the diff's CREATE TABLEs: no counter rows to move until a previous
  // migration created their table.
  const counters = prev?.tables.some((t) => t.name === 'np_counters') === true
  const at = { host: ctx.host, now: ctx.now, counters }
  if (prev !== null && prev.version === 1) {
    // No collection and form maps: removed tables cannot be told apart from renamed ones.
    const dropped = new Set(
      diffStatements.flatMap((s) => /^DROP TABLE IF EXISTS (\S+)$/.exec(s)?.[1] ?? []),
    )
    const owners = [...dropped].filter((t) => t.startsWith('f_') || dropped.has(`${t}_locales`))
    if (owners.length > 0) {
      return {
        kind: 'problems',
        problems: [
          `${SNAPSHOT_FILE} is a version-1 snapshot, so the system data of the removed tables (${owners.join(', ')}) cannot be cleaned up: put them back in nilpress.config.ts, run \`nilpress migrate generate\` once to upgrade the snapshot, then remove them again`,
        ],
      }
    }
  }
  if (prev !== null && prev.version === 2 && renames !== null) {
    const consumed = renames.consumed
    for (const [from, to] of Object.entries(consumed.collections ?? {})) {
      const table = prev.collections[from]?.table ?? ''
      cleanup.push(
        ...core.cleanupStatements('renamed', { type: 'collection', name: from, table, to }, at),
      )
      if (ctx.routed.includes(to)) {
        notes.push(
          `${from} is now ${to}: run \`nilpress paths reconcile --collection ${to}\` after applying, so its paths follow its routes.`,
        )
      }
    }
    for (const [from, to] of Object.entries(consumed.forms ?? {})) {
      const table = prev.forms[from]?.table ?? ''
      cleanup.push(
        ...core.cleanupStatements('renamed', { type: 'form', name: from, table, to }, at),
      )
    }
    const renamedCollections = consumed.collections ?? {}
    for (const [name, c] of Object.entries(prev.collections)) {
      if (Object.hasOwn(next.collections, name) || Object.hasOwn(renamedCollections, name)) continue
      cleanup.push(
        ...core.cleanupStatements('removed', { type: 'collection', name, table: c.table }, at),
      )
    }
    const renamedForms = consumed.forms ?? {}
    for (const [name, f] of Object.entries(prev.forms)) {
      if (Object.hasOwn(next.forms, name) || Object.hasOwn(renamedForms, name)) continue
      cleanup.push(...core.cleanupStatements('removed', { type: 'form', name, table: f.table }, at))
      notes.push(
        `Form ${name} is removed: its attachments stay in the FORM_FILES bucket. Delete the prefix forms/${name}/ there by hand (Cloudflare dashboard, R2) once you no longer need them.`,
      )
    }
  }
  // With auxDatabase, each cleanup and rename statement runs where its table is: the purge row
  // (np_purge_queue) and form-table renames in DB_AUX, everything else in DB.
  const route = (list: string[], db: TableDb) =>
    dbs.length === 1 ? list : list.filter((sql) => statementDb(core, sql) === db)
  const plans = dbs.map((db, i): MigrationPlan => {
    const diff = diffs[i] as MigrationPlan
    const renamed = route(renames?.statements ?? [], db)
    return {
      // The same purge row comes with every cleanup: keep the first.
      statements: [...new Set(route(cleanup, db)), ...renamed, ...diff.statements],
      warnings: [...(db === 'main' ? (renames?.warnings ?? []) : []), ...diff.warnings],
      destructive: diff.destructive || (db === 'main' && renames?.destructive === true),
      manual: diff.manual,
      renames: renamed.length > 0,
    }
  })
  if (plans.every(isEmptyPlan)) return { kind: 'unchanged', snapshot: next }
  const destructive = plans.some((p) => p.destructive) && !opts.allowDestructive
  const manual = plans.some((p) => p.manual.length > 0) && !opts.writeManual
  if (destructive || manual) {
    const plan: MigrationPlan = {
      statements: plans.flatMap((p) => p.statements),
      warnings: plans.flatMap((p) => p.warnings),
      destructive: plans.some((p) => p.destructive),
      manual: plans.flatMap((p) => p.manual),
    }
    return { kind: 'refused', plan, destructive, manual }
  }
  const slug = opts.name ?? (prev === null ? 'initial-schema' : 'schema-update')
  const files = dbs.flatMap((db, i): MigrationFile[] => {
    const plan = plans[i] as MigrationPlan
    if (isEmptyPlan(plan)) return []
    const last = Math.max(0, ...existing[db].map((f) => Number(MIGRATION_FILE.exec(f)?.[1] ?? 0)))
    const file = `${String(last + 1).padStart(4, '0')}_${slug}.sql`
    const sql = core.renderMigration(plan, `${file}: generated by nilpress migrate generate`)
    return [{ target: TARGET_OF[db], file, sql, plan }]
  })
  return {
    kind: 'write',
    files,
    snapshot: next,
    consumed: renames?.consumed ?? {},
    notes,
  }
}

/**
 * Writes a generation: the migrations first, then the snapshot they bring the databases to (in
 * `migrations/`), then `renames.json` without the consumed entries (deleted when none are left).
 */
async function writeGeneration(cwd: string, g: Generation, renames: Renames | null) {
  const dirPath = join(cwd, MAIN_TARGET.dir)
  const snapshotPath = join(dirPath, SNAPSHOT_FILE)
  if (g.kind === 'refused' || g.kind === 'problems') return false
  const text = snapshotText(g.snapshot)
  if (g.kind === 'unchanged') {
    const current = existsSync(snapshotPath) ? await readFile(snapshotPath, 'utf8') : null
    if (current === text) return false
  }
  if (g.kind === 'write') {
    for (const f of g.files) {
      await mkdir(join(cwd, f.target.dir), { recursive: true })
      await writeFile(join(cwd, f.target.dir, f.file), f.sql)
    }
  }
  await mkdir(dirPath, { recursive: true })
  await writeFile(snapshotPath, text)
  if (g.kind === 'write' && renames !== null) {
    const left = remainingRenames(renames, g.consumed)
    const file = join(dirPath, RENAMES_FILE)
    if (left === null) await rm(file, { force: true })
    else await writeFile(file, `${JSON.stringify(left, null, 2)}\n`)
  }
  return true
}

const list = (lines: string[]) => lines.map((l) => `  ${l}\n`).join('')

function reportGeneration(g: Generation, updated: boolean, io: Io) {
  const snapshotRel = `${MAIN_TARGET.dir}/${SNAPSHOT_FILE}`
  if (g.kind === 'unchanged') {
    io.stdout.write(`No schema changes${updated ? ` (updated ${snapshotRel})` : ''}.\n`)
    return 0
  }
  if (g.kind === 'problems') {
    io.stderr.write(`The migration cannot be generated:\n${list(g.problems)}Nothing was written.\n`)
    return 1
  }
  if (g.kind === 'refused') {
    const out: string[] = []
    if (g.destructive) {
      out.push(
        `This change drops data:\n${list(g.plan.warnings)}`,
        'Back up the database (nilpress backup), then rerun with --allow-destructive to write the migration.\n',
        'If you renamed something, declare it in migrations/renames.json instead of dropping data: https://github.com/hhuutan/nilpress/blob/main/docs/cli.md#migrations\n',
      )
    }
    if (g.manual) {
      out.push(
        `This change needs manual steps:\n${list(g.plan.manual)}`,
        'Rerun with --write-manual to write the automatic part with a -- MANUAL: line per step, then edit the file before applying.\n',
      )
    }
    io.stderr.write(`${out.join('')}Nothing was written.\n`)
    return 1
  }
  const rel = (f: MigrationFile) => `${f.target.dir}/${f.file}`
  const written = g.files.map((f) => {
    const count = f.plan.statements.length
    return `${rel(f)} (${count} ${count === 1 ? 'statement' : 'statements'})`
  })
  io.stdout.write(`Wrote ${written.join(', ')} and ${snapshotRel}.\n`)
  const warnings = g.files.flatMap((f) => f.plan.warnings)
  if (warnings.length > 0) io.stdout.write(`Warnings:\n${list(warnings)}`)
  const manual = g.files.filter((f) => f.plan.manual.length > 0)
  if (manual.length > 0) {
    io.stdout.write(
      `Manual steps:\n${list(manual.flatMap((f) => f.plan.manual))}edit ${manual.map(rel).join(' and ')} before applying: write the SQL for each -- MANUAL: line, then delete the line.\n`,
    )
  }
  if (g.notes.length > 0) io.stdout.write(`After applying:\n${list(g.notes)}`)
  return 0
}

/** `nilpress migrate generate [--name <slug>] [--allow-destructive] [--write-manual]` */
export async function migrateGenerateCommand({ args, io }: CommandContext): Promise<number> {
  const values = parseOptions(args, {
    name: { type: 'string' },
    'allow-destructive': { type: 'boolean' },
    'write-manual': { type: 'boolean' },
  })
  const name = values.name as string | undefined
  if (name !== undefined && (!SLUG.test(name) || name.length > 60)) {
    throw new UsageError(
      `--name must be lowercase letters, digits and single dashes (at most 60), e.g. add-prices; got ${JSON.stringify(name)}.`,
    )
  }
  const opts: GenerateOptions = {
    name,
    allowDestructive: values['allow-destructive'] === true,
    writeManual: values['write-manual'] === true,
  }
  const project = await loadProject(io.cwd)
  const prev = await readSnapshot(project.cwd, MAIN_TARGET)
  const renames = await readRenames(project.cwd, MAIN_TARGET)
  const next = project.core.snapshotFor(project.config)
  const existing: ExistingMigrations = {
    main: await listMigrations(join(project.cwd, MAIN_TARGET.dir)),
    aux: await listMigrations(join(project.cwd, AUX_TARGET.dir)),
  }
  const { config } = project
  const g = planGeneration(project.core, prev, next, existing, opts, {
    renames,
    host: new URL(config.site.origin).hostname,
    now: new Date().toISOString(),
    defaultLocale: config.locales.default,
    routed: [...config.collections.values()]
      .filter((c) => Object.keys(c.routes).length > 0)
      .map((c) => c.name),
    auxDatabase: config.auxDatabase === true,
  })
  const updated = await writeGeneration(project.cwd, g, renames)
  return reportGeneration(g, updated, io)
}

export type ApplyMode = 'local' | 'remote'

/** The `database_name` of a D1 binding in `wrangler.jsonc`. */
export function databaseName(project: Project, binding: string): string {
  const dbs = Array.isArray(project.wrangler.d1_databases) ? project.wrangler.d1_databases : []
  const db = dbs.find((d): d is Record<string, unknown> => isObject(d) && d.binding === binding)
  const name = db?.database_name
  if (typeof name !== 'string' || name.trim() === '') {
    throw new ProjectError(
      `wrangler.jsonc has no D1 binding ${binding} with a database_name: run nilpress doctor.`,
    )
  }
  return name
}

/** Parses JSON that wrangler printed, tolerating text before or after it. */
export function wranglerJson(stdout: string, open: '[' | '{'): unknown {
  const close = open === '[' ? ']' : '}'
  const text = stdout.trim()
  try {
    return JSON.parse(text)
  } catch {
    const start = text.indexOf(open)
    const end = text.lastIndexOf(close)
    if (start === -1 || end < start) return undefined
    try {
      return JSON.parse(text.slice(start, end + 1))
    } catch {
      return undefined
    }
  }
}

/**
 * The migration names in the output of `wrangler d1 execute --json --command "SELECT name FROM
 * d1_migrations …"`: an array of `{ results: [{ name }], success, meta }`. `null` when the output
 * has another shape.
 */
export function parseAppliedNames(stdout: string): string[] | null {
  const value = wranglerJson(stdout, '[')
  if (!Array.isArray(value)) return null
  const names: string[] = []
  for (const part of value) {
    if (!isObject(part) || !Array.isArray(part.results)) return null
    for (const row of part.results) {
      if (!isObject(row) || typeof row.name !== 'string') return null
      names.push(row.name)
    }
  }
  return names
}

const output = (r: { stdout: string; stderr: string }) =>
  [r.stdout.trim(), r.stderr.trim()].filter((s) => s !== '').join('\n')

/** The migrations wrangler has applied to the database (none before the first apply). */
export async function appliedMigrations(
  io: Io,
  database: string,
  mode: ApplyMode,
): Promise<string[]> {
  const r = await spawnWrangler(
    [
      'd1',
      'execute',
      database,
      `--${mode}`,
      '--json',
      '--command',
      'SELECT name FROM d1_migrations ORDER BY id',
    ],
    { cwd: io.cwd, env: io.env },
  )
  // wrangler creates d1_migrations on the first apply.
  if (/no such table: d1_migrations/.test(`${r.stdout}\n${r.stderr}`)) return []
  const names = r.code === 0 ? parseAppliedNames(r.stdout) : null
  if (names === null) {
    throw new ProjectError(
      `Could not read the applied migrations of the ${mode} database ${database} (wrangler d1 execute exited with ${r.code}):\n${output(r)}`,
    )
  }
  return names
}

/** The pending migrations of a target: its files that wrangler has not applied yet. */
export async function pendingMigrations(
  io: Io,
  target: MigrationTarget,
  database: string,
  mode: ApplyMode,
): Promise<string[]> {
  const files = await listMigrations(join(io.cwd, target.dir))
  if (files.length === 0) return []
  const applied = new Set(await appliedMigrations(io, database, mode))
  return files.filter((f) => !applied.has(f))
}

/**
 * The bookmark in the output of `wrangler d1 time-travel info <db> --json`: an object with a
 * `bookmark` string. `null` for anything else.
 */
export function parseBookmark(stdout: string): string | null {
  const value = wranglerJson(stdout, '{')
  return isObject(value) && typeof value.bookmark === 'string' && value.bookmark !== ''
    ? value.bookmark
    : null
}

/** The current Time Travel bookmark of a remote database; throws when it cannot be read. */
export async function readBookmark(io: Io, database: string): Promise<string> {
  const r = await spawnWrangler(['d1', 'time-travel', 'info', database, '--json'], {
    cwd: io.cwd,
    env: io.env,
  })
  const bookmark = r.code === 0 ? parseBookmark(r.stdout) : null
  if (bookmark === null) {
    throw new ProjectError(
      `Could not read the Time Travel bookmark of ${database}, so nothing was applied (wrangler d1 time-travel info exited with ${r.code}):\n${output(r)}`,
    )
  }
  return bookmark
}

/** A header line `renderMigration` writes for a migration that drops data or renames. */
const RISKY_MARK = /^-- nilpress: (destructive|renames)\s*$/m
const RISKY_SQL = /\b(DROP|RENAME|DELETE\s+FROM|UPDATE)\b/i

/** SQL without comments, string literals and quoted identifiers (each replaced by a space). */
export function sqlCode(sql: string): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i] as string
    let end = -1
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      end = nl < 0 ? sql.length : nl
    } else if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2)
      end = close < 0 ? sql.length : close + 2
    } else if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === close) {
          if (ch !== '[' && sql[j + 1] === close) {
            j += 2
            continue
          }
          break
        }
        j++
      }
      end = Math.min(j + 1, sql.length)
    }
    if (end < 0) {
      out += ch
      i++
    } else {
      out += ' '
      i = end
    }
  }
  return out
}

/**
 * A migration that can lose or move data: marked `-- nilpress: destructive` or `-- nilpress:
 * renames`, or with `DROP`, `RENAME`, `DELETE FROM` or `UPDATE` outside comments and strings.
 */
export const isRiskyMigration = (sql: string): boolean =>
  RISKY_MARK.test(sql) || RISKY_SQL.test(sqlCode(sql))

/** The exact command that restores a database to a bookmark. */
export const restoreCommand = (database: string, bookmark: string) =>
  `wrangler d1 time-travel restore ${database} --bookmark ${bookmark}`

export interface ApplyOptions {
  yes: boolean
  /** Back up before risky migrations of a local database (remote ones always are). */
  backup?: boolean
  /** Do not back up before risky remote migrations (a warning is printed). */
  skipBackup?: boolean
  /**
   * Called when a database is done: `applied` is true when its pending migrations were applied,
   * false when it had none.
   */
  onDone?: (database: string, applied: boolean) => void
}

/**
 * `nilpress backup` of the database before risky migrations, into `backups/`. False (after
 * printing why) when it failed or rows changed while it ran; changes only in form-submission
 * tables (`f_*`) print a warning instead.
 */
async function backupBefore(
  project: Project,
  target: MigrationTarget,
  database: string,
  mode: ApplyMode,
  risky: string[],
  io: Io,
): Promise<boolean> {
  io.stdout.write(
    `Backing up the ${mode} database ${database} first: ${risky.map((f) => `${target.dir}/${f}`).join(', ')} can drop or move data.\n`,
  )
  const now = new Date()
  try {
    const r = await backupDatabase(
      { binding: target.binding, database, mode },
      { file: defaultBackupFile(project.cwd, database, now), version: project.core.VERSION, now },
      io,
    )
    const rel = relative(io.cwd, r.file) || r.file
    // Form submissions (`f_*`) come from anonymous visitors: they must not block a migration.
    const submissions = r.changed.filter((t) => t.startsWith('f_'))
    if (submissions.length < r.changed.length) {
      io.stderr.write(
        `The backup ${rel} may not be consistent: ${r.changed.join(', ')} changed while it was read. Nothing was applied: run nilpress migrate apply again while the site is quiet.\n`,
      )
      return false
    }
    if (submissions.length > 0) {
      io.stderr.write(
        `Warning: form submissions arrived while ${rel} was read (${submissions.join(', ')}): the backup may miss some of them. Going on with the migrations.\n`,
      )
    }
    io.stdout.write(
      `Backed up ${database} to ${rel} (${(r.bytes / 1024).toFixed(1)} KB; R2 objects are not included). It is an extra copy${mode === 'remote' ? ': Time Travel is the way back' : ''}.\n`,
    )
    return true
  } catch (err) {
    io.stderr.write(
      `The backup before the migrations failed. Nothing was applied:\n${(err as Error).message}\nRerun with --skip-backup to apply without a backup${mode === 'remote' ? ' (Time Travel stays the way back)' : ''}.\n`,
    )
    return false
  }
}

/**
 * The apply step for one database: pending files, the `-- MANUAL:` check, for `--remote` the
 * Time Travel bookmark and a confirmation, a backup before risky files (always for `--remote`
 * unless `skipBackup`; for `--local` only with `backup`), then `wrangler d1 migrations apply`.
 */
export async function applyDatabase(
  project: Project,
  target: MigrationTarget,
  mode: ApplyMode,
  opts: ApplyOptions,
  io: Io,
): Promise<number> {
  const database = databaseName(project, target.binding)
  const pending = await pendingMigrations(io, target, database, mode)
  if (pending.length === 0) {
    io.stdout.write(`No pending migrations for the ${mode} database ${database}.\n`)
    opts.onDone?.(database, false)
    return 0
  }
  const unfinished: string[] = []
  const risky: string[] = []
  for (const file of pending) {
    const sql = await readFile(join(io.cwd, target.dir, file), 'utf8')
    if (MANUAL_LINE.test(sql)) unfinished.push(`${target.dir}/${file}`)
    if (isRiskyMigration(sql)) risky.push(file)
  }
  if (unfinished.length > 0) {
    io.stderr.write(
      `These migrations still contain -- MANUAL: lines:\n${list(unfinished)}Write the SQL for each step, delete the -- MANUAL: lines, then run nilpress migrate apply again. Nothing was applied.\n`,
    )
    return 1
  }
  io.stdout.write(
    `Pending migrations for the ${mode} database ${database}:\n${list(pending.map((f) => `${target.dir}/${f}`))}`,
  )
  if (mode === 'remote') {
    if (!opts.yes && !io.stdin.isTTY) {
      io.stderr.write(
        'Cannot ask for confirmation: stdin is not a terminal. Rerun with --yes to apply to the remote database. Nothing was applied.\n',
      )
      return 1
    }
    const bookmark = await readBookmark(io, database)
    io.stdout.write(
      `Time Travel bookmark of ${database} before these migrations: ${bookmark}\nTo restore the database to this point: ${restoreCommand(database, bookmark)}\n`,
    )
    if (!opts.yes) {
      const n = pending.length
      const ok = await confirm(
        `Apply ${n} ${n === 1 ? 'migration' : 'migrations'} to the remote database ${database}?`,
        io,
      )
      if (!ok) {
        io.stderr.write('Cancelled. Nothing was applied.\n')
        return 1
      }
    }
  }
  if (risky.length > 0) {
    if (mode === 'remote' && opts.skipBackup === true) {
      io.stderr.write(
        `Warning: --skip-backup: no backup was made before ${risky.map((f) => `${target.dir}/${f}`).join(', ')}, which can drop or move data. Time Travel (the bookmark above) is the only way back.\n`,
      )
    } else if (mode === 'remote' || opts.backup === true) {
      if (!(await backupBefore(project, target, database, mode, risky, io))) return 1
    }
  }
  const r = await spawnWrangler(['d1', 'migrations', 'apply', database, `--${mode}`], {
    cwd: io.cwd,
    env: io.env,
  })
  if (r.stdout !== '') io.stdout.write(r.stdout)
  if (r.code !== 0) {
    io.stderr.write(
      `${r.stderr}wrangler d1 migrations apply exited with ${r.code}: see its output above.\n`,
    )
    return 1
  }
  opts.onDone?.(database, true)
  return 0
}

/** `nilpress migrate apply [--local | --remote] [--yes] [--backup | --skip-backup]` (default `--local`). */
export async function migrateApplyCommand({ args, io }: CommandContext): Promise<number> {
  const values = parseOptions(args, {
    local: { type: 'boolean' },
    remote: { type: 'boolean' },
    yes: { type: 'boolean' },
    backup: { type: 'boolean' },
    'skip-backup': { type: 'boolean' },
  })
  if (values.local === true && values.remote === true) {
    throw new UsageError('Pass --local or --remote, not both.')
  }
  if (values.backup === true && values['skip-backup'] === true) {
    throw new UsageError('Pass --backup or --skip-backup, not both.')
  }
  const mode: ApplyMode = values.remote === true ? 'remote' : 'local'
  const project = await loadProject(io.cwd)
  return applyAll(
    project,
    mode,
    {
      yes: values.yes === true,
      backup: values.backup === true,
      skipBackup: values['skip-backup'] === true,
    },
    io,
  )
}

/**
 * `applyDatabase` for each database of the site, `DB` first, then `DB_AUX` (each with its own
 * pending set, bookmark, confirmation and backup); stops at the first that fails.
 */
export async function applyAll(
  project: Project,
  mode: ApplyMode,
  opts: ApplyOptions,
  io: Io,
): Promise<number> {
  for (const target of targetsOf(project.config)) {
    const code = await applyDatabase(project, target, mode, opts, io)
    if (code !== 0) return code
  }
  return 0
}
