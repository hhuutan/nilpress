#!/usr/bin/env node
/**
 * Fits the CI proxy's model (model.mjs `predictP50`) to a real Workers Free run:
 *
 *   node --max-semi-space-size=64 scripts/budgets/calibrate.mjs <suite.json> [--no-gate] [--append]
 *
 * (The flag keeps Node's scavenge pauses out of the proxy's p95; see cpu-proxy.mjs.)
 *
 * `<suite.json>` is the `--out` report of `nilpress bench --suite free`. The script runs the
 * CPU proxy (after `pnpm budgets` has built the starter), with 5 first runs of each request
 * case (first-run.mjs), then fits one global additive model by least squares over the request
 * classes: each class's observed first-run p50 (its first request on an isolate) against its
 * costliest proxy case's first run and binding costs,
 *
 *   first.p50 ≈ a + b × jsFirstMs + c × bindingsMs
 *
 * and rewrites calibration.json with `model: { a, b, c, rmseMs }`. It prints the RMSE and each
 * class's residual. The proxy's JS times are normalised to the reference host (model.mjs
 * `hostFactor`), so the model does not depend on the machine this runs on, and `referenceMs` is
 * kept as it is.
 *
 * It records the run as a gate in `gates` (see `gateRecord`), with the hash of this tree's
 * runtime sources (scripts/release/source-hash.mjs): `check.mjs --tag` needs two passing gates,
 * A and B, of the tagged tree's runtime sources (RELEASING.md, check 1). Without `--append` the
 * gate replaces `gates` (gate A); with it, the last gate recorded is kept as A and this one is
 * added as B. A gate is `complete: false`, with the reasons, when the run left something out;
 * `check.mjs --tag` refuses such a gate. It names the statistic the suite judged the run on
 * (`GATE_STATISTIC`) only for a report of the suite format that judges it (one with a `pooled`
 * statistic). With `--no-gate` it records no gate: `gates` stays as it was. It refuses (exit 2)
 * to record a gate while `packages`, `themes` or `plugins` have uncommitted changes
 * (`uncommittedSources`): the staging copy is built from a commit, and the gate must be that
 * commit's.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { ENDPOINT_CLASSES } from '../../packages/core/src/system/contract.ts'
import { runtimeSourceChanges, sourceHash } from '../release/source-hash.mjs'
import { bindingsMs, isCronClass } from './model.mjs'

/** The cron ticks a release gate needs (RELEASING.md, check 1). */
export const MIN_CRON_TICKS = 3

/**
 * The judged samples (`all.n`) a request class needs for its p90 to mean something. A class with
 * fewer, such as a form class held back by the form throttle, makes the gate incomplete.
 */
export const MIN_CLASS_SAMPLES = 10

/**
 * The statistic the suite judges a run on, recorded with the gate: each request class's p90 (a
 * class has at most 50 samples, so its p99 is its max) and the p99 of the request samples
 * pooled. `check.mjs --tag` refuses a gate recorded without it.
 */
export const GATE_STATISTIC = 'p90-class+p99-pooled'

const REQUEST_CLASSES = new Set(
  ENDPOINT_CLASSES.filter((c) => c.kind === 'request').map((c) => c.id),
)

/**
 * What a suite report left out, so that its gate cannot pass: a skipped class, fewer than
 * `MIN_CRON_TICKS` cron ticks, a request class with fewer than `MIN_CLASS_SAMPLES` judged samples,
 * a request class of `ENDPOINT_CLASSES` absent from the report (a
 * run restricted with `--classes`, or without `--form` or `--login`), fewer rounds than
 * request classes measured (each class needs its focus round, the first request on a fresh
 * version), or what the run measured lighter than the worst case (`lighter`: a short sitemap
 * chunk, a search term with fewer hits than a full page; a report without `lighter` cannot say).
 *
 * @param {{ classes: { cls: string, count: number }[], rounds: number,
 *   skipped?: Record<string, string>, lighter?: string[] }} report
 * @returns {string[]}
 */
export function incompleteness(report) {
  const reasons = []
  for (const [cls, why] of Object.entries(report.skipped ?? {}))
    reasons.push(`${cls} skipped (${why})`)
  if (Array.isArray(report.lighter)) {
    for (const why of report.lighter) reasons.push(`measured less: ${why}`)
  } else {
    reasons.push(
      'the report does not say whether the run measured less than the worst case: run the suite with a CLI that records `lighter`',
    )
  }
  const ticks = report.classes.filter((c) => isCronClass(c.cls)).reduce((n, c) => n + c.count, 0)
  if (ticks < MIN_CRON_TICKS) {
    reasons.push(`${ticks} cron ticks measured, at least ${MIN_CRON_TICKS} needed`)
  }
  const measured = new Set(
    report.classes.filter((c) => REQUEST_CLASSES.has(c.cls)).map((c) => c.cls),
  )
  const skipped = report.skipped ?? {}
  const missing = [...REQUEST_CLASSES].filter((id) => !measured.has(id) && !(id in skipped))
  if (missing.length > 0) reasons.push(`not measured: ${missing.join(', ')}`)
  for (const c of report.classes) {
    const n = c.all?.n ?? 0
    if (REQUEST_CLASSES.has(c.cls) && n < MIN_CLASS_SAMPLES) {
      reasons.push(`${c.cls}: ${n} judged samples, at least ${MIN_CLASS_SAMPLES} needed`)
    }
  }
  const requests = measured.size
  if (report.rounds < requests) {
    reasons.push(`${report.rounds} rounds for ${requests} request classes: one round per class`)
  }
  return reasons
}

/**
 * A suite report's gate, as `calibration.json.gates` holds it: a summary with no host and no
 * raw event.
 * - `date`: the report's full timestamp (check.mjs needs the hours between two gates);
 * - `nilpressVersion`: the version the deployed Worker reported (`null` when its markers named
 *   none or several, which the suite counts as a violation);
 * - `sourceHash`: the runtime sources the run was built from (`hash`, source-hash.mjs);
 * - `statistic`: `GATE_STATISTIC`, for a report of the suite format that judges it only;
 * - `violations` (their count), `complete` and `incomplete` (`incompleteness`);
 * - `pooledOver7`: the pooled samples over 7 ms, as the suite counted them over the samples of
 *   its `pooled` statistic (`null` for a report of an older format, which has no `pooled`);
 * - `classP90`: the p90 the suite judged each request and cron class on (its `all` samples).
 *
 * Fails on a report of the pooled format whose `pooledOver7` is no count of its pooled samples
 * (an older CLI wrote none), and on one whose judged class has no p90.
 *
 * @param {{ classes: { cls: string, all?: { p90?: number } | null }[], violations: string[],
 *   date: string, rounds: number, nilpressVersion: string | null,
 *   skipped?: Record<string, string>, pooled?: { n: number } | null, pooledOver7?: number }} report
 * @param {string} hash
 */
export function gateRecord(report, hash) {
  const pooled = typeof report.pooled === 'object' && report.pooled !== null
  let pooledOver7 = null
  if (pooled) {
    const n = report.pooledOver7
    if (!Number.isInteger(n) || n < 0 || n > report.pooled.n) {
      throw new Error(
        `the report's pooledOver7 (${n}) is no count of its ${report.pooled.n} pooled samples: run the suite with a CLI that records it, or use --no-gate`,
      )
    }
    pooledOver7 = n
  }
  const classP90 = {}
  for (const c of report.classes) {
    if (!(REQUEST_CLASSES.has(c.cls) || isCronClass(c.cls)) || c.all == null) continue
    if (typeof c.all.p90 === 'number') classP90[c.cls] = c.all.p90
    else if (pooled) throw new Error(`the report's ${c.cls} has samples and no p90`)
  }
  const incomplete = incompleteness(report)
  return {
    date: report.date,
    nilpressVersion: report.nilpressVersion,
    sourceHash: hash,
    ...(pooled ? { statistic: GATE_STATISTIC } : {}),
    violations: report.violations.length,
    complete: incomplete.length === 0,
    incomplete,
    pooledOver7,
    classP90,
  }
}

/**
 * Why a gate cannot be recorded in the tree at `root`, or null: uncommitted changes under its
 * `packages`, `themes` or `plugins` (the hash would then name sources no commit holds), or no git
 * work tree to tell.
 * @param {string} root
 * @returns {Promise<string | null>}
 */
export async function uncommittedSources(root) {
  const refused = 'commit the runtime sources before recording a gate'
  let changes
  try {
    changes = await runtimeSourceChanges(root)
  } catch (error) {
    return `${refused} (git status failed: ${String(error.message).trim().split('\n')[0]})`
  }
  if (changes.length === 0) return null
  return `${refused}; uncommitted under packages, themes or plugins:\n${changes.map((l) => `  ${l}`).join('\n')}`
}

/** Rounds to 3 decimals; the model's coefficients are stored so. */
const round3 = (n) => Math.round(n * 1000) / 1000 + 0

/**
 * One point of the fit: a request class's observed first-run p50 (`y`, ms), and its costliest
 * proxy case's first run (`x1`) and binding costs (`x2`).
 * @typedef {{ cls: string, id?: string, x1: number, x2: number, y: number }} FitPoint
 */

/**
 * The least squares fit of `y ≈ a + b·x1 + c·x2` over `points`, with its RMSE and each point's
 * residual (observed − fitted). Needs at least 3 points whose shapes tell the three
 * coefficients apart.
 * @param {FitPoint[]} points
 * @returns {{ a: number, b: number, c: number, rmseMs: number,
 *   residuals: (FitPoint & { fittedMs: number, residualMs: number })[] }}
 */
export function fitModel(points) {
  if (points.length < 3) {
    throw new Error(`the fit needs at least 3 classes with a first run, got ${points.length}`)
  }
  // The normal equations XᵀX β = Xᵀy, X's rows [1, x1, x2].
  const m = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ]
  for (const p of points) {
    const row = [1, p.x1, p.x2]
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) m[i][j] += row[i] * row[j]
      m[i][3] += row[i] * p.y
    }
  }
  const [a, b, c] = solve3(m)
  const residuals = points.map((p) => {
    const fittedMs = a + b * p.x1 + c * p.x2
    return { ...p, fittedMs, residualMs: p.y - fittedMs }
  })
  const rmseMs = Math.sqrt(
    residuals.reduce((sum, r) => sum + r.residualMs ** 2, 0) / residuals.length,
  )
  return { a, b, c, rmseMs, residuals }
}

/** Solves the 3×3 system of the augmented matrix `m` by Gaussian elimination. */
function solve3(m) {
  const scale = Math.max(...m.flat().map(Math.abs))
  for (let col = 0; col < 3; col++) {
    let pivot = col
    for (let r = col + 1; r < 3; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r
    if (!(Math.abs(m[pivot][col]) > scale * 1e-9)) {
      throw new Error(
        "the classes' first runs and binding costs cannot be told apart: the fit is singular",
      )
    }
    ;[m[col], m[pivot]] = [m[pivot], m[col]]
    for (let r = 0; r < 3; r++) {
      if (r === col) continue
      const f = m[r][col] / m[col][col]
      for (let k = col; k < 4; k++) m[r][k] -= f * m[col][k]
    }
  }
  return [0, 1, 2].map((i) => m[i][3] / m[i][i])
}

/**
 * The points of the fit: each request class of `report` with a first-run p50, against its
 * costliest proxy case. The suite sends each class's worst request, once per round, so a class
 * is read against the case the proxy prices highest, its first run and its binding calls
 * together, which that request most plausibly is (two cases of a class can have about the same
 * JS and very different binding calls: a sign-in that succeeds and one for an unknown email).
 * A class without a first-run p50, or without a proxy case with a first run (a cron job), is no
 * point.
 * @returns {FitPoint[]}
 */
export function fitPoints(report, proxy, cal) {
  const points = []
  for (const c of report.classes) {
    if (isCronClass(c.cls) || c.first == null) continue
    const p = costliest(
      proxy.filter((x) => x.cls === c.cls),
      cal,
    )
    if (p === null) continue
    points.push({ cls: c.cls, id: p.id, x1: p.jsFirstMs, x2: bindingsMs(p, cal), y: c.first.p50 })
  }
  return points
}

/**
 * The calibration `cal` with its model fitted to `report` (`fitModel` over `fitPoints`), as
 * calibration.json holds it: the reference host, the startup factor, the binding costs, the
 * model and the gates. `log` receives the RMSE and each class's residual, one line each. A
 * single `gate` key of an earlier calibration is dropped.
 *
 * With `{ gate: false }` (`--no-gate`) the gates stay as they were. Otherwise the report's gate
 * (`gateRecord`, with `sourceHash`, the hex SHA-256 of the runtime sources) replaces them, or,
 * with `{ append: true }` (`--append`), follows the last one recorded: at most 2 gates, A and B.
 * When the gate kept as A failed or is incomplete, `log` says so: the pair cannot pass, and the
 * next passing run is a new A.
 *
 * @typedef {{ p50: number, p90?: number, p99: number } | null} Stats
 * @param {{ classes: { cls: string, count: number, first?: Stats, all?: Stats }[],
 *   violations: string[], date: string, rounds: number, nilpressVersion: string | null,
 *   skipped?: Record<string, string>, pooled?: Stats, pooledOver7?: number }} report
 * @param {import('./model.mjs').Sample[]} proxy
 * @param {import('./model.mjs').Calibration} cal
 * @param {{ gate?: boolean, append?: boolean, sourceHash?: string,
 *   log?: (line: string) => void }} [opts]
 * @returns {import('./model.mjs').Calibration}
 */
export function calibrate(
  report,
  proxy,
  cal,
  { gate = true, append = false, sourceHash: hash, log = () => {} } = {},
) {
  const fit = fitModel(fitPoints(report, proxy, cal))
  const model = { a: round3(fit.a), b: round3(fit.b), c: round3(fit.c), rmseMs: round3(fit.rmseMs) }
  for (const line of fitLines(fit, model)) log(line)
  const date = report.date.slice(0, 10)
  const next = {
    source: `nilpress bench --suite free on a staging site, ${date}, ${report.rounds} rounds`,
    referenceMs: cal.referenceMs,
    referenceHost: cal.referenceHost,
    startupFactor: cal.startupFactor,
    d1CallMs: cal.d1CallMs,
    d1StatementMs: cal.d1StatementMs,
    r2CallMs: cal.r2CallMs,
    fetchMs: cal.fetchMs,
    model,
    gates: cal.gates ?? [],
  }
  if (!gate) return next
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
    throw new Error(
      `a gate needs the runtime-source hash (scripts/release/source-hash.mjs), got ${hash}`,
    )
  }
  const entry = gateRecord(report, hash)
  const kept = append ? next.gates.slice(-1) : []
  for (const a of kept) {
    const why = a?.complete !== true ? 'is incomplete' : a?.violations !== 0 ? 'failed' : null
    if (why !== null) {
      log(
        `gate A (${a?.date}) ${why}, so check.mjs --tag refuses this pair: a failed run breaks the pair; record the next passing run without --append, as a new gate A`,
      )
    }
  }
  return { ...next, gates: [...kept, entry] }
}

/**
 * The case of `cases` with a first run whose proxy cost, its first run plus its binding calls,
 * is the largest; null when no case has a first run.
 */
function costliest(cases, cal) {
  let best = null
  let bestCost = Number.NEGATIVE_INFINITY
  for (const p of cases) {
    if (!(p.jsFirstMs > 0)) continue
    const cost = p.jsFirstMs + bindingsMs(p, cal)
    if (cost > bestCost) {
      best = p
      bestCost = cost
    }
  }
  return best
}

/** The fit as printed lines: the model and its RMSE, then one line per class. */
function fitLines(fit, model) {
  const width = Math.max(...fit.residuals.map((r) => r.cls.length))
  const sign = (n) => `${n >= 0 ? '+' : '-'}${Math.abs(n).toFixed(2)}`
  return [
    `p50 = ${model.a} + ${model.b} × first + ${model.c} × bindings: RMSE ${model.rmseMs.toFixed(2)} ms over ${fit.residuals.length} classes`,
    ...fit.residuals.map(
      (r) =>
        `  ${r.cls.padEnd(width)}  first ${r.x1.toFixed(2)} ms, bindings ${r.x2.toFixed(2)} ms: observed ${r.y.toFixed(2)} ms, fitted ${r.fittedMs.toFixed(2)} ms, residual ${sign(r.residualMs)} ms (${r.id})`,
    ),
  ]
}

async function main(argv) {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { 'no-gate': { type: 'boolean' }, append: { type: 'boolean' } },
    })
  } catch {
    parsed = null
  }
  if (parsed === null || parsed.positionals.length !== 1) {
    console.error(
      'usage: node --max-semi-space-size=64 scripts/budgets/calibrate.mjs <suite.json> [--no-gate] [--append]',
    )
    process.exitCode = 2
    return
  }
  const recordGate = parsed.values['no-gate'] !== true
  const append = parsed.values.append === true
  if (!recordGate && append) {
    console.error('--append adds a gate, and --no-gate records none: pass one of them')
    process.exitCode = 2
    return
  }
  const root = fileURLToPath(new URL('../../', import.meta.url))
  // The staging copy is built from a commit: a gate of this tree must be that commit's.
  if (recordGate) {
    const why = await uncommittedSources(root)
    if (why !== null) {
      console.error(why)
      process.exitCode = 2
      return
    }
  }
  const report = JSON.parse(await readFile(resolve(parsed.positionals[0]), 'utf8'))
  const file = new URL('./calibration.json', import.meta.url)
  const cal = JSON.parse(await readFile(file, 'utf8'))
  // Loaded here only: the proxy bundles and seeds a whole site.
  const { FIRST_RUNS, runProxy } = await import('./cpu-proxy.mjs')
  // Host-normalised JS times (model.mjs `normalise`), so the model holds on any host.
  const { cases, host } = await runProxy({ cal, firstRuns: FIRST_RUNS })
  console.log(
    `proxy host factor ${host.factor.toFixed(3)} (reference ${host.referenceMs.toFixed(3)} ms)`,
  )
  // The runtime sources of this tree: the staging copy the run measured is built from them.
  const hash = recordGate ? await sourceHash(root) : undefined
  const next = calibrate(report, cases, cal, {
    gate: recordGate,
    append,
    sourceHash: hash,
    log: console.log,
  })
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`)
  console.log(`calibration: ${next.source}`)
  if (!recordGate) {
    console.log('--no-gate: the gates are left as they were')
    return
  }
  const gate = next.gates.at(-1)
  const name = next.gates.length === 2 ? 'B' : 'A'
  console.log(
    `gate ${name}: ${gate.date}, version ${gate.nilpressVersion}, runtime sources ${gate.sourceHash.slice(0, 12)}, ${gate.pooledOver7 ?? 'no count of'} pooled samples over 7 ms`,
  )
  if (append && next.gates.length < 2) {
    console.log('--append found no gate A: this gate is A; run gate B at least 12 hours later')
  }
  if (next.gates.length === 2 && next.gates[0].sourceHash !== gate.sourceHash) {
    console.log('gate A measured other runtime sources, so check.mjs --tag refuses the pair')
  }
  if (gate.violations > 0) {
    console.log(`the suite run had ${gate.violations} contract violation(s)`)
  }
  if (!gate.complete) {
    console.log('the suite run is incomplete, so check.mjs --tag refuses its gate:')
    for (const why of gate.incomplete) console.log(`  ${why}`)
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
