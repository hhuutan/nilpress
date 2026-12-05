import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { ProjectError } from './errors.ts'

export interface SpawnWranglerOptions {
  /** The site root (default `process.cwd()`). */
  cwd?: string
  /** Written to wrangler's stdin; without it stdin is ignored. */
  input?: string
  /** The environment wrangler gets, plus `CI=1` (default `process.env`). */
  env?: NodeJS.ProcessEnv
}

export interface WranglerResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * The JS file to run as wrangler: `NILPRESS_WRANGLER_BIN` (tests), else the `bin.wrangler` of
 * the `wrangler` package installed in the site.
 */
export function resolveWranglerBin(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.NILPRESS_WRANGLER_BIN
  if (override) return resolve(cwd, override)
  let pkgFile: string
  try {
    pkgFile = createRequire(join(cwd, 'package.json')).resolve('wrangler/package.json')
  } catch {
    throw new ProjectError(
      `wrangler is not installed in ${cwd}: install wrangler (npm install --save-dev wrangler).`,
    )
  }
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { bin?: string | Record<string, string> }
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.wrangler
  if (!bin) throw new ProjectError(`${pkgFile} has no wrangler bin.`)
  return join(dirname(pkgFile), bin)
}

/**
 * Runs wrangler as `node <wrangler bin> ...args`, never through a shell, with `CI=1` so it
 * never prompts (Nilpress asks its own confirmations first). Collects its output.
 */
export async function spawnWrangler(
  args: string[],
  opts: SpawnWranglerOptions = {},
): Promise<WranglerResult> {
  const cwd = opts.cwd ?? process.cwd()
  const env = opts.env ?? process.env
  const bin = resolveWranglerBin(cwd, env)
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      env: { ...env, CI: '1' },
      shell: false,
      stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.on('error', fail)
    child.on('close', (code) =>
      done({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      }),
    )
    if (opts.input !== undefined && child.stdin) {
      // A wrangler that exits before reading its input makes the write fail with EPIPE: its exit
      // code and output tell what happened, so the write error is ignored rather than thrown.
      child.stdin.on('error', () => {})
      child.stdin.end(opts.input)
    }
  })
}

export interface StreamingWrangler {
  /** The process id of the wrangler started (undefined when it could not start). */
  pid: number | undefined
  /** Resolves with wrangler's exit code (1 when it was killed by a signal). */
  exit: Promise<number>
  /** Signals this wrangler process only. */
  kill(signal?: NodeJS.Signals): void
}

export interface StreamWranglerOptions extends Omit<SpawnWranglerOptions, 'input'> {
  /** A file descriptor that gets wrangler's stdout instead of this process's stdout. */
  stdout?: number
}

/**
 * Like `spawnWrangler`, but wrangler's stdout and stderr go straight to this process's (live
 * output for `dev` and `deploy`), or stdout to `opts.stdout`. Same rules: `node <wrangler bin>`,
 * no shell, stdin ignored, `CI=1`.
 */
export function streamWrangler(
  args: string[],
  opts: StreamWranglerOptions = {},
): StreamingWrangler {
  const cwd = opts.cwd ?? process.cwd()
  const env = opts.env ?? process.env
  const bin = resolveWranglerBin(cwd, env)
  const child = spawn(process.execPath, [bin, ...args], {
    cwd,
    env: { ...env, CI: '1' },
    shell: false,
    stdio: ['ignore', opts.stdout ?? 'inherit', 'inherit'],
  })
  const exit = new Promise<number>((done, fail) => {
    child.on('error', fail)
    child.on('close', (code) => done(code ?? 1))
  })
  return { pid: child.pid, exit, kill: (signal) => void child.kill(signal) }
}
