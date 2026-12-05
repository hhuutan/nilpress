import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { sourceHash } from '../source-hash.mjs'

const scratch = mkdtempSync(join(tmpdir(), 'nilpress-source-hash-test-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

const write = (root, path, content) => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

/** A tree with runtime sources, tests, docs and build output. */
function tree(name) {
  const root = join(scratch, name)
  const files = {
    'packages/core/src/index.ts': "export const VERSION = '0.1.0'\n",
    'packages/core/src/system/free-limits.json': '{ "listPageSize": 48 }\n',
    'packages/cli/src/bench.ts': 'export {}\n',
    'themes/starter/src/page.tsx': 'export const Page = () => null\n',
    'themes/starter/src/style.css': 'body { margin: 0 }\n',
    // A plugin the starter's Worker bundles.
    'plugins/telegram/src/index.ts': 'export const telegram = () => ({})\n',
    // Not runtime sources.
    'packages/core/src/index.test.ts': 'test\n',
    'packages/core/src/render.spec.tsx': 'spec\n',
    'packages/core/src/test/helper.ts': 'helper\n',
    'packages/core/src/__tests__/a.ts': 'a\n',
    'packages/core/test/contract.test.ts': 'test\n',
    'packages/core/dist/index.js': 'built\n',
    'packages/core/src/node_modules/x/index.js': 'dependency\n',
    'plugins/telegram/src/index.test.ts': 'test\n',
    'plugins/telegram/dist/index.js': 'built\n',
    'examples/starter/nilpress.config.ts': 'export default {}\n',
    'packages/core/README.md': 'readme\n',
    'themes/starter/README.md': 'readme\n',
    'docs/free-plan.md': 'docs\n',
    'scripts/budgets/calibration.json': '{}\n',
  }
  for (const [path, content] of Object.entries(files)) write(root, path, content)
  return root
}

describe('sourceHash', () => {
  test('the hash changes with a theme file, free-limits.json or a core source, and not with a test file or the docs', async () => {
    const root = tree('a')
    const base = await sourceHash(root)
    assert.match(base, /^[0-9a-f]{64}$/)
    assert.equal(await sourceHash(root), base)

    const changes = async (path, content) => {
      write(root, path, content)
      const hash = await sourceHash(root)
      return hash
    }
    // Runtime sources, a bundled plugin's included: each change moves the hash, and restoring
    // it brings the hash back.
    for (const [path, before] of [
      ['themes/starter/src/page.tsx', 'export const Page = () => null\n'],
      ['themes/starter/src/style.css', 'body { margin: 0 }\n'],
      ['plugins/telegram/src/index.ts', 'export const telegram = () => ({})\n'],
      ['packages/core/src/system/free-limits.json', '{ "listPageSize": 48 }\n'],
      ['packages/core/src/index.ts', "export const VERSION = '0.1.0'\n"],
      ['packages/cli/src/bench.ts', 'export {}\n'],
    ]) {
      assert.notEqual(await changes(path, `${before} `), base, path)
      assert.equal(await changes(path, before), base, path)
    }
    // A new runtime source moves it too, and removing it brings the hash back.
    assert.notEqual(await changes('themes/starter/src/new.ts', 'export {}\n'), base)
    rmSync(join(root, 'themes/starter/src/new.ts'))
    assert.equal(await sourceHash(root), base)
    // A renamed file moves it: the path is hashed with the content.
    rmSync(join(root, 'packages/cli/src/bench.ts'))
    assert.notEqual(await changes('packages/cli/src/bench2.ts', 'export {}\n'), base)
    rmSync(join(root, 'packages/cli/src/bench2.ts'))
    write(root, 'packages/cli/src/bench.ts', 'export {}\n')
    assert.equal(await sourceHash(root), base)

    // Tests, docs, build output, dependencies and other scripts do not.
    for (const path of [
      'packages/core/src/index.test.ts',
      'packages/core/src/render.spec.tsx',
      'packages/core/src/test/helper.ts',
      'packages/core/src/__tests__/a.ts',
      'packages/core/src/tests/b.ts',
      'packages/core/test/contract.test.ts',
      'packages/core/dist/index.js',
      'packages/core/src/dist/chunk.js',
      'packages/core/src/node_modules/x/index.js',
      'packages/core/README.md',
      'themes/starter/README.md',
      'docs/free-plan.md',
      'docs/new.md',
      'scripts/budgets/calibration.json',
      'plugins/telegram/src/index.test.ts',
      'plugins/telegram/src/test/helper.ts',
      'plugins/telegram/dist/index.js',
      // The site's own config is no runtime source of Nilpress.
      'examples/starter/nilpress.config.ts',
    ]) {
      assert.equal(await changes(path, 'changed\n'), base, path)
    }
  })

  test('the hash is the same in another checkout location', async () => {
    const root = tree('b')
    const copy = join(scratch, 'elsewhere', 'deeper', 'b')
    cpSync(root, copy, { recursive: true })
    assert.equal(await sourceHash(copy), await sourceHash(root))
  })

  test('the hash of a tree without runtime sources fails loudly', async () => {
    const root = join(scratch, 'empty')
    write(root, 'docs/a.md', 'docs\n')
    await assert.rejects(sourceHash(root), /no runtime sources/)
  })
})
