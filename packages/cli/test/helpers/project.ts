import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Io, main } from '../../src/cli.ts'

const here = dirname(fileURLToPath(import.meta.url))
export const FIXTURES = resolve(here, '../fixtures')
export const FAKE_WRANGLER = join(FIXTURES, 'fake-wrangler.mjs')
const CORE_DIR = resolve(here, '../../../core')

/** The workspace core's version: the stub `@nilpress/admin` gets the same one. */
export async function coreVersion(): Promise<string> {
  const pkg = JSON.parse(await readFile(join(CORE_DIR, 'package.json'), 'utf8'))
  return pkg.version as string
}

export interface TempProject {
  dir: string
  read(rel: string): Promise<string>
  write(rel: string, text: string): Promise<void>
  edit(rel: string, fn: (text: string) => string): Promise<void>
  cleanup(): Promise<void>
}

export interface ProjectOptions {
  /** A directory under `test/fixtures` (default `site-basic`). */
  fixture?: string
  /** The stub `@nilpress/admin` version (default core's); `null` leaves it uninstalled. */
  adminVersion?: string | null
}

/**
 * Copies a fixture site into a temp dir and gives it a `node_modules`: `@nilpress/core` and
 * `hono` linked to the workspace, and a stub `@nilpress/admin` (a `package.json` and a small
 * `dist/`). No Vite build is needed.
 */
export async function makeProject(opts: ProjectOptions = {}): Promise<TempProject> {
  const dir = await mkdtemp(join(tmpdir(), 'nilpress-cli-'))
  await cp(join(FIXTURES, opts.fixture ?? 'site-basic'), dir, { recursive: true })
  const modules = join(dir, 'node_modules')
  await mkdir(join(modules, '@nilpress'), { recursive: true })
  await symlink(CORE_DIR, join(modules, '@nilpress/core'), 'dir')
  await symlink(await realpath(join(CORE_DIR, 'node_modules/hono')), join(modules, 'hono'), 'dir')
  const adminVersion = opts.adminVersion === undefined ? await coreVersion() : opts.adminVersion
  if (adminVersion !== null) {
    const admin = join(modules, '@nilpress/admin')
    await mkdir(join(admin, 'dist/admin/assets'), { recursive: true })
    await writeFile(
      join(admin, 'package.json'),
      `${JSON.stringify({ name: '@nilpress/admin', version: adminVersion, type: 'module' }, null, 2)}\n`,
    )
    await writeFile(join(admin, 'dist/admin/index.html'), '<!doctype html><div id="app"></div>\n')
    await writeFile(join(admin, 'dist/admin/assets/index-stub.js'), 'export {}\n')
    await mkdir(join(admin, 'dist/admin/.vite'), { recursive: true })
    await writeFile(join(admin, 'dist/admin/.vite/manifest.json'), '{}\n')
  }
  const project: TempProject = {
    dir,
    read: (rel) => readFile(join(dir, rel), 'utf8'),
    write: async (rel, text) => {
      await mkdir(dirname(join(dir, rel)), { recursive: true })
      await writeFile(join(dir, rel), text)
    },
    edit: async (rel, fn) => project.write(rel, fn(await project.read(rel))),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
  return project
}

export interface CliResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs `nilpress <argv>` in-process in `cwd`, capturing its output. */
export async function runCli(
  argv: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; stdin?: Io['stdin'] },
): Promise<CliResult> {
  let stdout = ''
  let stderr = ''
  const code = await main(argv, {
    cwd: opts.cwd,
    // The build's startup probe times fresh Node processes, so it is off unless a test turns it on.
    env: { NILPRESS_STARTUP_PROBE: 'off', ...opts.env },
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
    ...(opts.stdin ? { stdin: opts.stdin } : {}),
  })
  return { code, stdout, stderr }
}

export interface FakeWranglerCall {
  argv: string[]
  cwd: string
  env: Record<string, string>
  stdin: string
  /** The `--file` argument as it was during the call. */
  file?: { mode: number; text: string }
  /** The fake's process id. */
  pid?: number
  /** When the call started: `performance.timeOrigin + performance.now()`, in ms. */
  time?: number
}

export interface FakeWrangler {
  /** Environment for `spawnWrangler` / `main`: `NILPRESS_WRANGLER_BIN` and the fake's files. */
  env: Record<string, string>
  /** Answers: the first entry whose `argv` is a prefix of a call's arguments answers it. */
  respond(
    entries: { argv: string[]; stdout?: string; stderr?: string; code?: number }[],
  ): Promise<void>
  calls(): Promise<FakeWranglerCall[]>
}

/** The fake wrangler (`test/fixtures/fake-wrangler.mjs`), logging into `dir`. */
export function fakeWrangler(dir: string): FakeWrangler {
  const log = join(dir, 'fake-wrangler.log')
  const responses = join(dir, 'fake-wrangler.json')
  return {
    env: {
      NILPRESS_WRANGLER_BIN: FAKE_WRANGLER,
      FAKE_WRANGLER_LOG: log,
      FAKE_WRANGLER_RESPONSES: responses,
    },
    respond: (entries) => writeFile(responses, JSON.stringify(entries)),
    calls: async () => {
      const text = await readFile(log, 'utf8').catch(() => '')
      return text
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as FakeWranglerCall)
    },
  }
}
