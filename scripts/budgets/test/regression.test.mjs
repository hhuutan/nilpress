import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  BaseBuildError,
  buildBase,
  checkAgainstBase,
  ciSkipWarning,
  comparedLine,
  compareMeasurements,
  compareToBase,
  confirmRegressions,
  flaggedIds,
  pairing,
  REGRESSION_MIN_MS,
  REGRESSION_RATIO,
  regressionLines,
  resolveBase,
} from '../regression.mjs'

const root = resolve(fileURLToPath(import.meta.url), '../../../..')

/** Runs git in this checkout: its trimmed output. */
const git = (args, opts = {}) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', ...opts }).trim()

/** This repository's object directory (the common one, from a worktree too). */
const REPO_OBJECTS = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects'])

/**
 * Runs `body` with every git command of this process writing its objects to `<dir>/objects`
 * and reading this repository's as alternates, so that a test's commits never land in the
 * repository. Afterwards, checks that none of the objects written there is in the repository.
 */
async function withScratchObjects(dir, body) {
  const scratch = join(dir, 'objects')
  await mkdir(scratch, { recursive: true })
  const keys = ['GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']
  const saved = keys.map((k) => process.env[k])
  process.env.GIT_OBJECT_DIRECTORY = scratch
  process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = REPO_OBJECTS
  try {
    await body()
  } finally {
    keys.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k]
      else process.env[k] = saved[i]
    })
  }
  const written = []
  for (const sub of await readdir(scratch)) {
    if (!/^[0-9a-f]{2}$/.test(sub)) continue
    for (const rest of await readdir(join(scratch, sub))) written.push(sub + rest)
  }
  assert.ok(written.length > 0, 'the test wrote no object')
  for (const sha of written) {
    const inRepo = spawnSync('git', ['cat-file', '-e', sha], { cwd: root }).status === 0
    assert.equal(inRepo, false, `${sha} reached the repository`)
  }
}

/**
 * A commit (no ref points at it) of HEAD's tree with `files` (path: content) changed, written
 * where `withScratchObjects` sends objects.
 */
function commitOfHead(dir, files) {
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(dir, 'index'),
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }
  git(['read-tree', 'HEAD'], { env })
  for (const [path, content] of Object.entries(files)) {
    const blob = git(['hash-object', '-w', '--stdin'], { env, input: content })
    git(['update-index', '--cacheinfo', `100644,${blob},${path}`], { env })
  }
  const tree = git(['write-tree'], { env })
  return git(['commit-tree', tree, '-p', 'HEAD', '-m', 'a test base'], { env })
}

const warm = (id, ms) => ({ id, metric: 'jsWarmP95', ms })
const first = (id, ms) => ({ id, metric: 'jsFirstMs', ms })

describe('regression check', () => {
  test('flags a case 20% slower than base and not one 10% slower', () => {
    assert.equal(REGRESSION_RATIO, 1.15)
    assert.equal(REGRESSION_MIN_MS, 0.05)
    const head = [
      warm('page.item', 0.6),
      first('page.item', 2.4),
      warm('page.list', 0.55),
      first('page.list', 2.2),
      // 50% slower, but 0.02 ms: below what the proxy can tell apart.
      warm('page.hit', 0.06),
    ]
    const base = [
      warm('page.item', 0.5),
      first('page.item', 2),
      warm('page.list', 0.5),
      first('page.list', 2),
      warm('page.hit', 0.04),
    ]
    const rows = compareMeasurements(head, base)
    assert.deepEqual(
      rows.map((r) => [r.id, r.metric, r.ok]),
      [
        ['page.item', 'jsWarmP95', false],
        ['page.item', 'jsFirstMs', false],
        ['page.list', 'jsWarmP95', true],
        ['page.list', 'jsFirstMs', true],
        ['page.hit', 'jsWarmP95', true],
      ],
    )
    assert.deepEqual(rows[0], {
      id: 'page.item',
      metric: 'jsWarmP95',
      baseMs: 0.5,
      headMs: 0.6,
      ratio: 1.2,
      ok: false,
    })
    // Faster than the base is never a regression.
    assert.equal(compareMeasurements([warm('x', 1)], [warm('x', 2)])[0].ok, true)
  })

  test('a case that fails to run on the base is new in head', () => {
    const rows = compareMeasurements(
      [warm('page.item', 0.5), first('page.item', 2), warm('bypass', 0.3), first('bypass', 1)],
      [
        warm('page.item', 0.5),
        { id: 'page.item', metric: 'jsFirstMs', error: 'first-run page.item: no such route' },
        { id: 'bypass', metric: 'jsWarmP95', error: 'expected 200, got 404' },
      ],
    )
    assert.deepEqual(rows.slice(1), [
      {
        id: 'page.item',
        metric: 'jsFirstMs',
        baseMs: null,
        headMs: 2,
        ratio: null,
        ok: true,
        newInHead: 'first-run page.item: no such route',
      },
      {
        id: 'bypass',
        metric: 'jsWarmP95',
        baseMs: null,
        headMs: 0.3,
        ratio: null,
        ok: true,
        newInHead: 'expected 200, got 404',
      },
      {
        id: 'bypass',
        metric: 'jsFirstMs',
        baseMs: null,
        headMs: 1,
        ratio: null,
        ok: true,
        newInHead: 'not measured on the base',
      },
    ])
    // A case that fails on head itself fails the check.
    const broken = compareMeasurements(
      [{ id: 'page.item', metric: 'jsWarmP95', error: 'boom' }],
      [warm('page.item', 0.5)],
    )
    assert.equal(broken[0].ok, false)
    assert.equal(broken[0].error, 'boom')
  })

  test('the pairing times head and base side by side, and goes on when the base fails', async () => {
    const timed = []
    const pair = pairing(async (id, _cls, runs) => {
      timed.push(`${id}: ${Object.keys(runs).join(' + ')}`)
      return Object.fromEntries(Object.keys(runs).map((side) => [side, { ms: 0.5 }]))
    })
    /** One side's cases, in order, as measureCases hands them over; `crashAfter` throws then. */
    const side = async (name, { failing = [], crashAfter = null } = {}) => {
      const timing = pair.timing(name)
      try {
        for (const id of ['a', 'b', 'c', 'd']) {
          await timing(id, 'page.item', async () => {
            if (failing.includes(id)) throw new Error(`${id} is not on the base`)
            return () => {}
          })
          if (id === crashAfter) throw new Error(`the base's seed broke after ${id}`)
        }
        await pair.finish(name)
      } catch (err) {
        await pair.finish(name, err)
      }
    }
    await Promise.all([side('head'), side('base', { failing: ['b'], crashAfter: 'c' })])
    assert.deepEqual(timed, ['a: head + base', 'b: head', 'c: head + base', 'd: head'])
    const rows = compareMeasurements(pair.results('head'), pair.results('base'))
    assert.deepEqual(
      rows.map((r) => [r.id, r.ok, r.newInHead ?? null]),
      [
        ['a', true, null],
        ['b', true, 'b is not on the base'],
        ['c', true, null],
        ['d', true, "the base's run stopped: the base's seed broke after c"],
      ],
    )
  })

  test('pairs only cases of the same class: a mismatch is new in head', async () => {
    const timed = []
    const pair = pairing(async (id, _cls, runs) => {
      timed.push(`${id}: ${Object.keys(runs).join(' + ')}`)
      return Object.fromEntries(Object.keys(runs).map((side) => [side, { ms: 0.5 }]))
    })
    const side = async (name, cases) => {
      const timing = pair.timing(name)
      for (const [id, cls] of cases) await timing(id, cls, async () => () => {})
      await pair.finish(name)
    }
    await Promise.all([
      side('head', [
        ['page.item', 'page.item'],
        ['page.bypass', 'page.hit'],
      ]),
      side('base', [
        ['page.item', 'page.item'],
        ['page.list', 'page.list'],
      ]),
    ])
    assert.deepEqual(timed, ['page.item: head + base', 'page.bypass: head'])
    const rows = compareMeasurements(pair.results('head'), pair.results('base'))
    assert.equal(rows[0].ok, true)
    assert.equal(rows[0].newInHead, undefined)
    assert.equal(rows[1].ok, true)
    assert.match(rows[1].newInHead, /page\.list \(page\.list\), not of class page\.hit/)
  })

  test('a flagged case regresses only when a second measurement flags it again', () => {
    const first = compareMeasurements(
      [warm('noise', 0.6), warm('real', 0.6), warm('lost', 0.6), warm('same', 0.5)],
      [warm('noise', 0.5), warm('real', 0.5), warm('lost', 0.5), warm('same', 0.5)],
    )
    assert.deepEqual(flaggedIds(first), ['noise', 'real', 'lost'])
    // The second measurement times the flagged cases only, and loses one (no comparable row).
    const again = compareMeasurements(
      [warm('noise', 0.52), warm('real', 0.62), warm('lost', 0.6)],
      [warm('noise', 0.5), warm('real', 0.5), { id: 'lost', metric: 'jsWarmP95', error: 'x' }],
    )
    const rows = confirmRegressions(first, again)
    assert.deepEqual(
      rows.map((r) => [r.id, r.ok]),
      [
        ['noise', true],
        ['real', false],
        ['lost', false],
        ['same', true],
      ],
    )
    assert.deepEqual(rows[0].confirm, { baseMs: 0.5, headMs: 0.52, ratio: 0.52 / 0.5 })
    // The first measurement's numbers stay the row's own.
    assert.equal(rows[0].headMs, 0.6)
    assert.equal(rows[2].confirm, undefined)
    assert.equal(rows[3].confirm, undefined)
    // A case that fails on head is not measured again: it fails as it is.
    const failed = [{ ...first[0], ok: false, error: 'boom', ratio: null }]
    assert.deepEqual(flaggedIds(failed), [])
    assert.deepEqual(confirmRegressions(failed, again), failed)

    const lines = regressionLines(rows)
    assert.match(lines[1], /\+20% {2}ok, not confirmed \(measured again: 0\.50 -> 0\.52, \+4%\)$/)
    assert.match(lines[2], /\+20% {2}REGRESSED \(measured again: 0\.50 -> 0\.62, \+24%\)$/)
    assert.match(lines[3], /\+20% {2}REGRESSED$/)
  })

  test('says how many cases it compared, and why none when none', () => {
    const rows = [
      { id: 'a', metric: 'jsWarmP95', baseMs: 0.5, headMs: 0.5, ratio: 1, ok: true },
      {
        id: 'b',
        metric: 'jsWarmP95',
        baseMs: null,
        headMs: 0.3,
        ratio: null,
        ok: true,
        newInHead: 'x',
      },
    ]
    assert.equal(comparedLine(rows), 'regression check: compared 1 of 2 cases against the base')
    assert.equal(
      comparedLine(rows.slice(1)),
      'regression check: compared 0 of 1 cases against the base: nothing was compared (x)',
    )
  })

  test('the base is BUDGETS_BASE, else the merge base with origin/develop, else develop', () => {
    const shas = { 'origin/develop': 'b'.repeat(40), develop: 'c'.repeat(40) }
    const git = (known) => (args) => {
      if (args[0] === 'merge-base') return known['origin/develop'] ? 'd'.repeat(40) : null
      if (args[0] === 'rev-parse') {
        const ref = args.at(-1).replace(/\^\{commit\}$/, '')
        if (ref === 'HEAD') return 'h'.repeat(40)
        return known[ref] ?? null
      }
      return null
    }
    assert.deepEqual(resolveBase({ env: { BUDGETS_BASE: 'develop' }, git: git(shas) }), {
      ref: 'develop',
      sha: 'c'.repeat(40),
      how: 'BUDGETS_BASE',
    })
    assert.deepEqual(resolveBase({ env: {}, git: git(shas) }), {
      ref: 'd'.repeat(40),
      sha: 'd'.repeat(40),
      how: 'the merge base of HEAD and origin/develop',
    })
    assert.deepEqual(resolveBase({ env: {}, git: git({ develop: shas.develop }) }), {
      ref: 'develop',
      sha: 'c'.repeat(40),
      how: 'develop',
    })
    assert.match(resolveBase({ env: {}, git: git({}) }).skip, /no base/)
    assert.match(
      resolveBase({ env: { BUDGETS_BASE: 'nope' }, git: git(shas) }).skip,
      /BUDGETS_BASE nope is not a commit/,
    )
    // The base is HEAD itself (a run on develop): nothing to compare.
    assert.match(
      resolveBase({ env: { BUDGETS_BASE: 'HEAD' }, git: git(shas) }).skip,
      /is HEAD itself/,
    )
  })

  test('builds the base bundle from git archive', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nilpress-regression-test-'))
    try {
      // HEAD's tree with one harmless file changed: the archive must be the commit's copy.
      const file = 'README.md'
      const working = await readFile(join(root, file), 'utf8')
      const changed = `${working}\n<!-- ${randomUUID()} -->\n`
      await withScratchObjects(dir, async () => {
        const ref = commitOfHead(dir, { [file]: changed })
        const { tree, bundle } = await buildBase(ref, dir)
        assert.equal(await readFile(join(tree, file), 'utf8'), changed)
        assert.notEqual(changed, working)
        // Its workspace packages resolve inside the tree, its third-party ones to head's install.
        const core = await realpath(join(tree, 'examples/starter/node_modules/@nilpress/core'))
        assert.equal(core, await realpath(join(tree, 'packages/core')))
        const hono = await realpath(join(tree, 'packages/core/node_modules/hono'))
        assert.ok(hono.startsWith(await realpath(join(root, 'node_modules/.pnpm'))), hono)
        const m = await import(pathToFileURL(bundle).href)
        assert.ok(m.ENDPOINT_CLASSES.length > 0)
        assert.equal(typeof m.makeApp, 'function')
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('a base that cannot be built skips the check, loudly, and fails no case', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nilpress-regression-test-'))
    try {
      await withScratchObjects(dir, async () => {
        // HEAD's tree, but a core that exports none of what head's proxy entry imports.
        const commit = commitOfHead(dir, {
          'packages/core/src/index.ts': `export const nothing = '${randomUUID()}'\n`,
        })
        await assert.rejects(compareToBase({ base: commit }), (err) => {
          assert.ok(err instanceof BaseBuildError)
          assert.match(
            err.message,
            new RegExp(`^the base ${commit} cannot be built: .*No matching export`),
          )
          return true
        })
        // As pnpm budgets runs it: skipped (no rows, so no case fails), and said so.
        const printed = []
        const log = console.log
        console.log = (...args) => printed.push(args.join(' '))
        let rows
        try {
          rows = await checkAgainstBase({ env: { BUDGETS_BASE: commit }, ci: 'true' })
        } finally {
          console.log = log
        }
        assert.equal(rows, null)
        assert.match(
          printed.join('\n'),
          /REGRESSION CHECK SKIPPED, nothing was compared: .*No matching export/,
        )
        // On CI, the skip is an annotation of the run too.
        assert.match(
          printed.join('\n'),
          new RegExp(
            `^::warning::regression check skipped: the base ${commit} cannot be built: `,
            'm',
          ),
        )
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('a skipped check warns on CI only, as one workflow command line', () => {
    assert.equal(ciSkipWarning('the base abc cannot be built: x', undefined), null)
    assert.equal(ciSkipWarning('the base abc cannot be built: x', ''), null)
    assert.equal(
      ciSkipWarning('the base abc cannot be built: 100% of it\nnext', 'true'),
      '::warning::regression check skipped: the base abc cannot be built: 100%25 of it%0Anext',
    )
  })

  test('a failure to extract the base is not a build failure: it fails the run', async () => {
    // A ref that resolves to no commit makes `git archive` fail.
    await assert.rejects(compareToBase({ base: 'f'.repeat(40) }), (err) => {
      assert.ok(!(err instanceof BaseBuildError))
      assert.match(err.message, /git archive/)
      return true
    })
  })
})
