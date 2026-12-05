#!/usr/bin/env node
/**
 * The regression check of `pnpm budgets`: this checkout (head) against a base commit, with the
 * same proxy cases, on the same host, in the same run.
 *
 *   node --max-semi-space-size=64 scripts/budgets/regression.mjs [--base <ref>] [--case <id> …]
 *
 * The base's proxy bundle is built from `git archive <base>` in a temporary directory, with the
 * same esbuild config as head's (cpu-proxy.mjs `bundleMeasureEntry`). Its workspace packages
 * resolve inside that tree, and its third-party packages to this checkout's install (the tree
 * links this checkout's pnpm store), so the check compares Nilpress's own code. Head's cases run
 * against both bundles: cpu-proxy.mjs `measureCases`, once per bundle, side by side in this
 * process, paired case by case (`pairing`). Each pair's warm runs alternate batch by batch
 * between head and base (`timeTogether`), and both are host-normalised by one reference
 * workload timing (model.mjs `hostFactor`), as the proxy's own cases are.
 *
 * It compares the warm JS p95 (`jsWarmP95`) only. A first run (`jsFirstMs`) is the least
 * disturbed of a few fresh processes, and two processes can land on cores of different speeds (a
 * laptop's performance and efficiency cores): a case's first runs are then bimodal, and the same
 * commit measured against itself differed by up to half, which a 15% threshold cannot absorb.
 * Timing both sides in one process instead favoured whichever ran second. `compareMeasurements`
 * judges any metric it is given, by the same rule.
 *
 * A case regresses when a metric is over REGRESSION_RATIO of the base's and more than
 * REGRESSION_MIN_MS over it, in the first measurement and again in a second one of the flagged
 * cases only (`confirmRegressions`). On a shared CI runner a full pass of 40 cases flagged two
 * or three different ones each time on the same commit, none of them slower locally; a real
 * regression is slower in both. A case that fails to run on the base (a case for something the base
 * does not have, such as a route or an option it lacks) is reported as new in head: neither a
 * regression nor a failure. A case that fails on head fails the check.
 *
 * The check is relative, so it cannot see a base that is already slow: the hard gates of
 * `pnpm budgets` (model.mjs `gate`) apply whatever the base measured.
 *
 * The base (`resolveBase`): `BUDGETS_BASE`, else the merge base of HEAD and origin/develop, else
 * develop. When none resolves, or the base is HEAD itself, the check is skipped and says why.
 * CI needs the base's history (`fetch-depth: 0`).
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  bundleMeasureEntry,
  collectGarbage,
  installCountingFetch,
  measureCases,
  NodeFixedLengthStream,
  REF_EDGE_BATCHES,
  readCalibration,
  referenceClock,
  WARMUP,
} from './cpu-proxy.mjs'
import { hostFactor, warmP95 } from './model.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** A metric regresses over this share of the base's… */
export const REGRESSION_RATIO = 1.15
/** …and by more than this many ms (host-normalised): below it, the proxy cannot tell. */
export const REGRESSION_MIN_MS = 0.05
/**
 * The measured batches of each side of a case, alternating: as many as the proxy's own (7), each
 * half as long (REGRESSION_BATCH_RUNS), so that the check costs about what the proxy's warm runs
 * do. A process can move between cores of different speeds mid-case (a laptop's performance and
 * efficiency cores); with 3 batches of 100, the same commit measured against itself showed cases
 * up to 85% apart.
 */
export const REGRESSION_BATCHES = 7
/** The runs of each measured batch of the check. */
export const REGRESSION_BATCH_RUNS = 50

const message = (err) => (err instanceof Error ? err.message : String(err))

/** Whether `headMs` is a regression from `baseMs`. */
export const regressed = (headMs, baseMs) =>
  headMs > baseMs * REGRESSION_RATIO && headMs - baseMs > REGRESSION_MIN_MS

/**
 * One measured metric of a case on one side: its time (`ms`, host-normalised) or why it has
 * none (`error`). `baseId` is the base's own name of a case whose name carries a limit (a list
 * page at the base's page size).
 * @typedef {{ id: string, metric: 'jsWarmP95' | 'jsFirstMs', ms?: number, error?: string,
 *   cls?: string, baseId?: string }} Measurement
 */

/**
 * The rows of the check: one per metric head measured, in head's order (model.mjs
 * `RegressionRow`).
 * @param {Measurement[]} head
 * @param {Measurement[]} base
 * @returns {import('./model.mjs').RegressionRow[]}
 */
export function compareMeasurements(head, base) {
  const key = (r) => `${r.id}\u0000${r.metric}`
  const onBase = new Map(base.map((r) => [key(r), r]))
  return head.map((h) => {
    const row = { id: h.id, metric: h.metric }
    if (h.error !== undefined) {
      return { ...row, baseMs: null, headMs: null, ratio: null, ok: false, error: h.error }
    }
    const b = onBase.get(key(h))
    if (b === undefined || b.error !== undefined) {
      return {
        ...row,
        baseMs: null,
        headMs: h.ms,
        ratio: null,
        ok: true,
        newInHead: b?.error ?? 'not measured on the base',
      }
    }
    return {
      ...row,
      ...(b.baseId === undefined ? {} : { baseId: b.baseId }),
      baseMs: b.ms,
      headMs: h.ms,
      ratio: h.ms / b.ms,
      ok: !regressed(h.ms, b.ms),
    }
  })
}

/**
 * The rows of the first measurement (`first`), each regressed one judged again by its row in a
 * second measurement of the flagged cases only (`again`): it stays regressed only when it
 * regressed there too, and carries that measurement as `confirm`. A regressed row with no
 * comparable row in `again` keeps its verdict. Other rows are as they were.
 * @param {import('./model.mjs').RegressionRow[]} first
 * @param {import('./model.mjs').RegressionRow[]} again
 * @returns {import('./model.mjs').RegressionRow[]}
 */
export function confirmRegressions(first, again) {
  const key = (r) => `${r.id}\u0000${r.metric}`
  const second = new Map(again.map((r) => [key(r), r]))
  return first.map((row) => {
    if (row.ok || row.error !== undefined) return row
    const a = second.get(key(row))
    if (a === undefined || a.ratio === null) return row
    return { ...row, ok: a.ok, confirm: { baseMs: a.baseMs, headMs: a.headMs, ratio: a.ratio } }
  })
}

/** The ids of the cases a measurement flagged as regressed (not those that failed on head). */
export const flaggedIds = (rows) => [
  ...new Set(rows.filter((r) => !r.ok && r.error === undefined).map((r) => r.id)),
]

/** Runs git in this checkout: its trimmed output, or null when it fails. */
function gitOutput(args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

/**
 * The base commit to compare with: `BUDGETS_BASE` (any ref), else the merge base of HEAD and
 * origin/develop, else develop. `{ skip }` says why there is none: no ref resolves, or the base
 * is HEAD itself (nothing to compare).
 * @param {{ env?: Record<string, string | undefined>, git?: (args: string[]) => string | null }} [opts]
 * @returns {{ ref: string, sha: string, how: string } | { skip: string }}
 */
export function resolveBase({ env = process.env, git = gitOutput } = {}) {
  const commit = (ref) => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) || null
  let found = null
  if (env.BUDGETS_BASE) {
    const sha = commit(env.BUDGETS_BASE)
    if (sha === null) return { skip: `BUDGETS_BASE ${env.BUDGETS_BASE} is not a commit here` }
    found = { ref: env.BUDGETS_BASE, sha, how: 'BUDGETS_BASE' }
  } else {
    const merged = git(['merge-base', 'HEAD', 'origin/develop']) || null
    const develop = merged === null ? commit('develop') : null
    if (merged !== null) {
      found = { ref: merged, sha: merged, how: 'the merge base of HEAD and origin/develop' }
    } else if (develop !== null) {
      found = { ref: 'develop', sha: develop, how: 'develop' }
    }
  }
  if (found === null) {
    return {
      skip: 'no base: BUDGETS_BASE is unset, and neither origin/develop nor develop resolves',
    }
  }
  if (found.sha === commit('HEAD')) return { skip: `the base ${found.ref} is HEAD itself` }
  return found
}

/** `git archive <ref>` of this checkout, extracted into `dir`. */
function extract(ref, dir) {
  return new Promise((done, fail) => {
    const archive = spawn('git', ['archive', '--format=tar', ref], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const tar = spawn('tar', ['-x', '-C', dir], { stdio: ['pipe', 'ignore', 'pipe'] })
    archive.stdout.pipe(tar.stdin)
    const errors = []
    archive.stderr.on('data', (d) => errors.push(String(d)))
    tar.stderr.on('data', (d) => errors.push(String(d)))
    let left = 2
    let failed = false
    const exited = (name) => (code) => {
      if (code !== 0) failed = true
      if (code !== 0) errors.unshift(`${name} exited with ${code}`)
      if (--left > 0) return
      if (failed) fail(new Error(`git archive ${ref}: ${errors.join(' ').trim()}`))
      else done()
    }
    archive.on('error', fail)
    tar.on('error', fail)
    archive.on('close', exited('git archive'))
    tar.on('close', exited('tar'))
  })
}

/** The workspace package folders of `tree` (pnpm-workspace.yaml's `<dir>/*` globs). */
async function workspaceDirs(tree) {
  const yaml = await readFile(join(tree, 'pnpm-workspace.yaml'), 'utf8')
  const globs = [...yaml.matchAll(/^\s*-\s*['"]?([\w.-]+)\/\*['"]?\s*$/gm)].map((m) => m[1])
  const dirs = []
  for (const g of globs) {
    if (!existsSync(join(tree, g))) continue
    for (const e of await readdir(join(tree, g), { withFileTypes: true })) {
      if (e.isDirectory()) dirs.push(join(g, e.name))
    }
  }
  return dirs
}

/** The symlinks of the node_modules folder `from` (one level into `@scope` folders), in `to`. */
async function copyLinks(from, to) {
  await mkdir(to, { recursive: true })
  for (const e of await readdir(from, { withFileTypes: true })) {
    if (e.name === '.pnpm') continue
    const src = join(from, e.name)
    if (e.isSymbolicLink()) await symlink(await readlink(src), join(to, e.name))
    else if (e.isDirectory() && e.name.startsWith('@')) await copyLinks(src, join(to, e.name))
  }
}

/**
 * Gives `tree` this checkout's install: the pnpm store, linked, and in each folder of the tree
 * that has a node_modules here, the same links. pnpm's links are relative, so a workspace package
 * resolves inside the tree, and a third-party one through the store to this checkout's copy.
 */
async function linkInstall(tree) {
  await mkdir(join(tree, 'node_modules'), { recursive: true })
  await symlink(join(root, 'node_modules', '.pnpm'), join(tree, 'node_modules', '.pnpm'))
  for (const dir of ['', ...(await workspaceDirs(tree))]) {
    const from = join(root, dir, 'node_modules')
    if (existsSync(from) && existsSync(join(tree, dir))) {
      await copyLinks(from, join(tree, dir, 'node_modules'))
    }
  }
}

/**
 * The base's tree: `git archive <ref>` extracted into `<dir>/tree`, given this checkout's install.
 * @param {string} ref
 * @param {string} dir
 * @returns {Promise<{ tree: string, starterDir: string }>}
 */
export async function baseTree(ref, dir) {
  const tree = join(dir, 'tree')
  await mkdir(tree, { recursive: true })
  await extract(ref, tree)
  await linkInstall(tree)
  return { tree, starterDir: join(tree, 'examples', 'starter') }
}

/** The base's starter in `starterDir` bundled as head's is (`bundleMeasureEntry`), into `<dir>/base.mjs`. */
const bundleBase = (starterDir, dir) =>
  bundleMeasureEntry(join(dir, 'base.mjs'), { starterDir, quiet: true })

/**
 * The base's proxy bundle: its tree (`baseTree`), its starter bundled (`bundleBase`).
 * @param {string} ref
 * @param {string} dir
 * @returns {Promise<{ tree: string, starterDir: string, bundle: string }>}
 */
export async function buildBase(ref, dir) {
  const { tree, starterDir } = await baseTree(ref, dir)
  return { tree, starterDir, bundle: await bundleBase(starterDir, dir) }
}

/**
 * Pairs head's and the base's case runs: both sides call `timing(side)` for each case in the same
 * order (cpu-proxy.mjs `measureCases`, the same code on two bundles), and the n-th case of one
 * side waits for the n-th of the other; then `timeTogether(id, cls, runs)` times the runs of both
 * (`runs.head`, `runs.base`; a side whose case failed to set up has none) and returns each side's
 * `{ ms }` or `{ error }`. Both sides are recorded under head's case name (the base's own name, when
 * it differs, as `baseId`). `finish(side, error?)` says a side's run ended (with `error` when it
 * threw): the other side's cases are then timed alone, the stopped side's recorded as errors.
 * @param {(id: string, cls: string, runs: Record<string, Function>) =>
 *   Promise<Record<string, { ms: number } | { error: string }>>} timeTogether
 */
export function pairing(timeTogether) {
  const SIDES = ['head', 'base']
  const other = (side) => (side === 'head' ? 'base' : 'head')
  /** The waiting arrival of each ordinal. */
  const waiting = new Map()
  const count = { head: 0, base: 0 }
  /** Why each side stopped: an error message, or null when it ended normally. */
  const stopped = new Map()
  const results = { head: [], base: [] }

  async function settle(arrivals) {
    const id = (arrivals.head ?? arrivals.base).id
    const cls = (arrivals.head ?? arrivals.base).cls
    const { head, base } = arrivals
    if (head !== undefined && base !== undefined && head.cls !== base.cls) {
      // Not the same case: the two runs did not hand their cases over in the same order. Head's
      // is timed alone, and is new in head rather than compared with the wrong partner.
      arrivals.base = {
        ...base,
        run: undefined,
        error: `the base's case in its place is ${base.id} (${base.cls}), not of class ${head.cls}`,
      }
    }
    const runs = {}
    for (const side of SIDES) if (arrivals[side]?.run) runs[side] = arrivals[side].run
    const timed = Object.keys(runs).length > 0 ? await timeTogether(id, cls, runs) : {}
    for (const side of SIDES) {
      const a = arrivals[side]
      const renamed = side === 'base' && a !== undefined && a.id !== id ? { baseId: a.id } : {}
      let result
      if (a === undefined) {
        const why = stopped.get(side)
        result = {
          error: why ? `the ${side}'s run stopped: ${why}` : `the ${side}'s run ended before it`,
        }
      } else result = a.error !== undefined ? { error: a.error } : timed[side]
      results[side].push({ id, cls, metric: 'jsWarmP95', ...renamed, ...result })
    }
  }

  return {
    timing: (side) => async (id, cls, makeRun) => {
      const n = count[side]++
      const arrival = { side, id, cls }
      try {
        arrival.run = await makeRun()
      } catch (err) {
        arrival.error = message(err)
      }
      const partner = waiting.get(n)
      if (partner === undefined && !stopped.has(other(side))) {
        await new Promise((resume) => waiting.set(n, { ...arrival, resume }))
        return
      }
      waiting.delete(n)
      await settle({ [side]: arrival, ...(partner ? { [partner.side]: partner } : {}) })
      partner?.resume()
    },
    async finish(side, error = undefined) {
      stopped.set(side, error === undefined ? null : message(error))
      for (const [n, w] of [...waiting]) {
        waiting.delete(n)
        await settle({ [w.side]: w })
        w.resume()
      }
    },
    results: (side) => results[side],
  }
}

/**
 * Times the warm runs of one case on each side of `runs`: a full garbage collection (what the
 * seeds and earlier cases left), the warm-up of each side, then `batches` batches of `runs`
 * runs, alternating between the sides batch by batch, which side goes first alternating too, so
 * that neither always runs on the other's garbage. Each side's time is its least disturbed batch
 * p95 (model.mjs `warmP95`), raw; a side whose run throws has its error instead.
 */
async function timeTogether(sideRuns, { batches, runs }) {
  const sides = Object.entries(sideRuns).map(([side, run]) => ({
    side,
    run,
    i: 0,
    batches: [],
    error: null,
  }))
  const step = async (s, n, samples = null) => {
    try {
      for (let k = 0; k < n; k++) {
        const r = await s.run(s.i++)
        samples?.push(r.ms)
      }
    } catch (err) {
      s.error = message(err)
    }
  }
  collectGarbage()
  for (const s of sides) await step(s, WARMUP)
  for (let b = 0; b < batches; b++) {
    for (const s of b % 2 === 0 ? sides : [...sides].reverse()) {
      if (s.error !== null) continue
      const samples = []
      await step(s, runs, samples)
      if (s.error === null) s.batches.push(samples)
    }
  }
  return Object.fromEntries(
    sides.map((s) => [s.side, s.error !== null ? { error: s.error } : { ms: warmP95(s.batches) }]),
  )
}

/**
 * The base has no proxy bundle: esbuild could not bundle its starter (head's measurement entry
 * imports what the base's core lacks, or head dropped a dependency the base imports), or the
 * bundle failed to import. Nothing can be compared, and no case fails for it. A failure to
 * extract or install the base's tree is not one: that is this script's own, and fails the run.
 */
export class BaseBuildError extends Error {
  constructor(base, cause) {
    super(
      `the base ${base} cannot be built: ${message(cause).replace(/\s+/g, ' ').trim().slice(0, 500)}`,
    )
    this.name = 'BaseBuildError'
  }
}

/**
 * Measures head and the base commit `base` with head's proxy cases (`cases`, case ids or classes
 * as cpu-proxy.mjs `--case` takes them; every case by default), side by side, and compares their
 * warm JS p95s (`compareMeasurements`). Throws a BaseBuildError when the base cannot be bundled
 * or imported, and the error of head's own run when that fails.
 * @param {{ base: string, cases?: string[] | null, batches?: number, batchRuns?: number }} opts
 * @returns {Promise<import('./model.mjs').RegressionRow[]>}
 */
export async function compareToBase({
  base,
  cases = null,
  batches = REGRESSION_BATCHES,
  batchRuns = REGRESSION_BATCH_RUNS,
}) {
  const cal = await readCalibration()
  const dir = await mkdtemp(join(tmpdir(), 'nilpress-regression-'))
  const { net, restore } = installCountingFetch()
  const hadFixedLength = 'FixedLengthStream' in globalThis
  if (!hadFixedLength) globalThis.FixedLengthStream = NodeFixedLengthStream
  try {
    // The tree's extraction and install are this script's own: a failure there fails the run.
    const { starterDir } = await baseTree(base, dir)
    let baseError = null
    const [baseBundle, headBundle] = await Promise.all([
      bundleBase(starterDir, dir).catch((err) => {
        baseError = err
        return null
      }),
      bundleMeasureEntry(join(dir, 'head.mjs')),
    ])
    globalThis.__NILPRESS_PROXY__ = {}
    const head = await import(pathToFileURL(headBundle).href)
    let baseModule = null
    if (baseBundle !== null) {
      try {
        baseModule = await import(pathToFileURL(baseBundle).href)
      } catch (err) {
        baseError = err
      }
    }
    if (baseError !== null) throw new BaseBuildError(base, baseError)

    const reference = referenceClock()
    /** One measurement of the cases `only` names on both bundles, compared. */
    const measure = async (only) => {
      for (let b = 0; b < REF_EDGE_BATCHES; b++) reference.batch()
      const pair = pairing((_id, _cls, runs) => timeTogether(runs, { batches, runs: batchRuns }))
      let headError = null
      await Promise.all([
        measureCases(head, net, { only, timing: pair.timing('head') }).then(
          () => pair.finish('head'),
          (err) => {
            headError = err
            return pair.finish('head', err)
          },
        ),
        measureCases(baseModule, net, { only, timing: pair.timing('base') }).then(
          () => pair.finish('base'),
          (err) => pair.finish('base', err),
        ),
      ])
      if (headError !== null) throw headError
      for (let b = 0; b < REF_EDGE_BATCHES; b++) reference.batch()
      const factor = hostFactor(cal, reference.ms())
      const normalised = (r) => (r.ms === undefined ? r : { ...r, ms: r.ms * factor })
      return compareMeasurements(
        pair.results('head').map(normalised),
        pair.results('base').map(normalised),
      )
    }
    const rows = await measure(cases)
    const flagged = flaggedIds(rows)
    if (flagged.length === 0) return rows
    // `only` matches classes too, so the second measurement may time more cases than flagged:
    // confirmRegressions reads only the flagged rows of it.
    return confirmRegressions(rows, await measure(flagged))
  } finally {
    restore()
    delete globalThis.__NILPRESS_PROXY__
    if (!hadFixedLength) delete globalThis.FixedLengthStream
    await rm(dir, { recursive: true, force: true })
  }
}

const fmt = (n) => (n === null ? '-' : n.toFixed(2)).padStart(6)

/** The rows as printed lines: one per case and metric, on the base and on head. */
export function regressionLines(rows) {
  const width = Math.max(4, ...rows.map((r) => r.id.length))
  const lines = [`${'case'.padEnd(width)}  metric       base    head  change  status`]
  const pct = (ratio) => `${ratio >= 1 ? '+' : '-'}${Math.round(Math.abs(ratio - 1) * 100)}%`
  for (const r of rows) {
    const change = r.ratio === null ? '' : pct(r.ratio)
    const again =
      r.confirm === undefined
        ? ''
        : ` (measured again: ${r.confirm.baseMs.toFixed(2)} -> ${r.confirm.headMs.toFixed(2)}, ${pct(r.confirm.ratio)})`
    const status = !r.ok
      ? r.error !== undefined
        ? `FAIL: ${r.error}`
        : `REGRESSED${again}`
      : r.confirm !== undefined
        ? `ok, not confirmed${again}`
        : r.newInHead !== undefined
          ? `new in head (${r.newInHead.split('\n')[0]})`
          : r.baseId === undefined
            ? 'ok'
            : `ok (the base's case: ${r.baseId})`
    lines.push(
      `${r.id.padEnd(width)}  ${r.metric.padEnd(9)}  ${fmt(r.baseMs)}  ${fmt(r.headMs)}  ${change.padStart(6)}  ${status}`,
    )
  }
  return lines
}

/**
 * The GitHub Actions warning of a check skipped for `reason` when `ci` (`CI`) is set, else null:
 * an annotation of the run, where a skip that only prints would go unseen. `%`, CR and LF are
 * escaped as the workflow command wants them.
 * @param {string} reason
 * @param {string | undefined} ci
 */
export function ciSkipWarning(reason, ci) {
  if (ci === undefined || ci === '') return null
  const escaped = reason.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
  return `::warning::regression check skipped: ${escaped}`
}

/**
 * The check as `pnpm budgets` runs it: resolves the base (`resolveBase`), measures, and prints the
 * rows. Null, with the reason printed, when it is skipped; a base that cannot be built is also a
 * warning on CI (`ciSkipWarning`, `ci` is `CI`).
 * @param {{ env?: Record<string, string | undefined>, cases?: string[] | null,
 *   ci?: string }} [opts]
 * @returns {Promise<import('./model.mjs').RegressionRow[] | null>}
 */
export async function checkAgainstBase({
  env = process.env,
  cases = null,
  ci = process.env.CI,
} = {}) {
  const base = resolveBase({ env })
  if ('skip' in base) {
    console.log(`regression check skipped: ${base.skip}`)
    return null
  }
  const started = performance.now()
  let rows
  try {
    rows = await compareToBase({ base: base.sha, cases })
  } catch (err) {
    if (!(err instanceof BaseBuildError)) throw err
    console.log(
      `\nREGRESSION CHECK SKIPPED, nothing was compared: ${err.message}. Every case is new in head; the hard gates still apply.`,
    )
    const warning = ciSkipWarning(err.message, ci)
    if (warning !== null) console.log(warning)
    return null
  }
  console.log(
    `\nregression check against ${base.ref === base.sha ? base.sha.slice(0, 12) : `${base.ref} (${base.sha.slice(0, 12)})`}, ${base.how}: head's cases on both bundles, warm JS p95, interleaved batch by batch, host-normalised (${REGRESSION_BATCHES} batches of ${REGRESSION_BATCH_RUNS} runs a side; a regression is over ${Math.round((REGRESSION_RATIO - 1) * 100)}% and ${REGRESSION_MIN_MS} ms; ${((performance.now() - started) / 1000).toFixed(1)} s)`,
  )
  for (const line of regressionLines(rows)) console.log(line)
  console.log(comparedLine(rows))
  return rows
}

/**
 * How many of the cases the check compared with the base, and, when none, why: a check that
 * compared nothing must not pass unnoticed.
 */
export function comparedLine(rows) {
  const ids = [...new Set(rows.map((r) => r.id))]
  const compared = new Set(rows.filter((r) => r.baseMs !== null).map((r) => r.id))
  const line = `regression check: compared ${compared.size} of ${ids.length} cases against the base`
  if (compared.size > 0) return line
  const why = rows.find((r) => r.newInHead !== undefined)?.newInHead
  return `${line}: nothing was compared${why === undefined ? '' : ` (${why})`}`
}

async function main() {
  const { values } = parseArgs({
    options: { base: { type: 'string' }, case: { type: 'string', multiple: true } },
  })
  const env = values.base === undefined ? process.env : { BUDGETS_BASE: values.base }
  const rows = await checkAgainstBase({ env, cases: values.case ?? null })
  const failing = (rows ?? []).filter((r) => !r.ok)
  if (failing.length > 0) process.exitCode = 1
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
}
