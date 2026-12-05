#!/usr/bin/env node
/**
 * Installs the packed packages the way a site gets them from npm, then runs the CLI with Node.
 *
 *   node scripts/packed-install.mjs [--keep]
 *
 * 1. `pnpm -r build`;
 * 2. `pnpm pack` of every package of `scripts/release/packages.json` that exists in the
 *    workspace (theme and scaffolder packages are skipped until they exist);
 * 3. the packed `create-nilpress` is unpacked and run (`--yes --no-install --no-git`) to scaffold
 *    `<tmp>/site` from the starter template (placeholder D1 database ids and R2 bucket
 *    names); the site's `dependencies` and `overrides` then point every packed package at its
 *    tarball;
 * 4. `npm install --no-audit --no-fund --legacy-peer-deps` (wrangler, a peer, is not installed:
 *    nothing here spawns it);
 * 5. checks every installed `@nilpress/*` / `nilpress` manifest: its `exports`/`bin` targets exist,
 *    none is TypeScript source (only `types` targets may be `.d.ts`), no `workspace:` range is left;
 * 6. `nilpress --help` exits 0, `nilpress doctor` exits 1 with only the `TODO` values as problems;
 * 7. `nilpress build` exits 0 with the real admin `dist/` from the tarball;
 * 8. `nilpress migrate generate` prints "No schema changes" (the scaffold ships its migrations).
 *
 * Prints `packed-install: OK` and removes `<tmp>` unless `--keep`. A failed step prints its output
 * and exits 1. `npm install` needs the registry (hono, esbuild).
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { values: options } = parseArgs({ options: { keep: { type: 'boolean', default: false } } })
const WORKSPACE_DIRS = ['packages', 'plugins', 'themes']
const DEP_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']

class StepError extends Error {}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)

/** Runs a command without a shell (except Windows' `.cmd` shims); fails the step on a bad exit. */
function run(label, command, args, { cwd = root, expect = 0 } = {}) {
  console.log(`packed-install: ${label}`)
  const r = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32' && command !== process.execPath,
    env: { ...process.env, CI: '1' },
    maxBuffer: 64 * 1024 * 1024,
  })
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`
  if (r.error !== undefined || r.status !== expect) {
    throw new StepError(
      `${label} failed (exit ${r.status ?? r.error?.message}, expected ${expect})\n${output}`,
    )
  }
  return { stdout: r.stdout ?? '', output }
}

function check(condition, message) {
  if (!condition) throw new StepError(message)
}

/** Workspace package name → directory, for `packages/*`, `plugins/*` and `themes/*`. */
function workspacePackages() {
  const found = new Map()
  for (const group of WORKSPACE_DIRS) {
    const base = join(root, group)
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      const manifest = join(base, entry.name, 'package.json')
      if (entry.isDirectory() && existsSync(manifest)) {
        found.set(readJson(manifest).name, join(base, entry.name))
      }
    }
  }
  return found
}

/** Every file target of an `exports` value, with the condition path that leads to it. */
function exportTargets(value, conditions = []) {
  if (typeof value === 'string') return [{ target: value, conditions }]
  if (value === null || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, v]) => exportTargets(v, [...conditions, key]))
}

function checkManifest(site, name) {
  const dir = join(site, 'node_modules', name)
  const pkg = readJson(join(dir, 'package.json'))
  const targets = exportTargets(pkg.exports ?? {})
  const bin = typeof pkg.bin === 'string' ? { [name]: pkg.bin } : (pkg.bin ?? {})
  for (const target of Object.values(bin)) targets.push({ target, conditions: ['bin'] })
  check(targets.length > 0, `${name}: the packed manifest has no exports and no bin`)
  for (const { target, conditions } of targets) {
    const where = `${name} ${conditions.join('.')} → ${target}`
    check(existsSync(join(dir, target)), `${where}: the file is not in the package`)
    if (conditions.includes('types')) {
      check(target.endsWith('.d.ts'), `${where}: a types target must be a .d.ts file`)
    } else {
      check(!/\.[cm]?tsx?$/.test(target), `${where}: points at TypeScript source`)
    }
  }
  for (const field of DEP_FIELDS) {
    for (const [dep, range] of Object.entries(pkg[field] ?? {})) {
      check(!String(range).startsWith('workspace:'), `${name} ${field}.${dep} is ${range}`)
    }
  }
}

/** Unpacks the create-nilpress tarball and scaffolds `<tmp>/site` with it. */
function scaffold(tmp, tarball) {
  const unpacked = join(tmp, 'create')
  mkdirSync(unpacked)
  run('unpack create-nilpress', 'tar', ['-xzf', tarball, '-C', unpacked])
  const pkgDir = join(unpacked, 'package')
  const entry = join(pkgDir, 'dist/index.mjs')
  check(existsSync(entry), 'the create-nilpress tarball has no dist/index.mjs')
  check(
    existsSync(join(pkgDir, 'templates/starter/gitignore')) &&
      existsSync(join(pkgDir, 'templates/starter/migrations/0001_initial-schema.sql')) &&
      existsSync(join(pkgDir, 'templates/starter/migrations-aux/0001_initial-schema.sql')),
    'the create-nilpress tarball lacks the template (gitignore, migrations)',
  )
  const { output } = run(
    'create-nilpress site',
    process.execPath,
    [entry, 'site', '--yes', '--no-install', '--no-git'],
    { cwd: tmp },
  )
  console.log(output.split('\n').slice(0, 2).join('\n').trim())
  const site = join(tmp, 'site')
  check(existsSync(join(site, '.gitignore')), 'the scaffold has no .gitignore')
  return site
}

/** Points the scaffold's packages at the packed tarballs. */
function linkTarballs(site, tarballs) {
  const pkg = readJson(join(site, 'package.json'))
  const files = Object.fromEntries([...tarballs].map(([name, file]) => [name, `file:${file}`]))
  const { wrangler: _peer, ...devDependencies } = pkg.devDependencies ?? {}
  for (const name of tarballs.keys()) delete devDependencies[name]
  pkg.dependencies = { ...pkg.dependencies, ...files }
  pkg.devDependencies = devDependencies
  pkg.overrides = files
  writeJson(join(site, 'package.json'), pkg)
}

/** The expected `doctor` problems: the two placeholder D1 database ids (buckets are named). */
const EXPECTED_FAILS = [
  '✗ D1 binding DB has database_id "TODO-db-id"',
  '✗ D1 binding DB_AUX has database_id "TODO-aux-id"',
]

function checkDoctor(output) {
  const fails = output.split(/\r?\n/).filter((line) => line.startsWith('✗'))
  check(
    JSON.stringify(fails) === JSON.stringify(EXPECTED_FAILS),
    `doctor reported other problems than the TODO values\n${output}`,
  )
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'nilpress-packed-'))
  try {
    run('pnpm -r build', 'pnpm', ['-r', 'build'])

    const listed = readJson(join(root, 'scripts/release/packages.json'))
    const workspace = workspacePackages()
    const tarballDir = join(tmp, 'tarballs')
    mkdirSync(tarballDir)
    const tarballs = new Map()
    for (const name of listed) {
      const dir = workspace.get(name)
      if (dir === undefined) {
        console.log(`packed-install: skip ${name} (not in the workspace yet)`)
        continue
      }
      const pack = ['pack', '--json', '--pack-destination', tarballDir]
      const { stdout } = run(`pack ${name}`, 'pnpm', pack, { cwd: dir })
      const { filename } = JSON.parse(stdout.slice(stdout.indexOf('{')))
      check(existsSync(filename), `pnpm pack ${name} wrote no ${filename}`)
      tarballs.set(name, filename)
    }

    const createTarball = tarballs.get('create-nilpress')
    check(createTarball !== undefined, 'create-nilpress is not in the workspace')
    tarballs.delete('create-nilpress')
    const site = scaffold(tmp, createTarball)
    linkTarballs(site, tarballs)
    run('npm install', 'npm', ['install', '--no-audit', '--no-fund', '--legacy-peer-deps'], {
      cwd: site,
    })

    console.log('packed-install: check the installed manifests')
    for (const name of tarballs.keys()) checkManifest(site, name)

    const bin = join(site, 'node_modules/nilpress/dist/bin.mjs')
    const help = run('nilpress --help', process.execPath, [bin, '--help'], { cwd: site })
    check(/doctor/.test(help.stdout), `nilpress --help does not list doctor\n${help.output}`)
    const doctor = run('nilpress doctor', process.execPath, [bin, 'doctor'], {
      cwd: site,
      expect: 1,
    })
    checkDoctor(doctor.output)
    console.log(doctor.output.trimEnd())

    const built = run('nilpress build', process.execPath, [bin, 'build'], { cwd: site })
    check(
      /build id [0-9a-f]{12}/.test(built.output),
      `nilpress build printed no build id\n${built.output}`,
    )
    for (const file of ['worker.ts', 'public/admin/index.html', 'public/_headers']) {
      check(existsSync(join(site, '.nilpress', file)), `nilpress build wrote no .nilpress/${file}`)
    }
    console.log(built.output.trimEnd())

    const generate = () =>
      run('nilpress migrate generate', process.execPath, [bin, 'migrate', 'generate'], {
        cwd: site,
      })
    const generated = generate()
    check(
      /No schema changes/.test(generated.output),
      `nilpress migrate generate did not report "No schema changes"\n${generated.output}`,
    )
    console.log(generated.output.trimEnd())

    console.log('packed-install: OK')
  } catch (error) {
    console.error(error instanceof StepError ? `packed-install: ${error.message}` : error)
    process.exitCode = 1
  } finally {
    if (options.keep) console.log(`packed-install: kept ${tmp}`)
    else rmSync(tmp, { recursive: true, force: true })
  }
}

await main()
