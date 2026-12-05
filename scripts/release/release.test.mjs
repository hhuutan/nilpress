import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { sourceHash } from './source-hash.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const script = (name) => join(here, name)
const scratch = mkdtempSync(join(tmpdir(), 'nilpress-release-test-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

const URL_ = 'git+https://github.com/fx/fx.git'
const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(
    path,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
  )
}
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
let counter = 0

/** The gate statistic a release needs: each class's p90 and the pooled p99 of the requests. */
const STATISTIC = 'p90-class+p99-pooled'

/** The ISO timestamp `n` hours before now. */
const hoursAgo = (n) => new Date(Date.now() - n * 3_600_000).toISOString()

/** A tiny workspace: core, cli (bin), create-nilpress (bin + template), private app. */
function fixture(version = '0.2.0') {
  const root = join(scratch, `fx${counter++}`)
  const pkg = (name, dir, extra) => ({
    name,
    version,
    description: `The ${name} package.`,
    keywords: ['nilpress'],
    license: 'MIT',
    repository: { type: 'git', url: URL_, directory: dir },
    type: 'module',
    files: ['dist'],
    publishConfig: { access: 'public' },
    ...extra,
  })
  write(join(root, 'package.json'), {
    name: 'fx-root',
    private: true,
    repository: { type: 'git', url: URL_ },
  })
  write(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  write(join(root, 'scripts/budgets/calibration.json'), { source: 'fixture', gates: [] })
  write(join(root, 'scripts/release/packages.json'), [
    '@nilpress/core',
    'nilpress',
    'create-nilpress',
  ])
  write(
    join(root, 'packages/core/package.json'),
    pkg('@nilpress/core', 'packages/core', {
      exports: { '.': './src/index.ts' },
      publishConfig: {
        access: 'public',
        exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
      },
    }),
  )
  write(join(root, 'packages/core/src/index.ts'), `export const VERSION = '${version}'\n`)
  write(
    join(root, 'packages/core/src/system/contract.ts'),
    `export const WORKER_VERSION = '${version}'\n`,
  )
  write(join(root, 'packages/core/src/system/free-limits.json'), { listPageSize: 48 })
  write(join(root, 'themes/starter/src/index.tsx'), 'export const theme = {}\n')
  write(join(root, 'packages/core/dist/index.js'), 'export {}\n')
  write(join(root, 'packages/core/dist/index.d.ts'), 'export {}\n')
  write(
    join(root, 'packages/nilpress/package.json'),
    pkg('nilpress', 'packages/nilpress', {
      bin: { nilpress: './src/bin.ts' },
      publishConfig: { access: 'public', bin: { nilpress: './dist/bin.mjs' } },
      peerDependencies: { '@nilpress/core': 'workspace:^' },
      devDependencies: { '@nilpress/core': 'workspace:^' },
    }),
  )
  write(join(root, 'packages/nilpress/dist/bin.mjs'), '#!/usr/bin/env node\n')
  write(
    join(root, 'packages/create/package.json'),
    pkg('create-nilpress', 'packages/create', {
      files: ['dist', 'templates'],
      bin: { 'create-nilpress': './src/index.ts' },
      publishConfig: { access: 'public', bin: { 'create-nilpress': './dist/index.mjs' } },
      devDependencies: { '@nilpress/core': 'workspace:^' },
    }),
  )
  write(join(root, 'packages/create/dist/index.mjs'), '#!/usr/bin/env node\n')
  write(join(root, 'packages/create/templates/starter/package.json'), {
    name: 'site',
    dependencies: { '@nilpress/core': `^${version}` },
  })
  write(join(root, 'packages/app/package.json'), { name: 'app', private: true, version: '0.0.0' })
  for (const d of ['core', 'nilpress', 'create'])
    write(join(root, `packages/${d}/LICENSE`), 'MIT\n')
  // A committed git tree, as a release is checked in: `check.mjs --tag` reads its git status.
  git(root, 'init', '-q')
  commitAll(root)
  return root
}

/** `git <args>` in `root`, with a fixed identity and no hooks or signing. */
function git(root, ...args) {
  const r = spawnSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { cwd: root, encoding: 'utf8' },
  )
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}

/** Commits every change of the fixture at `root`. */
function commitAll(root) {
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '--allow-empty', '-m', 'fixture')
}

const node = (file, args, options = {}) =>
  spawnSync(process.execPath, [script(file), ...args], { encoding: 'utf8', ...options })

const pj = (root, dir) => join(root, 'packages', dir, 'package.json')
const edit = (root, dir, fn) => {
  const manifest = read(pj(root, dir))
  fn(manifest)
  write(pj(root, dir), manifest)
}

describe('version', () => {
  test('version bumps', () => {
    const root = fixture('0.1.0')
    const result = node('version.mjs', ['0.2.0', '--root', root])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /v0\.2\.0/)
    for (const d of ['core', 'nilpress', 'create']) assert.equal(read(pj(root, d)).version, '0.2.0')
    assert.equal(read(pj(root, 'app')).version, '0.0.0')
    assert.equal(
      readFileSync(join(root, 'packages/core/src/index.ts'), 'utf8'),
      "export const VERSION = '0.2.0'\n",
    )
    assert.equal(
      readFileSync(join(root, 'packages/core/src/system/contract.ts'), 'utf8'),
      "export const WORKER_VERSION = '0.2.0'\n",
    )
  })

  test('version refuses a contract.ts without WORKER_VERSION and writes nothing', () => {
    const root = fixture('0.1.0')
    write(join(root, 'packages/core/src/system/contract.ts'), 'export {}\n')
    const result = node('version.mjs', ['0.2.0', '--root', root])
    assert.equal(result.status, 1)
    assert.equal(read(pj(root, 'core')).version, '0.1.0')
  })

  for (const bad of ['0.1.0', 'banana', '0.0.9', '0.1.0-beta.1']) {
    test(`version rejects ${bad} and writes nothing`, () => {
      const root = fixture('0.1.0')
      const result = node('version.mjs', [bad, '--root', root])
      assert.equal(result.status, 1)
      for (const d of ['core', 'nilpress', 'create'])
        assert.equal(read(pj(root, d)).version, '0.1.0')
      assert.equal(
        readFileSync(join(root, 'packages/core/src/index.ts'), 'utf8'),
        "export const VERSION = '0.1.0'\n",
      )
    })
  }

  test('a prerelease is greater than the previous release', () => {
    const root = fixture('0.1.0')
    assert.equal(node('version.mjs', ['0.2.0-beta.1', '--root', root]).status, 0)
  })

  test('a pre-release version goes end to end: version.mjs, then check.mjs --tag', async () => {
    const root = fixture('0.0.0')
    const result = node('version.mjs', ['0.1.0-beta.1', '--root', root])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /tag: v0\.1\.0-beta\.1/)
    for (const d of ['core', 'nilpress', 'create'])
      assert.equal(read(pj(root, d)).version, '0.1.0-beta.1')
    assert.equal(
      readFileSync(join(root, 'packages/core/src/index.ts'), 'utf8'),
      "export const VERSION = '0.1.0-beta.1'\n",
    )
    assert.equal(
      readFileSync(join(root, 'packages/core/src/system/contract.ts'), 'utf8'),
      "export const WORKER_VERSION = '0.1.0-beta.1'\n",
    )
    // A later pre-release and the final version follow it; the same one or an earlier one does not.
    for (const [next, status] of [
      ['0.1.0-beta.1', 1],
      ['0.1.0-alpha.9', 1],
      ['0.0.9', 1],
    ]) {
      assert.equal(node('version.mjs', [next, '--root', root]).status, status, next)
    }
    commitAll(root)
    // One failed gate run of the bumped tree, as a pre-release publishes it.
    write(join(root, 'scripts/budgets/calibration.json'), {
      source: 'fixture',
      gates: [
        {
          date: hoursAgo(1),
          nilpressVersion: '0.1.0-beta.1',
          sourceHash: await sourceHash(root),
          statistic: STATISTIC,
          violations: 8,
          complete: true,
          incomplete: [],
          pooledOver7: 15,
          classP90: { 'page.item': 8 },
        },
      ],
    })
    const plain = node('check.mjs', ['--root', root])
    assert.equal(plain.status, 0, plain.stdout + plain.stderr)
    const tagged = node('check.mjs', ['--root', root, '--tag', 'v0.1.0-beta.1'])
    assert.equal(tagged.status, 0, tagged.stdout + tagged.stderr)
    assert.match(tagged.stdout, /^gate not passed: budgets: .*records 1 gate, two are needed/m)
    // The final tag of the same tree is refused: its version differs, and so would its gates.
    const final = node('check.mjs', ['--root', root, '--tag', 'v0.1.0'])
    assert.equal(final.status, 1, final.stdout)
    assert.match(final.stdout, /^tag: v0\.1\.0 does not match the package version 0\.1\.0-beta\.1/m)
    assert.match(final.stdout, /^budgets: .*records 1 gate, two are needed/m)
    // The next steps: a later pre-release, then the final version.
    for (const next of ['0.1.0-beta.2', '0.1.0-rc.1', '0.1.0']) {
      const bumped = node('version.mjs', [next, '--root', root])
      assert.equal(bumped.status, 0, `${next}: ${bumped.stderr}`)
      assert.equal(read(pj(root, 'core')).version, next)
    }
  })
})

describe('check', () => {
  test('check passes a good fixture', () => {
    const result = node('check.mjs', ['--root', fixture()])
    assert.equal(result.status, 0, result.stdout + result.stderr)
  })

  const GATE = /run the Free-plan gate \(RELEASING\.md, check 1\)/
  const calibration = (root, body) =>
    write(join(root, 'scripts/budgets/calibration.json'), { source: 'fixture', ...body })
  /** A passing gate of 0.2.0 run `hours` ago on the runtime sources hashed `hash`. */
  const gate = (hash, hours, over = {}) => ({
    date: hoursAgo(hours),
    nilpressVersion: '0.2.0',
    sourceHash: hash,
    statistic: STATISTIC,
    violations: 0,
    complete: true,
    incomplete: [],
    pooledOver7: 3,
    classP90: { 'page.item': 6, 'page.list': 5, 'cron.tick:purge.flush': 2 },
    ...over,
  })
  /**
   * Records gates A (`a` overrides) and B (`b` overrides) of `root`'s runtime sources, 36 and
   * 12 hours ago.
   */
  const gated = async (root, a = {}, b = {}) => {
    const hash = await sourceHash(root)
    calibration(root, { gates: [gate(hash, 36, a), gate(hash, 12, b)] })
    return hash
  }
  const tag = (root) => node('check.mjs', ['--root', root, '--tag', 'v0.2.0'])
  const refused = (result, pattern) => {
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout + result.stderr, pattern)
    assert.match(result.stdout + result.stderr, GATE)
  }
  const accepted = (result) => assert.equal(result.status, 0, result.stdout + result.stderr)

  test('accepts two valid gates', async () => {
    const root = fixture()
    await gated(root)
    accepted(tag(root))
    // A plain check reads no gate.
    accepted(node('check.mjs', ['--root', fixture()]))
  })

  test('refuses a single gate', async () => {
    const root = fixture()
    const hash = await gated(root)
    calibration(root, { gates: [gate(hash, 12)] })
    refused(tag(root), /records 1 gate, two are needed/)
    calibration(root, { gates: [] })
    refused(tag(root), /records 0 gates, two are needed/)
    calibration(root, { gates: [gate(hash, 60), gate(hash, 36), gate(hash, 12)] })
    refused(tag(root), /records 3 gates, two are needed/)
  })

  test('refuses the old single gate key', async () => {
    const root = fixture()
    const hash = await gated(root)
    calibration(root, { gate: gate(hash, 12) })
    refused(tag(root), /still has the single `gate` key: record gates A and B as `gates`/)
    // Even beside two valid gates.
    calibration(root, { gate: gate(hash, 12), gates: [gate(hash, 36), gate(hash, 12)] })
    refused(tag(root), /still has the single `gate` key/)
  })

  test("refuses a tag whose runtime sources differ from the gates'", async () => {
    const root = fixture()
    await gated(root)
    accepted(tag(root))
    // free-limits.json, a theme file, a core source: each one alone is refused.
    for (const [path, changed] of [
      ['packages/core/src/system/free-limits.json', '{ "listPageSize": 12 }\n'],
      ['themes/starter/src/index.tsx', 'export const theme = { changed: true }\n'],
      ['packages/core/src/render.ts', 'export {}\n'],
    ]) {
      const tree = fixture()
      await gated(tree)
      write(join(tree, path), changed)
      refused(tag(tree), /runtime sources differ from the ones gates A and B measured/)
    }
    // A test file or a doc is no runtime source (committed: an uncommitted change is refused).
    write(join(root, 'packages/core/src/render.test.ts'), 'test\n')
    write(join(root, 'docs/free-plan.md'), 'docs\n')
    commitAll(root)
    accepted(tag(root))
    // Two gates of different sources are no pair, whatever the tree.
    const hash = await sourceHash(root)
    calibration(root, { gates: [gate('0'.repeat(64), 36), gate(hash, 12)] })
    refused(tag(root), /gates A and B measured different runtime sources/)
    calibration(root, { gates: [gate(hash, 36), gate(undefined, 12)] })
    refused(tag(root), /gate B records no runtime-source hash/)
  })

  test('refuses a tag while the runtime sources have uncommitted changes', async () => {
    const UNCOMMITTED = /uncommitted changes under packages, themes or plugins/
    // A tracked source changed, a new theme file, a new plugin file, a new test file (the hash
    // is unchanged, but the tree is no longer the commit's).
    for (const [path, content] of [
      ['packages/core/src/index.ts', "export const VERSION = '0.2.0' // edited\n"],
      ['themes/starter/src/extra.tsx', 'export {}\n'],
      ['plugins/telegram/src/index.ts', 'export {}\n'],
      ['packages/core/src/render.test.ts', 'test\n'],
    ]) {
      const root = fixture()
      write(join(root, path), content)
      await gated(root)
      const result = tag(root)
      assert.equal(result.status, 1, result.stdout + result.stderr)
      assert.match(result.stdout, UNCOMMITTED)
      assert.ok(result.stdout.includes(path), result.stdout)
      // Committed, the same tree is accepted.
      commitAll(root)
      accepted(tag(root))
    }
    // A change outside them is no reason; a plain check reads no git status.
    const root = fixture()
    await gated(root)
    write(join(root, 'docs/free-plan.md'), 'docs\n')
    accepted(tag(root))
    write(join(root, 'packages/core/src/extra.ts'), 'export {}\n')
    accepted(node('check.mjs', ['--root', root]))
    // Outside a git work tree, nothing tells.
    const plain = fixture()
    rmSync(join(plain, '.git'), { recursive: true, force: true })
    await gated(plain)
    const result = tag(plain)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /cannot read the git status of the runtime sources/)
  })

  test('refuses two gates under 12 hours apart', async () => {
    const root = fixture()
    const hash = await gated(root)
    calibration(root, { gates: [gate(hash, 23.9), gate(hash, 12)] })
    refused(tag(root), /gate B ran less than 12 hours after gate A/)
    // B before A is no pair either.
    calibration(root, { gates: [gate(hash, 12), gate(hash, 36)] })
    refused(tag(root), /gate B ran less than 12 hours after gate A/)
    calibration(root, { gates: [gate(hash, 24.1), gate(hash, 12)] })
    accepted(tag(root))
  })

  test('refuses more than 10 pooled samples over 7 ms across both gates', async () => {
    const root = fixture()
    await gated(root, { pooledOver7: 6 }, { pooledOver7: 5 })
    refused(tag(root), /11 pooled samples over 7 ms across gates A and B, at most 10/)
    await gated(root, { pooledOver7: 5 }, { pooledOver7: 5 })
    accepted(tag(root))
    await gated(root, { pooledOver7: 0 }, { pooledOver7: 10 })
    accepted(tag(root))
    for (const bad of [undefined, null, -1, 1.5]) {
      await gated(root, {}, { pooledOver7: bad })
      refused(tag(root), /gate B records no count of pooled samples over 7 ms/)
    }
  })

  test('refuses a class at p90 7 in both gates', async () => {
    const root = fixture()
    await gated(
      root,
      { classP90: { 'page.item': 7, 'page.list': 7, 'cron.tick:purge.flush': 7 } },
      { classP90: { 'page.item': 7, 'page.list': 6, 'cron.tick:purge.flush': 7 } },
    )
    refused(tag(root), /page\.item is at p90 7 ms in both gates/)
    refused(tag(root), /cron\.tick:purge\.flush is at p90 7 ms in both gates/)
    assert.doesNotMatch(tag(root).stdout, /page\.list is at p90/)
    // At 7 in one gate only, it passes.
    await gated(root, { classP90: { 'page.item': 7 } }, { classP90: { 'page.item': 6 } })
    accepted(tag(root))
    await gated(root, {}, { classP90: undefined })
    refused(tag(root), /gate B records no per-class p90/)
  })

  test('refuses a per-class p90 that is no number', async () => {
    const root = fixture()
    // A string "7" in both gates would never equal 7: the cross-gate rule must not miss it.
    for (const bad of ['7', null, true, [7], { ms: 7 }, Number.NaN, -1]) {
      await gated(root, { classP90: { 'page.item': bad } }, { classP90: { 'page.item': 7 } })
      refused(tag(root), /gate A records a per-class p90 that is no number of ms \(page\.item\)/)
    }
    await gated(root, {}, { classP90: { 'page.item': 6, 'page.list': '5' } })
    refused(tag(root), /gate B records a per-class p90 that is no number of ms \(page\.list\)/)
    await gated(root, { classP90: { 'page.item': 6.5 } }, { classP90: { 'page.item': 0 } })
    accepted(tag(root))
  })

  test('refuses a gate timestamp without a time zone', async () => {
    const root = fixture()
    // Local time: the hours between A and B would depend on the machine that checks them.
    const local = hoursAgo(12).slice(0, 16)
    await gated(root, {}, { date: local })
    refused(tag(root), /gate B has no valid timestamp/)
    await gated(root, {}, { date: hoursAgo(12).slice(0, 19) })
    refused(tag(root), /gate B has no valid timestamp/)
    // An explicit offset is a time zone.
    const offset = new Date(Date.now() - 12 * 3_600_000 + 2 * 3_600_000)
      .toISOString()
      .replace('Z', '+02:00')
    await gated(root, {}, { date: offset })
    accepted(tag(root))
  })

  test('refuses a gate dated in the future', async () => {
    const root = fixture()
    const hash = await sourceHash(root)
    calibration(root, { gates: [gate(hash, 36), gate(hash, -1)] })
    refused(tag(root), /gate B is dated in the future/)
    calibration(root, { gates: [gate(hash, -48), gate(hash, -24)] })
    refused(tag(root), /gate A is dated in the future/)
    // A minute of clock skew is tolerated.
    calibration(root, { gates: [gate(hash, 36), gate(hash, -1 / 60)] })
    accepted(tag(root))
  })

  test('refuses a tag without two passing Free gates', async () => {
    for (const over of [
      { violations: 2 },
      { violations: undefined },
      { date: 'not a date' },
      { date: undefined },
      // A day alone cannot tell 12 hours apart.
      { date: hoursAgo(12).slice(0, 10) },
    ]) {
      const root = fixture()
      await gated(root, {}, over)
      refused(tag(root), /gate B/)
      // Gate A is checked alike.
      await gated(root, over, {})
      refused(tag(root), /gate A/)
      accepted(node('check.mjs', ['--root', root]))
    }
    const missing = fixture()
    rmSync(join(missing, 'scripts/budgets/calibration.json'))
    refused(tag(missing), /missing or invalid/)
  })

  test('refuses a tag when calibration.json has no gates key', () => {
    const root = fixture()
    write(join(root, 'scripts/budgets/calibration.json'), { source: 'fixture', referenceMs: 0.262 })
    refused(tag(root), /records no gates/)
    calibration(root, { gates: null })
    refused(tag(root), /records no gates/)
  })

  test('refuses a tag when a Free gate measured another version', async () => {
    const root = fixture()
    await gated(root, {}, { nilpressVersion: '0.1.9' })
    refused(tag(root), /gate B measured 0\.1\.9, not 0\.2\.0/)
    await gated(root, { nilpressVersion: null }, {})
    refused(tag(root), /gate A measured null, not 0\.2\.0/)
  })

  test('refuses a tag when a Free gate measured an incomplete run', async () => {
    const root = fixture()
    await gated(
      root,
      {},
      { complete: false, incomplete: ['2 cron ticks measured, at least 3 needed'] },
    )
    refused(
      tag(root),
      /gate B measured an incomplete run \(2 cron ticks measured, at least 3 needed\)/,
    )
    // A gate recorded without completeness is refused too.
    await gated(root, { complete: undefined, incomplete: undefined }, {})
    refused(tag(root), /gate A measured an incomplete run/)
  })

  test('refuses a tag when the later Free gate is older than 30 days', async () => {
    const root = fixture()
    const hash = await gated(root)
    calibration(root, { gates: [gate(hash, 31 * 24 + 24), gate(hash, 31 * 24)] })
    refused(tag(root), /the Free-plan gates are older than 30 days/)
    calibration(root, { gates: [gate(hash, 29 * 24 + 24), gate(hash, 29 * 24)] })
    accepted(tag(root))
  })

  test('refuses a gate recorded without the statistic', async () => {
    const root = fixture()
    // A gate judged on each class's p99 (its max at 50 samples), as before the rule changed.
    for (const statistic of [undefined, 'p99-class']) {
      await gated(root, {}, { statistic })
      refused(tag(root), /gate B was not judged on each class's p90 and the pooled p99/)
    }
    await gated(root)
    accepted(tag(root))
  })

  describe('a pre-release tag', () => {
    const BETA = '0.2.0-beta.1'
    const INFO = /^gate not passed: /
    const betaTag = (root) => node('check.mjs', ['--root', root, '--tag', `v${BETA}`])
    const infoLines = (result) => result.stdout.split('\n').filter((l) => INFO.test(l))
    /**
     * Failed gates of `version`, as a pre-release publishes them: A with a violation, B 2 hours
     * after it with too many pooled samples over 7 ms, page.item at p90 7 in both, B of other
     * runtime sources than A's.
     */
    const failed = (hash, version) => [
      gate(hash, 14, { nilpressVersion: version, violations: 8, classP90: { 'page.item': 7 } }),
      gate('f'.repeat(64), 12, {
        nilpressVersion: version,
        pooledOver7: 9,
        classP90: { 'page.item': 7 },
      }),
    ]

    test('a pre-release tag with failed gates is accepted with the information lines', async () => {
      const root = fixture(BETA)
      const hash = await sourceHash(root)
      calibration(root, { gates: failed(hash, BETA) })
      const result = betaTag(root)
      accepted(result)
      assert.match(result.stdout, /release check passed for 3 packages/)
      const lines = infoLines(result)
      for (const pattern of [
        /gate A had 8 violation\(s\)/,
        /gates A and B measured different runtime sources/,
        /gate B ran less than 12 hours after gate A/,
        /12 pooled samples over 7 ms across gates A and B, at most 10/,
        /page\.item is at p90 7 ms in both gates/,
      ]) {
        assert.ok(
          lines.some((l) => pattern.test(l)),
          `no information line matches ${pattern}:\n${result.stdout}`,
        )
      }
      // Every line of the output is an information line or the pass line: no problem.
      for (const line of result.stdout.split('\n').filter(Boolean)) {
        assert.match(line, /^gate not passed: |^release check passed/)
      }

      // A single failed gate, of another version, older than 30 days and of other sources.
      calibration(root, {
        gates: [gate('0'.repeat(64), 40 * 24, { nilpressVersion: '0.1.0', violations: 17 })],
      })
      const single = betaTag(root)
      accepted(single)
      assert.deepEqual(
        infoLines(single).map((l) => l.replace(INFO, '')),
        [
          'budgets: scripts/budgets/calibration.json records 1 gate, two are needed (A and B): run the Free-plan gate (RELEASING.md, check 1)',
        ],
      )

      // Two passing gates: nothing to report.
      calibration(root, {
        gates: [
          gate(hash, 36, { nilpressVersion: BETA }),
          gate(hash, 12, { nilpressVersion: BETA }),
        ],
      })
      const passing = betaTag(root)
      accepted(passing)
      assert.deepEqual(infoLines(passing), [])
    })

    test('the same failed gates refuse the final tag', async () => {
      const root = fixture()
      const hash = await sourceHash(root)
      calibration(root, { gates: failed(hash, '0.2.0') })
      const result = tag(root)
      refused(result, /gate A had 8 violation\(s\)/)
      assert.match(result.stdout, /^budgets: .*page\.item is at p90 7 ms in both gates/m)
      assert.deepEqual(infoLines(result), [])
      assert.doesNotMatch(result.stdout, /release check passed/)
      calibration(root, { gates: [gate(hash, 12, { violations: 8 })] })
      refused(tag(root), /records 1 gate, two are needed/)
    })

    test('a pre-release with an empty gates array is refused', async () => {
      const root = fixture(BETA)
      const NO_RUN =
        /budgets: scripts\/budgets\/calibration\.json records no gate run: a pre-release publishes its Free-plan gate result/
      calibration(root, { gates: [] })
      refused(betaTag(root), NO_RUN)
      // No gates key, gates that are no array, a file that is no object.
      calibration(root, {})
      refused(betaTag(root), NO_RUN)
      calibration(root, { gates: { A: gate(await sourceHash(root), 12) } })
      refused(betaTag(root), NO_RUN)
      write(join(root, 'scripts/budgets/calibration.json'), 'null\n')
      refused(betaTag(root), NO_RUN)
      // A file that is missing or no JSON.
      write(join(root, 'scripts/budgets/calibration.json'), '{ "gates": [\n')
      refused(betaTag(root), /calibration\.json is missing or invalid/)
      rmSync(join(root, 'scripts/budgets/calibration.json'))
      refused(betaTag(root), /calibration\.json is missing or invalid/)
    })

    test('a pre-release tag refuses every check that is not a gate', async () => {
      const withFailedGates = async (version = BETA) => {
        const root = fixture(version)
        calibration(root, { gates: failed(await sourceHash(root), version) })
        commitAll(root)
        return root
      }
      // Uncommitted runtime sources.
      let root = await withFailedGates()
      write(join(root, 'themes/starter/src/extra.tsx'), 'export {}\n')
      let result = betaTag(root)
      assert.equal(result.status, 1, result.stdout)
      assert.match(
        result.stdout,
        /^sources: uncommitted changes under packages, themes or plugins/m,
      )
      // A tag of another version.
      root = await withFailedGates('0.2.0-beta.2')
      result = betaTag(root)
      assert.equal(result.status, 1, result.stdout)
      assert.match(
        result.stdout,
        /^tag: v0\.2\.0-beta\.1 does not match the package version 0\.2\.0-beta\.2/m,
      )
      // VERSION and WORKER_VERSION.
      root = await withFailedGates()
      write(join(root, 'packages/core/src/index.ts'), "export const VERSION = '0.2.0'\n")
      write(
        join(root, 'packages/core/src/system/contract.ts'),
        "export const WORKER_VERSION = '0.2.0'\n",
      )
      commitAll(root)
      result = betaTag(root)
      assert.equal(result.status, 1, result.stdout)
      assert.match(result.stdout, /VERSION 0\.2\.0 differs from package version 0\.2\.0-beta\.1/)
      assert.match(
        result.stdout,
        /WORKER_VERSION 0\.2\.0 differs from package version 0\.2\.0-beta\.1/,
      )
      // Lockstep versions, a private package, a missing licence.
      root = await withFailedGates()
      edit(root, 'nilpress', (m) => {
        m.version = '0.2.0-beta.2'
        m.private = true
        delete m.license
      })
      result = betaTag(root)
      assert.equal(result.status, 1, result.stdout)
      assert.match(result.stdout, /^versions: listed packages differ/m)
      assert.match(result.stdout, /^nilpress: still private/m)
      assert.match(result.stdout, /^nilpress: missing license/m)
      // A pre-release tag is no way past a final version's gates: v0.2.0-beta.1 on 0.2.0.
      root = await withFailedGates('0.2.0')
      result = betaTag(root)
      assert.equal(result.status, 1, result.stdout)
      assert.match(
        result.stdout,
        /^tag: v0\.2\.0-beta\.1 does not match the package version 0\.2\.0/m,
      )
    })
  })

  const cases = [
    [
      'mismatched versions',
      /versions/,
      (r) =>
        edit(r, 'nilpress', (m) => {
          m.version = '0.2.1'
        }),
    ],
    ['tag mismatch', /v0\.3\.0 does not match/, () => {}, ['--tag', 'v0.3.0']],
    [
      'VERSION left behind',
      /VERSION 0\.1\.0/,
      (r) => write(join(r, 'packages/core/src/index.ts'), "export const VERSION = '0.1.0'\n"),
    ],
    [
      'WORKER_VERSION left behind',
      /WORKER_VERSION 0\.1\.0/,
      (r) =>
        write(
          join(r, 'packages/core/src/system/contract.ts'),
          "export const WORKER_VERSION = '0.1.0'\n",
        ),
    ],
    [
      'still private',
      /still private/,
      (r) =>
        edit(r, 'core', (m) => {
          m.private = true
        }),
    ],
    [
      'unlisted public package',
      /missing from scripts\/release\/packages\.json/,
      (r) =>
        edit(r, 'app', (m) => {
          delete m.private
        }),
    ],
    [
      'listed package missing',
      /missing from the workspace/,
      (r) =>
        write(join(r, 'scripts/release/packages.json'), [
          '@nilpress/core',
          'nilpress',
          'create-nilpress',
          'ghost',
        ]),
    ],
    [
      'pinned cross dependency',
      /devDependencies\.@nilpress\/core is "0\.2\.0"/,
      (r) =>
        edit(r, 'create', (m) => {
          m.devDependencies['@nilpress/core'] = '0.2.0'
        }),
    ],
    [
      'missing publishConfig.access',
      /publishConfig\.access/,
      (r) =>
        edit(r, 'core', (m) => {
          delete m.publishConfig.access
        }),
    ],
    [
      'different repository.url',
      /repository\.url/,
      (r) =>
        edit(r, 'core', (m) => {
          m.repository.url = 'git+https://github.com/other/x.git'
        }),
    ],
    [
      'missing license field',
      /missing license/,
      (r) =>
        edit(r, 'core', (m) => {
          delete m.license
        }),
    ],
    [
      'missing repository.directory',
      /repository\.directory/,
      (r) =>
        edit(r, 'core', (m) => {
          delete m.repository.directory
        }),
    ],
    [
      'missing files',
      /missing files/,
      (r) =>
        edit(r, 'core', (m) => {
          delete m.files
        }),
    ],
    ['tarball without LICENSE', /no LICENSE/, (r) => rmSync(join(r, 'packages/core/LICENSE'))],
    [
      'bin target absent',
      /dist\/bin\.mjs is not in the tarball/,
      (r) => rmSync(join(r, 'packages/nilpress/dist/bin.mjs')),
    ],
    [
      'exports target ends in .ts',
      /TypeScript source/,
      (r) => {
        write(join(r, 'packages/core/dist/index.ts'), 'export {}\n')
        edit(r, 'core', (m) => {
          m.publishConfig.exports['.'].import = './dist/index.ts'
        })
      },
    ],
    [
      'workspace: inside the template',
      /contains "workspace:"/,
      (r) =>
        write(join(r, 'packages/create/templates/starter/package.json'), {
          name: 'site',
          dependencies: { '@nilpress/core': 'workspace:^' },
        }),
    ],
    [
      'packed .dev.vars',
      /\.dev\.vars/,
      (r) => write(join(r, 'packages/core/dist/.dev.vars'), 'SECRET=1\n'),
    ],
    [
      'build leftovers',
      /tarball contains .*templates\/starter\/\.nilpress\/project\.mjs/,
      (r) => write(join(r, 'packages/create/templates/starter/.nilpress/project.mjs'), ''),
    ],
    [
      'a manifest without a description',
      /nilpress: missing description/,
      (r) => edit(r, 'nilpress', (m) => delete m.description),
    ],
    [
      'a manifest without keywords',
      /create-nilpress: missing keywords/,
      (r) => edit(r, 'create', (m) => (m.keywords = [])),
    ],
    [
      'a second runtime dependency of core',
      /@nilpress\/core: runtime dependency "left-pad"/,
      (r) => edit(r, 'core', (m) => (m.dependencies = { hono: '^4.13.23', 'left-pad': '1.3.0' })),
    ],
    ['packed test/ path', /test\/x\.js/, (r) => write(join(r, 'packages/core/dist/test/x.js'), '')],
  ]
  for (const [title, pattern, mutate, extra = []] of cases) {
    test(`check reports ${title}`, async () => {
      const root = fixture()
      // Passing gates, so that a tagged check reports the one problem.
      await gated(root)
      mutate(root)
      const result = node('check.mjs', ['--root', root, ...extra])
      assert.equal(result.status, 1, result.stdout + result.stderr)
      const lines = result.stdout.split('\n').filter(Boolean)
      assert.equal(lines.length, 1, `expected one problem line, got:\n${result.stdout}`)
      assert.match(lines[0], pattern)
    })
  }

  for (const pattern of ['!packages/legacy', 'packages/**', 'apps/{a,b}']) {
    test(`unsupported workspace pattern ${pattern} fails loudly`, () => {
      const root = fixture()
      write(join(root, 'pnpm-workspace.yaml'), `packages:\n  - packages/*\n  - '${pattern}'\n`)
      const result = node('check.mjs', ['--root', root])
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /unsupported pnpm-workspace\.yaml package pattern/)
    })
  }

  test('check allows .dev.vars.example', () => {
    const root = fixture()
    write(join(root, 'packages/create/templates/starter/.dev.vars.example'), 'A=\n')
    assert.equal(node('check.mjs', ['--root', root]).status, 0)
  })
})

describe('pack and publish', () => {
  let packed // { dir, root }
  let packedBeta
  let binDir
  const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

  before(() => {
    for (const [key, version] of [
      ['packed', '0.2.0'],
      ['packedBeta', '0.3.0-beta.1'],
    ]) {
      const root = fixture(version)
      const dir = join(scratch, `out-${key}`)
      const result = node('pack.mjs', ['--out', dir, '--root', root])
      assert.equal(result.status, 0, result.stderr)
      if (key === 'packed') packed = { dir, root }
      else packedBeta = { dir, root }
    }
    binDir = join(scratch, 'bin')
    mkdirSync(binDir)
    const fake = join(binDir, 'npm')
    writeFileSync(
      fake,
      `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify({ oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL, args, tokens: Object.keys(process.env).filter((k) => /^(NPM_TOKEN|NODE_AUTH_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN)$|^npm_config_.*_auth/i.test(k)) }) + '\\n')
if (args[0] === '--version') { console.log(process.env.FAKE_NPM_VERSION || '11.6.0'); process.exit(0) }
if (args[0] === 'view') {
  if ((process.env.FAKE_NPM_VIEW || '').split(',').includes(args[1])) { console.log(args[1].split('@').pop()); process.exit(0) }
  if (process.env.FAKE_NPM_VIEW_ERROR) { console.error('npm error code ECONNRESET\\nnpm error network aborted'); process.exit(1) }
  console.error('npm error code E404\\nnpm error 404 Not Found - GET https://registry.npmjs.org/x')
  process.exit(1)
}
process.exit(0)
`,
    )
    chmodSync(fake, 0o755)
  })

  test('pack writes hashes', () => {
    const lines = readFileSync(join(packed.dir, 'SHA256SUMS'), 'utf8').trim().split('\n')
    assert.deepEqual(
      lines.map((l) => l.split('  ')[1]),
      ['nilpress-core-0.2.0.tgz', 'nilpress-0.2.0.tgz', 'create-nilpress-0.2.0.tgz'],
    )
    for (const line of lines) {
      const [digest, file] = line.split('  ')
      assert.equal(digest, sha(join(packed.dir, file)))
    }
  })

  const publish = (dir, args = [], env = {}) => {
    const log = join(scratch, `npm-${counter++}.log`)
    writeFileSync(log, '')
    const result = node('publish.mjs', ['--from', dir, ...args], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, FAKE_NPM_LOG: log, ...env },
    })
    const calls = readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    return { result, calls, publishes: calls.filter((c) => c.args[0] === 'publish') }
  }

  test('publish refuses a tampered tarball before any publish', () => {
    const dir = join(scratch, 'tampered')
    cpSync(packed.dir, dir, { recursive: true })
    writeFileSync(join(dir, 'nilpress-0.2.0.tgz'), 'tampered')
    const { result, publishes } = publish(dir)
    assert.equal(result.status, 1)
    assert.equal(publishes.length, 0)
  })

  test('publish refuses a tarball missing from SHA256SUMS', () => {
    const dir = join(scratch, 'extra')
    cpSync(packed.dir, dir, { recursive: true })
    writeFileSync(join(dir, 'evil-1.0.0.tgz'), 'x')
    const { result, publishes } = publish(dir)
    assert.equal(result.status, 1)
    assert.equal(publishes.length, 0)
  })

  test('publish resumes: skips what the registry already has', () => {
    const { result, publishes, calls } = publish(packed.dir, [], {
      FAKE_NPM_VIEW: '@nilpress/core@0.2.0',
      NPM_TOKEN: 'secret-token',
      NODE_AUTH_TOKEN: 'secret-token',
      'npm_config_//registry.npmjs.org/:_authToken': 'secret-token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(
      publishes.map((c) => c.args),
      ['nilpress-0.2.0.tgz', 'create-nilpress-0.2.0.tgz'].map((f) => [
        'publish',
        join(packed.dir, f),
        '--access',
        'public',
        '--tag',
        'latest',
      ]),
    )
    for (const call of calls) {
      assert.deepEqual([...call.tokens].sort(), ['ACTIONS_ID_TOKEN_REQUEST_TOKEN'])
      assert.equal(call.oidcUrl, 'https://oidc.example')
    }
    assert.ok(!result.stdout.includes('secret-token'))
  })

  test('an npm view network error stops before any publish', () => {
    const { result, publishes } = publish(packed.dir, [], { FAKE_NPM_VIEW_ERROR: '1' })
    assert.equal(result.status, 1)
    assert.equal(publishes.length, 0)
    assert.match(result.stderr, /ECONNRESET/)
  })

  test('a prerelease publishes under next', () => {
    const { result, publishes } = publish(packedBeta.dir)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(publishes.length, 3)
    for (const call of publishes) assert.deepEqual(call.args.slice(-2), ['--tag', 'next'])
  })

  test('an unparseable version is refused before any publish', () => {
    const root = fixture('1.0')
    const dir = join(scratch, 'out-unparseable')
    const packedResult = node('pack.mjs', ['--out', dir, '--root', root])
    assert.equal(packedResult.status, 0, packedResult.stderr)
    const { result, publishes } = publish(dir)
    assert.equal(result.status, 1)
    assert.equal(publishes.length, 0)
    assert.match(result.stderr, /unparseable version 1\.0, not publishing/)
  })

  test('the dist-tag is always explicit: next for a pre-release, latest for a final version', () => {
    // npm 11 and later refuse a pre-release without --tag; older npm would make it latest.
    for (const [dir, distTag] of [
      [packedBeta.dir, 'next'],
      [packed.dir, 'latest'],
    ]) {
      for (const args of [[], ['--dry-run']]) {
        const { result, publishes } = publish(dir, args)
        assert.equal(result.status, 0, result.stderr)
        assert.equal(publishes.length, 3)
        for (const call of publishes) {
          assert.deepEqual(
            call.args.filter((a) => a === '--tag'),
            ['--tag'],
          )
          assert.equal(call.args[call.args.indexOf('--tag') + 1], distTag)
        }
        assert.match(result.stdout, new RegExp(`\\(tag ${distTag}\\)`))
      }
    }
  })

  test('--dry-run passes --dry-run and never --provenance', () => {
    const { result, publishes } = publish(packed.dir, ['--dry-run'])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(publishes.length, 3)
    for (const call of publishes) {
      assert.ok(call.args.includes('--dry-run'))
      assert.ok(!call.args.includes('--provenance'))
    }
  })

  test('a real publish never passes --provenance (private repositories cannot)', () => {
    const { result, publishes } = publish(packed.dir)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(publishes.length, 3)
    for (const call of publishes) {
      assert.ok(!call.args.includes('--provenance'))
      assert.ok(!call.args.includes('--dry-run'))
    }
  })

  test('npm older than 11.5.1 fails before publishing', () => {
    const { result, publishes } = publish(packed.dir, [], { FAKE_NPM_VERSION: '10.9.0' })
    assert.equal(result.status, 1)
    assert.equal(publishes.length, 0)
  })

  test('the publish script never touches npm credentials', () => {
    const source = readFileSync(script('publish.mjs'), 'utf8')
    assert.ok(!/process\.env\.(NPM_TOKEN|NODE_AUTH_TOKEN)|\.npmrc/.test(source))
    assert.ok(!existsSync(join(scratch, '.npmrc')))
  })
})

describe('release workflow', () => {
  const workflows = join(here, '..', '..', '.github', 'workflows')
  const load = (file) => {
    const path = join(workflows, file)
    assert.ok(existsSync(path), `${file} is missing`)
    const text = readFileSync(path, 'utf8')
    return { text, doc: parseYaml(text) }
  }
  const ci = () => load('ci.yml')
  const release = () => load('release.yml')
  const jobs = () => release().doc.jobs
  const runs = (job) => (job.steps ?? []).map((step) => step.run ?? '').join('\n')
  const steps = (job, prefix) =>
    (job.steps ?? []).filter((step) => step.uses?.startsWith(`${prefix}@`))

  test('every action is pinned to a commit SHA', () => {
    const pinned = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+@[0-9a-f]{40}$/
    for (const { doc } of [ci(), release()]) {
      for (const [name, job] of Object.entries(doc.jobs)) {
        if (job.uses) {
          assert.equal(job.uses, './.github/workflows/ci.yml', `job ${name}`)
          continue
        }
        for (const step of job.steps ?? []) {
          if (step.uses) assert.match(step.uses, pinned, `job ${name}`)
        }
      }
    }
  })

  test('triggers: version tags and a manual dry run only', () => {
    const { doc } = release()
    assert.deepEqual(Object.keys(doc.on).sort(), ['push', 'workflow_dispatch'])
    assert.deepEqual(doc.on.push, { tags: ['v*.*.*'] })
    assert.deepEqual(doc.permissions, {})
    assert.ok(ci().doc.on.workflow_call !== undefined, 'ci.yml must be callable')
  })

  test('the checks job reuses ci.yml with read-only access', () => {
    const { checks } = jobs()
    assert.equal(checks.uses, './.github/workflows/ci.yml')
    assert.deepEqual(checks.permissions, { contents: 'read' })
  })

  test('only publish can mint an OIDC token, and no secret is used anywhere', () => {
    for (const [file, { text, doc }] of [
      ['ci.yml', ci()],
      ['release.yml', release()],
    ]) {
      assert.doesNotMatch(text, /secrets\.|NPM_TOKEN|NODE_AUTH_TOKEN/)
      for (const [name, job] of Object.entries(doc.jobs)) {
        const wanted = file === 'release.yml' && name === 'publish' ? 'write' : undefined
        assert.equal(job.permissions?.['id-token'], wanted, `job ${name}`)
      }
      assert.equal(doc.permissions?.['id-token'], undefined)
    }
    assert.deepEqual(jobs().publish.permissions, { contents: 'read', 'id-token': 'write' })
  })

  test('build: tag on main, install, build, check on tags, pack, upload', () => {
    const { build } = jobs()
    assert.equal(build.needs, 'checks')
    assert.deepEqual(build.permissions, { contents: 'read' })
    const [checkout] = steps(build, 'actions/checkout')
    assert.equal(checkout.with['fetch-depth'], 0)
    const text = runs(build)
    for (const command of [
      'git merge-base --is-ancestor "$GITHUB_SHA" origin/main',
      'pnpm install --frozen-lockfile',
      'pnpm -r build',
      'node scripts/release/check.mjs --tag "$GITHUB_REF_NAME"',
      'node scripts/release/pack.mjs --out release',
    ]) {
      assert.ok(text.includes(command), command)
    }
    const onTagOnly = build.steps.filter(
      (step) => step.run?.includes('merge-base') || step.run?.includes('check.mjs'),
    )
    assert.equal(onTagOnly.length, 2)
    for (const step of onTagOnly) assert.equal(step.if, "github.event_name == 'push'")
    assert.match(String(steps(build, 'actions/setup-node')[0].with['node-version']), /^22/)
    const [upload] = steps(build, 'actions/upload-artifact')
    assert.equal(upload.with.path, 'release/')
    assert.equal(upload.with['if-no-files-found'], 'error')
  })

  for (const name of ['publish', 'dry-run']) {
    test(`${name}: sparse checkout, Node 24, download, publish; no install or build`, () => {
      const job = jobs()[name]
      assert.equal(job.needs, 'build')
      const text = runs(job)
      assert.doesNotMatch(text, /\b(pnpm|npm|yarn)\s+(install|i|ci|add)\b|\bbuild\b/)
      assert.equal(steps(job, 'pnpm/action-setup').length, 0)
      const [checkout] = steps(job, 'actions/checkout')
      assert.equal(checkout.with['sparse-checkout'].trim(), 'scripts/release/')
      assert.equal(checkout.with['sparse-checkout-cone-mode'], false)
      const [setup] = steps(job, 'actions/setup-node')
      assert.match(String(setup.with['node-version']), /^24/)
      assert.equal(setup.with['registry-url'], 'https://registry.npmjs.org')
      assert.equal(setup.with.cache, undefined)
      const [download] = steps(job, 'actions/download-artifact')
      assert.equal(download.with.name, steps(jobs().build, 'actions/upload-artifact')[0].with.name)
      assert.equal(download.with.path, 'release')
      const publishCommand = 'node scripts/release/publish.mjs --from release'
      assert.ok(
        text.includes(name === 'publish' ? publishCommand : `${publishCommand} --dry-run`),
        text,
      )
      if (name === 'publish') assert.ok(!text.includes('--dry-run'))
    })
  }

  test('publish runs only on tag pushes, in the npm environment', () => {
    const { publish } = jobs()
    assert.equal(publish.if, "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')")
    assert.equal(publish.environment, 'npm')
  })

  test('dry-run runs only on workflow_dispatch, outside any environment', () => {
    const dryRun = jobs()['dry-run']
    assert.equal(dryRun.if, "github.event_name == 'workflow_dispatch'")
    assert.equal(dryRun.environment, undefined)
    assert.deepEqual(dryRun.permissions, { contents: 'read' })
  })

  test('a release run never cancels itself or the CI it calls', () => {
    const own = release().doc.concurrency
    assert.equal(own['cancel-in-progress'], false)
    assert.notEqual(own.group, ci().doc.concurrency.group)
  })

  test('publish.mjs runs from a sparse checkout without node_modules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nilpress-sparse-'))
    try {
      cpSync(here, join(dir, 'scripts', 'release'), {
        recursive: true,
        filter: (path) => !path.endsWith('.test.mjs'),
      })
      const result = spawnSync(
        process.execPath,
        [join(dir, 'scripts', 'release', 'publish.mjs'), '--from', join(dir, 'missing')],
        { encoding: 'utf8', cwd: dir },
      )
      assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|Cannot find (module|package)/)
      assert.match(result.stderr, /SHA256SUMS not found/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
