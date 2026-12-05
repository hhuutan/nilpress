import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const script = join(root, 'scripts/build-package.mjs')
const coreDir = join(root, 'packages/core')
const cliDir = join(root, 'packages/cli')

/** Runs `scripts/build-package.mjs` in a package directory, as its `build` script does. */
function build(dir, args = []) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' })
  assert.equal(r.status, 0, `build failed in ${dir}\n${r.stdout}\n${r.stderr}`)
}

/** Every module specifier a bundled ES module imports, statically or dynamically. */
function specifiers(code) {
  const found = []
  const patterns = [
    /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) for (const m of code.matchAll(re)) found.push(m[1])
  return found
}

const jsFiles = (dir) => readdirSync(dir).filter((f) => f.endsWith('.js') || f.endsWith('.mjs'))

describe('@nilpress/core', () => {
  const dist = join(coreDir, 'dist')
  before(() => build(coreDir))

  test('builds core', () => {
    for (const f of ['index.js', 'shared.js', 'index.d.ts', 'shared.d.ts']) {
      assert.ok(existsSync(join(dist, f)), `dist/${f} is missing`)
    }
    const index = readFileSync(join(dist, 'index.js'), 'utf8')
    assert.ok(specifiers(index).length > 0, 'dist/index.js imports nothing')
    for (const file of jsFiles(dist)) {
      for (const spec of specifiers(readFileSync(join(dist, file), 'utf8'))) {
        assert.ok(
          spec === 'hono' || spec.startsWith('hono/') || spec.startsWith('./'),
          `dist/${file} imports ${spec}`,
        )
        assert.ok(!spec.endsWith('.ts') && !spec.endsWith('.tsx'), `dist/${file} imports ${spec}`)
      }
    }
    const url = new URL(`file://${join(dist, 'index.js')}`).href
    const r = spawnSync(
      process.execPath,
      ['-e', `import(${JSON.stringify(url)}).then((m) => console.log(typeof m.createApp))`],
      { encoding: 'utf8' },
    )
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim(), 'function')
  })

  test('copies LICENSE', () => {
    assert.equal(
      readFileSync(join(coreDir, 'LICENSE'), 'utf8'),
      readFileSync(join(root, 'LICENSE'), 'utf8'),
    )
  })
})

describe('nilpress (CLI)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nilpress-build-'))
  const metafile = join(tmp, 'meta.json')
  before(() => build(cliDir, ['--metafile', metafile]))
  after(() => rmSync(tmp, { recursive: true, force: true }))

  test('builds the CLI', () => {
    const bin = readFileSync(join(cliDir, 'dist/bin.mjs'), 'utf8')
    assert.ok(bin.startsWith('#!/usr/bin/env node\n'), 'dist/bin.mjs has no node shebang')
    assert.equal(bin.match(/^#!/gm)?.length, 1, 'dist/bin.mjs has more than one shebang')
    const meta = JSON.parse(readFileSync(metafile, 'utf8'))
    const inputs = Object.keys(meta.inputs).map((i) => resolve(cliDir, i))
    assert.ok(inputs.includes(join(cliDir, 'src/bin.ts')), 'src/bin.ts is not an input')
    const fromCore = inputs.filter((i) => !relative(coreDir, i).startsWith(`..${sep}`))
    assert.deepEqual(fromCore, [], 'the CLI bundles @nilpress/core')
    const r = spawnSync(process.execPath, [join(cliDir, 'dist/bin.mjs'), '--help'], {
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /doctor/)
  })
})
