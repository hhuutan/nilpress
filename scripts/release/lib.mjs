// Shared helpers for the release scripts. No network, no token handling.
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

// `yaml` is loaded only where the workspace file is parsed: the release workflow's publish job runs
// publish.mjs from a sparse checkout of scripts/release with no node_modules.
const requireLocal = createRequire(import.meta.url)

const execFileP = promisify(execFile)

export const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Runs a program without a shell. Resolves { code, stdout, stderr } and never rejects on a non-zero exit. */
export async function run(file, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileP(file, args, {
      maxBuffer: 256 * 1024 * 1024,
      ...options,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    if (typeof error.code === 'string') throw error
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** Returns `--name value` from argv, or undefined. */
export function option(argv, name) {
  const i = argv.indexOf(name)
  return i === -1 ? undefined : argv[i + 1]
}

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function parseSemver(text) {
  const m = SEMVER.exec(text)
  if (!m) return null
  const pre = m[4] ? m[4].split('.') : []
  for (const id of pre) if (/^\d+$/.test(id) && id.length > 1 && id.startsWith('0')) return null
  return { major: +m[1], minor: +m[2], patch: +m[3], pre }
}

/** Semver precedence: negative, 0 or positive. */
export function compareSemver(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] - b[key]
  }
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      if (+x !== +y) return +x - +y
    } else if (xn !== yn) {
      return xn ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/** The ordered allowlist of published packages. */
export function readList(root) {
  return readJson(join(root, 'scripts', 'release', 'packages.json'))
}

/** Workspace packages as { dir, manifest }, from the `packages:` globs of pnpm-workspace.yaml (`dir/*` only). */
export function workspacePackages(root) {
  const { parse } = requireLocal('yaml')
  const globs = parse(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'))?.packages ?? []
  const result = []
  for (const glob of globs) {
    if (typeof glob !== 'string' || !/^[^!*?[\]{}()]+\/\*$/.test(glob)) {
      throw new Error(
        `unsupported pnpm-workspace.yaml package pattern: ${JSON.stringify(glob)} (only "<dir>/*" is supported)`,
      )
    }
    const base = join(root, glob.slice(0, -2))
    if (!existsSync(base)) continue
    for (const name of readdirSync(base).sort()) {
      const dir = join(base, name)
      if (!statSync(dir).isDirectory() || !existsSync(join(dir, 'package.json'))) continue
      result.push({ dir, manifest: readJson(join(dir, 'package.json')) })
    }
  }
  return result
}

/** Packs one package directory into `dest`; returns the absolute tarball path. */
export async function packPackage(dir, dest) {
  const { code, stdout, stderr } = await run(
    'pnpm',
    ['pack', '--json', '--pack-destination', dest],
    { cwd: dir },
  )
  if (code !== 0) throw new Error(`pnpm pack failed in ${dir}: ${(stderr || stdout).trim()}`)
  const parsed = JSON.parse(stdout)
  const filename = (Array.isArray(parsed) ? parsed[0] : parsed).filename
  return resolve(dest, filename)
}
