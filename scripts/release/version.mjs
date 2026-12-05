// node scripts/release/version.mjs <semver> [--root <dir>]
// Sets the lockstep version in every listed package and in core's VERSION constant.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  compareSemver,
  defaultRoot,
  option,
  parseSemver,
  readList,
  workspacePackages,
} from './lib.mjs'

const argv = process.argv.slice(2)
const root = option(argv, '--root') ?? defaultRoot
const target = argv.find((arg, i) => !arg.startsWith('--') && argv[i - 1] !== '--root')

function fail(message) {
  console.error(message)
  process.exit(1)
}

const next = target ? parseSemver(target) : null
if (!target || !next) fail(`"${target ?? ''}" is not a valid semver version`)

const list = readList(root)
const byName = new Map(workspacePackages(root).map((p) => [p.manifest.name, p]))
const missing = list.filter((name) => !byName.has(name))
if (missing.length > 0) fail(`listed packages not found in the workspace: ${missing.join(', ')}`)

for (const name of list) {
  const current = parseSemver(byName.get(name).manifest.version)
  if (current && compareSemver(next, current) <= 0) {
    fail(
      `${target} is not greater than the current version ${byName.get(name).manifest.version} of ${name}`,
    )
  }
}

const VERSION_LINE = /^export const VERSION = '[^']*'/m
const corePath = join(byName.get('@nilpress/core')?.dir ?? '', 'src', 'index.ts')
const coreSource = byName.has('@nilpress/core') ? readFileSync(corePath, 'utf8') : null
if (coreSource !== null && !VERSION_LINE.test(coreSource))
  fail(`no "export const VERSION" in ${corePath}`)

// The Worker's copy of VERSION (the bench markers' `version`), which must follow it.
const WORKER_LINE = /^export const WORKER_VERSION = '[^']*'/m
const workerPath = join(byName.get('@nilpress/core')?.dir ?? '', 'src', 'system', 'contract.ts')
const workerSource = byName.has('@nilpress/core') ? readFileSync(workerPath, 'utf8') : null
if (workerSource !== null && !WORKER_LINE.test(workerSource))
  fail(`no "export const WORKER_VERSION" in ${workerPath}`)

// Everything validated: write.
for (const name of list) {
  const path = join(byName.get(name).dir, 'package.json')
  const text = readFileSync(path, 'utf8')
  const updated = text.replace(/("version":\s*")[^"]*(")/, `$1${target}$2`)
  if (updated === text && byName.get(name).manifest.version !== target)
    fail(`cannot find "version" in ${path}`)
  writeFileSync(path, updated)
}
if (coreSource !== null)
  writeFileSync(corePath, coreSource.replace(VERSION_LINE, `export const VERSION = '${target}'`))
if (workerSource !== null) {
  writeFileSync(
    workerPath,
    workerSource.replace(WORKER_LINE, `export const WORKER_VERSION = '${target}'`),
  )
}

console.log(`Version set to ${target} in ${list.length} packages.`)
console.log(`Review the diff, commit it, then create the tag: v${target}`)
