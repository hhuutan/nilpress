/**
 * The CI proxy's budgets and its cost model.
 *
 * The JS times are host-normalised first: the proxy times a fixed reference workload
 * (reference.mjs) on the host it runs on, and scales each case's measured warm p95 by
 * `hostFactor` = calibration.json `referenceMs` (the workload's time on the reference host) /
 * this host's time. A case's `jsWarmP95` is that normalised time (its measured time is
 * `jsRawP95`), so a host twice as slow gets the same verdicts. `jsFirstMs` is a request case's
 * first request in a fresh Node process, after the startup warm-up (first-run.mjs), normalised by
 * the same factor. A cron case has none (a scheduled event in a fresh process is not
 * representative).
 *
 * Two kinds of check use them:
 * - the hard gates of `pnpm budgets` (`gate`): the warm JS p95 within the contract's warm budget
 *   (1.5 ms), and the D1, R2 and fetch calls within the class caps. No case is exempt, and no
 *   comparison with the base commit lifts them (`budgetProblems`); the relative check of
 *   regression.mjs comes on top;
 * - the model, which only the limit sweep uses (sweep.mjs), one global additive fit of each
 *   request class's real first-run p50 (`calibrate.mjs`):
 *
 *     predictP50 = a + b × jsFirstMs + c × bindingsMs
 *     bindingsMs = Σ D1 calls (d1CallMs + statements × d1StatementMs)
 *                + r2Calls × r2CallMs + fetches × fetchMs
 *
 *   The constant is each invocation's fixed overhead, which does not scale with its JavaScript.
 *   The sweep holds a limit to SWEEP_MARGIN of the design p50, DESIGN_P50_MS.
 *
 * @typedef {{ statements: number }} D1Call
 * @typedef {{ id?: string, cls: string, jsWarmP95: number, jsFirstMs?: number,
 *   kind: 'request' | 'cron', d1: D1Call[], r2: number, fetch: number }} Sample
 * @typedef {{ a: number, b: number, c: number, rmseMs: number }} Model
 * @typedef {{ source: string, referenceMs: number, referenceHost?: string,
 *   startupFactor: number, d1CallMs: number, d1StatementMs: number, r2CallMs: number,
 *   fetchMs: number, model: Model,
 *   gates: Gate[] }} Calibration
 *   `startupFactor`: Workers module init is about this many times Node's (the startup gate).
 *   `gates`: the release gates A and B (calibrate.mjs `gateRecord`; check.mjs --tag needs both).
 * @typedef {{ date: string, nilpressVersion: string | null, sourceHash: string,
 *   statistic?: string, violations: number, complete: boolean, incomplete: string[],
 *   pooledOver7: number | null, classP90: Record<string, number> }} Gate
 * @typedef {{ id: string, d1Max: number, r2Max: number, fetchMax: number }} ClassCaps
 * @typedef {{ id: string, metric: 'jsWarmP95' | 'jsFirstMs', baseMs: number | null,
 *   headMs: number | null, ratio: number | null, ok: boolean, newInHead?: string,
 *   error?: string, baseId?: string,
 *   confirm?: { baseMs: number, headMs: number, ratio: number } }} RegressionRow
 *   One case's metric on head against the base commit (regression.mjs); `baseId` is the base's
 *   name of the case when it differs (a name that carries a limit). `confirm` is the second
 *   measurement of a case the first flagged (regression.mjs `confirmRegressions`), which decides
 *   `ok`.
 */
import { FREE_CONTRACT } from '../../packages/core/src/system/contract.ts'

/**
 * The factor that scales a JS time measured on this host to the reference host: `referenceMs`
 * (calibration.json, the reference workload's warm p95 there) over `hostReferenceMs` (the same,
 * measured here). Below 1 on a slower host.
 * @param {Calibration} cal
 * @param {number} hostReferenceMs
 */
export function hostFactor(cal, hostReferenceMs) {
  if (!(cal.referenceMs > 0)) throw new Error('calibration.json has no referenceMs')
  if (!(hostReferenceMs > 0)) throw new Error(`reference workload measured ${hostReferenceMs} ms`)
  return cal.referenceMs / hostReferenceMs
}

/**
 * A case measured on this host, its JS times scaled to the reference host by `factor`
 * (`hostFactor`): `jsWarmP95`, `batchP95s` and `medianP95` normalised, `jsRawP95` as measured.
 * @template {{ jsWarmP95: number, batchP95s?: number[], medianP95?: number }} T
 * @param {T} sample
 * @param {number} factor
 * @returns {T & { jsRawP95: number }}
 */
export function normalise(sample, factor) {
  const out = { ...sample, jsRawP95: sample.jsWarmP95, jsWarmP95: sample.jsWarmP95 * factor }
  if (sample.batchP95s !== undefined) out.batchP95s = sample.batchP95s.map((ms) => ms * factor)
  if (sample.medianP95 !== undefined) out.medianP95 = sample.medianP95 * factor
  return out
}

/** Whether `cls` is a cron job's class (`cron.tick`, or `cron.tick:<job>`). */
export const isCronClass = (cls) =>
  typeof cls === 'string' && (cls === 'cron.tick' || cls.startsWith('cron.tick:'))

/**
 * The binding calls' cost: D1, R2 and fetch.
 * @param {Sample} sample
 * @param {Calibration} cal
 */
export function bindingsMs(sample, cal) {
  let d1 = 0
  for (const call of sample.d1) d1 += cal.d1CallMs + call.statements * cal.d1StatementMs
  return d1 + sample.r2 * cal.r2CallMs + sample.fetch * cal.fetchMs
}

/** The 95th percentile of `xs` (nearest rank). */
export const p95 = (xs) =>
  [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))]

/**
 * The warm JS time of a case: the minimum of the p95s of its measured batches, the least
 * disturbed batch. Interference (a GC storm, another process on a shared runner) only adds time,
 * so it can spoil any number of batches without moving the minimum; a case's own cost sets the
 * floor. The reference workload is timed the same way, so the host factor stays consistent.
 * @param {number[][]} batches
 */
export function warmP95(batches) {
  return Math.min(...batches.map(p95))
}

/**
 * The median of the batch p95s, for diagnosis only (the gate uses `warmP95`): how far noise
 * lifted the typical batch above the least disturbed one.
 * @param {number[][]} batches
 */
export function medianBatchP95(batches) {
  const p95s = batches.map(p95).sort((a, b) => a - b)
  const mid = p95s.length >> 1
  return p95s.length % 2 === 1 ? p95s[mid] : (p95s[mid - 1] + p95s[mid]) / 2
}

/**
 * The p50 the model predicts for a request case's first run on a fresh isolate, in ms. A sample
 * without a first run (a cron case) has no prediction.
 * @param {Sample} sample
 * @param {Calibration} cal
 */
export function predictP50(sample, cal) {
  if (sample.jsFirstMs === undefined) {
    throw new Error(`${sample.id ?? sample.cls} has no first run: the model predicts request cases`)
  }
  const model = cal.model
  if (model === undefined) throw new Error('calibration.json has no model: run calibrate.mjs')
  return model.a + model.b * sample.jsFirstMs + model.c * bindingsMs(sample, cal)
}

/** The first-run p50 the sweep designs for, in ms: well within the 7 ms p90 target. */
export const DESIGN_P50_MS = 4

/**
 * The share of the budgets that the limit sweep (sweep.mjs) holds a chosen limit to: a
 * predicted p50 of at most 3.6 ms, and warm JS of at most 1.35 ms, so that a limit is not on
 * the edge of the warm budget that `pnpm budgets` applies at 100%.
 */
export const SWEEP_MARGIN = 0.9

const calls = (n) => `${n} ${n === 1 ? 'call' : 'calls'}`

/**
 * The hard gates of a case: warm JS within the warm budget, and the D1, R2 and fetch calls
 * within the class caps.
 * @param {Sample} sample
 * @param {ClassCaps} cls
 * @returns {{ ok: boolean, reasons: string[] }}
 */
export function gate(sample, cls) {
  const { warmJsBudgetMs } = FREE_CONTRACT
  const reasons = []
  if (sample.jsWarmP95 > warmJsBudgetMs) {
    reasons.push(`js ${sample.jsWarmP95.toFixed(2)} ms > ${warmJsBudgetMs} ms warm`)
  }
  if (sample.d1.length > cls.d1Max) reasons.push(`d1 ${calls(sample.d1.length)} > ${cls.d1Max}`)
  if (sample.r2 > cls.r2Max) reasons.push(`r2 ${calls(sample.r2)} > ${cls.r2Max}`)
  if (sample.fetch > cls.fetchMax) reasons.push(`fetch ${calls(sample.fetch)} > ${cls.fetchMax}`)
  return { ok: reasons.length === 0, reasons }
}

const METRIC = { jsWarmP95: 'warm js', jsFirstMs: 'first run' }

/**
 * What fails `pnpm budgets`: every gated result that fails (a case's hard gates, the startup),
 * whatever the base commit measured; and every metric of `regression` (regression.mjs, null when
 * the check was skipped) that regressed against the base, or failed on head.
 * @param {{ id: string, ok: boolean, reasons: string[] }[]} gated
 * @param {RegressionRow[] | null} regression
 * @returns {string[]}
 */
export function budgetProblems(gated, regression) {
  const problems = gated.filter((r) => !r.ok).map((r) => `${r.id}: ${r.reasons.join('; ')}`)
  for (const row of regression ?? []) {
    if (row.ok) continue
    const metric = METRIC[row.metric] ?? row.metric
    if (row.error !== undefined) {
      problems.push(`${row.id}: ${metric} failed on head: ${row.error}`)
      continue
    }
    const pct = Math.round((row.ratio - 1) * 100)
    const again =
      row.confirm === undefined
        ? ''
        : `; measured again ${row.confirm.headMs.toFixed(2)} ms, ${row.confirm.baseMs.toFixed(2)} ms on the base (+${Math.round((row.confirm.ratio - 1) * 100)}%)`
    problems.push(
      `${row.id}: ${metric} ${row.headMs.toFixed(2)} ms, ${row.baseMs.toFixed(2)} ms on the base (+${pct}%)${again}`,
    )
  }
  return problems
}
