#!/usr/bin/env node
/**
 * Builds `templates/starter` from `examples/starter` (run by `build` and `test`).
 *
 * - copies the starter without `node_modules`, `.nilpress`, `.wrangler`, `test`, `e2e`, `dist`,
 *   `vitest.config.ts`, `playwright.config.ts`, `.dev.vars`, `backups`, `test-results`,
 *   `playwright-report` and its `.gitignore` (the template carries `gitignore`: npm strips files
 *   named `.gitignore` from tarballs, and the scaffolder renames it back);
 * - replaces every `workspace:` range with `^<version of that workspace package>`;
 * - drops the test and e2e scripts and the test-only devDependencies, and writes a standalone tsconfig;
 * - runs the workspace CLI's `migrate generate` in the copy: it must print "No schema changes",
 *   so a starter whose committed migrations are stale breaks the build;
 * - fails when any `workspace:` string remains.
 */
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgDir = resolve(here, '..')
const root = resolve(pkgDir, '../..')
const source = join(root, 'examples/starter')
const target = join(pkgDir, 'templates/starter')

const EXCLUDED = new Set([
  'node_modules',
  '.nilpress',
  '.wrangler',
  'test',
  'e2e',
  'dist',
  'vitest.config.ts',
  '.gitignore',
  'playwright.config.ts',
  '.dev.vars',
  'backups',
  'test-results',
  'playwright-report',
])
const TEST_ONLY_DEV_DEPS = ['vitest', '@cloudflare/vitest-plugin', '@playwright/test']
const DEP_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']

const GITIGNORE = `# Dependencies and build output
node_modules/
.nilpress/
.wrangler/

# Local secrets: copy .dev.vars.example to .dev.vars
.dev.vars*
!.dev.vars.example

# nilpress backup output
backups/
`

const TSCONFIG = `{
  "compilerOptions": {
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "target": "ES2022",
    "types": ["@cloudflare/workers-types"],
    "jsx": "react-jsx",
    "jsxImportSource": "hono/jsx",
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["nilpress.config.ts", "theme"]
}
`

function fail(message) {
  console.error(`copy-template: ${message}`)
  process.exit(1)
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

/** Workspace package name → version. */
function workspaceVersions() {
  const versions = new Map()
  for (const group of ['packages', 'plugins', 'themes']) {
    const base = join(root, group)
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base)) {
      const manifest = join(base, entry, 'package.json')
      if (existsSync(manifest)) {
        const pkg = readJson(manifest)
        versions.set(pkg.name, pkg.version)
      }
    }
  }
  return versions
}

function listFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const file = join(dir, name)
    return statSync(file).isDirectory() ? listFiles(file) : [file]
  })
}

rmSync(target, { recursive: true, force: true })
cpSync(source, target, {
  recursive: true,
  filter: (src) => {
    const rel = src.slice(source.length + 1)
    return !(rel !== '' && !rel.includes('/') && EXCLUDED.has(rel))
  },
})
writeFileSync(join(target, 'gitignore'), GITIGNORE)
writeFileSync(join(target, 'tsconfig.json'), TSCONFIG)

const versions = workspaceVersions()
const manifestFile = join(target, 'package.json')
const manifest = readJson(manifestFile)
for (const field of DEP_FIELDS) {
  for (const [name, range] of Object.entries(manifest[field] ?? {})) {
    if (!String(range).startsWith('workspace:')) continue
    const version = versions.get(name)
    if (version === undefined) fail(`${name} (${field}) is not a workspace package`)
    manifest[field][name] = `^${version}`
  }
}
for (const name of TEST_ONLY_DEV_DEPS) delete manifest.devDependencies?.[name]
delete manifest.scripts?.test
delete manifest.scripts?.e2e
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)

// The committed migrations must match the config: no pending changes.
const bin = join(root, 'packages/cli/dist/bin.mjs')
if (!existsSync(bin)) fail('packages/cli/dist/bin.mjs is missing: run `pnpm -r build` first')
const run = spawnSync(process.execPath, [bin, 'migrate', 'generate'], {
  cwd: target,
  encoding: 'utf8',
  env: { ...process.env, CI: '1' },
})
const output = `${run.stdout}${run.stderr}`
if (run.status !== 0 || !/No schema changes/.test(output)) {
  fail(
    `\`nilpress migrate generate\` in the template did not report "No schema changes": the starter's migrations are stale (regenerate them in examples/starter)\n${output}`,
  )
}
// `migrate generate` writes the build output (`.nilpress/`) into the copy: it is not part of the template.
rmSync(join(target, '.nilpress'), { recursive: true, force: true })

for (const file of listFiles(target)) {
  if (readFileSync(file, 'utf8').includes('workspace:')) fail(`${file} still contains workspace:`)
}
console.log(`copy-template: templates/starter ready (${listFiles(target).length} files)`)
