#!/usr/bin/env node
/**
 * Builds the published `dist/` of the workspace package in the current directory.
 *
 *   node ../../scripts/build-package.mjs [--metafile <file>]
 *
 * The workspace manifest points `exports`/`bin` at `src/` (Vitest and `tsc` use the sources);
 * `publishConfig.exports`/`publishConfig.bin` point at `dist/`, and `pnpm pack` writes those into
 * the packed manifest. This script builds what they point at:
 *
 * - every `publishConfig.exports` key whose `import` target is `./dist/<x>.js`, from the workspace
 *   `exports` target of the same key (`./src/<x>.ts` or `.tsx`);
 * - every `publishConfig.bin` target `./dist/<x>.mjs`, from the workspace `bin` target, starting
 *   with exactly one `#!/usr/bin/env node` line;
 * - the declarations (`tsc -p tsconfig.build.json`) when an export has a `types` target;
 * - the repo-root `LICENSE`, copied into the package directory (gitignored there).
 *
 * esbuild bundles the package's own sources and keeps its `dependencies`, `peerDependencies` and
 * `node:*` imports external. `--metafile <file>` writes esbuild's metafile (outside `dist/`, so it
 * is never published).
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import * as esbuild from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cwd = process.cwd()
const { values: options } = parseArgs({ options: { metafile: { type: 'string' } } })

const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
const publish = pkg.publishConfig ?? {}

function fail(message) {
  console.error(`build-package (${pkg.name}): ${message}`)
  process.exit(1)
}

/** `./dist/<x>.<ext>` → `<x>`, or null when the target is not a top-level dist file. */
function distName(target, ext) {
  const m = typeof target === 'string' ? /^\.\/dist\/([\w.-]+)\.(m?js)$/.exec(target) : null
  return m !== null && m[2] === ext ? m[1] : null
}

function sourceOf(target, what) {
  if (typeof target !== 'string' || !/^\.\/src\/.+\.tsx?$/.test(target)) {
    fail(`${what} must point at ./src/<file>.ts or .tsx in the workspace manifest, got ${target}`)
  }
  return target
}

/** Entry name → source file, per output extension (`.js` for exports, `.mjs` for bins). */
const entries = { js: {}, mjs: {} }
let wantsTypes = false

for (const [key, value] of Object.entries(publish.exports ?? {})) {
  if (typeof value !== 'object' || value === null) continue
  const name = distName(value.import, 'js')
  if (name === null) continue
  const source = typeof pkg.exports === 'string' && key === '.' ? pkg.exports : pkg.exports?.[key]
  entries.js[name] = sourceOf(source, `exports["${key}"]`)
  if (value.types !== undefined) wantsTypes = true
}

const bins = typeof publish.bin === 'string' ? { [pkg.name]: publish.bin } : (publish.bin ?? {})
const sourceBins = typeof pkg.bin === 'string' ? { [pkg.name]: pkg.bin } : (pkg.bin ?? {})
const binOutputs = []
for (const [command, target] of Object.entries(bins)) {
  const name = distName(target, 'mjs')
  if (name === null) fail(`publishConfig.bin.${command} must be ./dist/<file>.mjs, got ${target}`)
  entries.mjs[name] = sourceOf(sourceBins[command], `bin.${command}`)
  binOutputs.push(join(cwd, target))
}

const hasJs = Object.keys(entries.js).length > 0
const hasBin = binOutputs.length > 0
const SHEBANG = '#!/usr/bin/env node'

if (hasJs || hasBin) {
  rmSync(join(cwd, 'dist'), { recursive: true, force: true })
  const external = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    'node:*',
  ]
  const inputs = {}
  for (const ext of ['js', 'mjs']) {
    if (Object.keys(entries[ext]).length === 0) continue
    const result = await esbuild.build({
      absWorkingDir: cwd,
      entryPoints: entries[ext],
      outdir: 'dist',
      outExtension: { '.js': `.${ext}` },
      bundle: true,
      format: 'esm',
      splitting: true,
      target: hasBin ? 'node20' : 'es2022',
      platform: hasBin ? 'node' : 'neutral',
      jsx: 'automatic',
      jsxImportSource: 'hono/jsx',
      external,
      minify: false,
      metafile: true,
      logLevel: 'warning',
    })
    Object.assign(inputs, result.metafile.inputs)
  }
  if (options.metafile !== undefined) {
    writeFileSync(resolve(options.metafile), `${JSON.stringify({ inputs }, null, 2)}\n`)
  }
  // esbuild keeps a source hashbang and would add a banner after it: write exactly one.
  for (const file of binOutputs) {
    const code = readFileSync(file, 'utf8').replace(/^(#![^\n]*\n)+/, '')
    writeFileSync(file, `${SHEBANG}\n${code}`)
    chmodSync(file, 0o755)
  }
}

if (wantsTypes) {
  const tsc = createRequire(join(cwd, 'package.json')).resolve('typescript/bin/tsc')
  const r = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
    cwd,
    stdio: 'inherit',
    shell: false,
  })
  if (r.status !== 0) fail('tsc -p tsconfig.build.json failed')
}

copyFileSync(join(root, 'LICENSE'), join(cwd, 'LICENSE'))
