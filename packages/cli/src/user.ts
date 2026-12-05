import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CommandContext, Io } from './cli.ts'
import { loadProject, type Project } from './config.ts'
import { ProjectError, UsageError } from './errors.ts'
import { databaseName, parseOptions, wranglerJson } from './migrate.ts'
import { confirm, hiddenInput, readStdin } from './prompt.ts'
import { renderStatements, type Statement } from './sql.ts'
import { spawnWrangler } from './wrangler.ts'

export type Mode = 'local' | 'remote'

const output = (r: { stdout: string; stderr: string }) =>
  [r.stdout.trim(), r.stderr.trim()].filter((s) => s !== '').join('\n')

const UNMIGRATED =
  'The database has no Nilpress tables yet: run nilpress migrate apply --local (or --remote) first.'

/** `sep` + a hint when wrangler's output says a table is missing, else `''`. */
const unmigrated = (text: string, sep: string) =>
  /no such table/.test(text) ? `${sep}${UNMIGRATED}` : ''

export function modeOf(values: { local?: boolean; remote?: boolean }): Mode {
  if (values.local === true && values.remote === true) {
    throw new UsageError('Pass --local or --remote, not both.')
  }
  return values.remote === true ? 'remote' : 'local'
}

/**
 * The password: from stdin with `--password-stdin` (one trailing newline removed), else from a
 * hidden prompt asked twice. Never from the command line.
 */
async function readPassword(fromStdin: boolean, io: Io): Promise<string> {
  if (fromStdin) return (await readStdin(io.stdin)).replace(/\r?\n$/, '')
  if (!io.stdin.isTTY) {
    throw new ProjectError(
      'Cannot ask for the password: stdin is not a terminal. Pass --password-stdin and pipe the password in.',
    )
  }
  const first = await hiddenInput('Password: ', io)
  const second = await hiddenInput('Repeat the password: ', io)
  if (first !== second) throw new ProjectError('The passwords do not match. Nothing was changed.')
  return first
}

/**
 * A new credential for `password`: a random salt and the key `deriveClientKey` derives from it
 * (PBKDF2-SHA256 at 600,000 iterations, as the admin does in the browser). The password must
 * pass the policy first, since the server never sees it.
 */
export async function newCredential(
  core: Project['core'],
  password: string,
): Promise<{ salt: string; key: string }> {
  const problem = core.checkPasswordPolicy(password)
  if (problem !== null) {
    throw new ProjectError(
      `Invalid input: password (${problem}). The password needs 12 to 256 characters.`,
    )
  }
  const salt = Buffer.from(
    crypto.getRandomValues(new Uint8Array(core.CLIENT_KDF.saltBytes)),
  ).toString('base64url')
  return { salt, key: await core.deriveClientKey(password, salt) }
}

/** Asks before changing the remote database; false when it must stop (message already written). */
export async function confirmRemote(question: string, yes: boolean, io: Io): Promise<boolean> {
  if (yes) return true
  if (!io.stdin.isTTY) {
    io.stderr.write(
      'Cannot ask for confirmation: stdin is not a terminal. Rerun with --yes to change the remote database. Nothing was changed.\n',
    )
    return false
  }
  if (await confirm(question, io)) return true
  io.stderr.write('Cancelled. Nothing was changed.\n')
  return false
}

/** Runs statements with `wrangler d1 execute --file`; the file (mode 0600) never outlives the call. */
export async function executeStatements(
  database: string,
  mode: Mode,
  stmts: Statement[],
  io: Pick<Io, 'cwd' | 'env'>,
): Promise<{ code: number; text: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'nilpress-sql-'))
  const file = join(dir, 'statements.sql')
  try {
    await writeFile(file, renderStatements(stmts), { mode: 0o600 })
    const r = await spawnWrangler(['d1', 'execute', database, '--file', file, `--${mode}`], {
      cwd: io.cwd,
      env: io.env,
    })
    return { code: r.code, text: output(r) }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** A validation error of core's statement builders as a message. */
function explain(err: unknown): never {
  if (err instanceof Error && err.name === 'RepoError') {
    const details = (err as Error & { details?: unknown }).details
    const issues = Array.isArray(details)
      ? details
          .map((d) => `${(d as { path?: string }).path} (${(d as { code?: string }).code})`)
          .join(', ')
      : err.message
    throw new ProjectError(`Invalid input: ${issues}.`)
  }
  throw err
}

const modeLabel = (mode: Mode, database: string) => `the ${mode} database ${database}`

/** `nilpress user create --email <e> [--name <n>] --role <id>[,<id>] [--password-stdin] …` */
export async function userCreateCommand({ args, io }: CommandContext): Promise<number> {
  const v = parseOptions(args, {
    email: { type: 'string' },
    name: { type: 'string' },
    role: { type: 'string' },
    'password-stdin': { type: 'boolean' },
    local: { type: 'boolean' },
    remote: { type: 'boolean' },
    yes: { type: 'boolean' },
  })
  if (v.email === undefined) throw new UsageError('--email is required.')
  if (v.role === undefined)
    throw new UsageError('--role is required (owner, admin, editor or viewer).')
  const mode = modeOf(v)
  const roles = v.role
    .split(',')
    .map((r) => r.trim())
    .filter((r) => r !== '')
  const project = await loadProject(io.cwd)
  const builtin: string[] = project.core.BUILTIN_ROLES.map((r) => r.id)
  const unknown = roles.filter((r) => !builtin.includes(r))
  if (roles.length === 0 || unknown.length > 0) {
    throw new UsageError(
      `--role takes built-in role ids only (${builtin.join(', ')}); got ${JSON.stringify(unknown.length > 0 ? unknown.join(',') : v.role)}.`,
    )
  }
  const database = databaseName(project, 'DB')
  if (
    mode === 'remote' &&
    !(await confirmRemote(
      `Create user ${v.email} (${roles.join(', ')}) in the remote database ${database}?`,
      v.yes === true,
      io,
    ))
  ) {
    return 1
  }
  const password = await readPassword(v['password-stdin'] === true, io)
  const credential = await newCredential(project.core, password)
  let stmts: Statement[]
  try {
    stmts = await project.core.buildCreateUserStatements(
      { email: v.email, credential, roles, ...(v.name === undefined ? {} : { name: v.name }) },
      { now: new Date().toISOString() },
    )
  } catch (err) {
    return explain(err)
  }
  const r = await executeStatements(database, mode, stmts, io)
  if (r.code !== 0) {
    io.stderr.write(
      `${r.text}\nCould not create the user (wrangler d1 execute exited with ${r.code}).${/UNIQUE/i.test(r.text) ? ' The email may already have an account: nilpress user set-password changes its password.' : ''}${unmigrated(r.text, ' ')}\n`,
    )
    return 1
  }
  io.stdout.write(
    `Created ${v.email.trim().toLowerCase()} with ${roles.length === 1 ? 'role' : 'roles'} ${roles.join(', ')} in ${modeLabel(mode, database)}.\n`,
  )
  return 0
}

/** Whether a user with this email exists (`SELECT id … --json --command`). */
async function userExists(
  project: Project,
  database: string,
  mode: Mode,
  email: string,
  io: Io,
): Promise<boolean> {
  const select = renderStatements([
    { sql: 'SELECT id FROM np_users WHERE email = ?', params: [email] },
  ]).trim()
  const r = await spawnWrangler(
    ['d1', 'execute', database, `--${mode}`, '--json', '--command', select.replace(/;$/, '')],
    { cwd: project.cwd, env: io.env },
  )
  const value = r.code === 0 ? wranglerJson(r.stdout, '[') : undefined
  const first = Array.isArray(value) ? (value[0] as { results?: unknown } | undefined) : undefined
  if (!first || !Array.isArray(first.results)) {
    throw new ProjectError(
      `Could not look up the user in ${modeLabel(mode, database)} (wrangler d1 execute exited with ${r.code}):\n${output(r)}${unmigrated(output(r), '\n')}`,
    )
  }
  return first.results.length > 0
}

/** `nilpress user set-password --email <e> [--password-stdin] [--local | --remote] [--yes]` */
export async function userSetPasswordCommand({ args, io }: CommandContext): Promise<number> {
  const v = parseOptions(args, {
    email: { type: 'string' },
    'password-stdin': { type: 'boolean' },
    local: { type: 'boolean' },
    remote: { type: 'boolean' },
    yes: { type: 'boolean' },
  })
  if (v.email === undefined) throw new UsageError('--email is required.')
  const mode = modeOf(v)
  const email = v.email.trim().toLowerCase()
  const project = await loadProject(io.cwd)
  const database = databaseName(project, 'DB')
  if (!(await userExists(project, database, mode, email, io))) {
    io.stderr.write(`No user with that email (${email}) in ${modeLabel(mode, database)}.\n`)
    return 1
  }
  if (
    mode === 'remote' &&
    !(await confirmRemote(
      `Set the password of ${email} in the remote database ${database}? Its sessions end.`,
      v.yes === true,
      io,
    ))
  ) {
    return 1
  }
  const password = await readPassword(v['password-stdin'] === true, io)
  const credential = await newCredential(project.core, password)
  let stmts: Statement[]
  try {
    stmts = await project.core.buildSetPasswordStatements(
      { email, credential },
      { now: new Date().toISOString() },
    )
  } catch (err) {
    return explain(err)
  }
  const r = await executeStatements(database, mode, stmts, io)
  if (r.code !== 0) {
    io.stderr.write(
      `${r.text}\nCould not set the password (wrangler d1 execute exited with ${r.code}).${unmigrated(r.text, ' ')}\n`,
    )
    return 1
  }
  io.stdout.write(
    `Set the password of ${email} in ${modeLabel(mode, database)}; its sessions ended (API tokens and passkeys are kept).\n`,
  )
  return 0
}
