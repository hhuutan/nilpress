#!/usr/bin/env node
/**
 * The Free-profile limits, chosen by measurement: for each limit key, the endpoint cases it
 * bounds are run through the CPU proxy (cpu-proxy.mjs, its seeding and cases) once per
 * candidate value, with the same estimator as the gate (the least disturbed batch's p95), and
 * each request case's first run measured 5 times with the candidate in force (first-run.mjs).
 * The value is the LARGEST candidate whose cases all pass the hard gates (model.mjs `gate`: the
 * D1, R2 and fetch caps of their class, warm JS p95 <= 1.5 ms) with warm JS within SWEEP_MARGIN of
 * its budget, and whose request cases have a predicted first-run p50 (model.mjs `predictP50`) of at
 * most SWEEP_MARGIN × DESIGN_P50_MS (3.6 ms). A cron case has no first run, so the hard gates and
 * the warm JS margin alone judge it. When none passes, the key
 * keeps its current value: the sweep goes on with the other keys, names it at the end and exits
 * 1 (a limit is never lowered to its smallest candidate unseen). A `fetch` over the class cap
 * does not count against a candidate: it is the plugins' hook fetch (an IndexNow ping after a
 * publish), which the deliveries cron job moves out of the request on the free plan, and no limit
 * changes it.
 *
 * Run it as `node --max-semi-space-size=64 scripts/budgets/sweep.mjs` (see cpu-proxy.mjs: the
 * flag keeps Node's scavenge pauses out of the p95).
 *
 *   node scripts/budgets/sweep.mjs                  print the choices
 *   node scripts/budgets/sweep.mjs --write          also lower keys in packages/core/src/system/free-limits.json
 *   node scripts/budgets/sweep.mjs --only deliveriesPerTick [--only <key> …]
 *
 * `maintenanceBytes` is derived (4,000 bytes of FTS text per entry of a batch), `jsonBodyBytes`
 * is `4 × richTextBytes` (limits.ts), and neither is swept. A key whose case does not exist yet
 * (`provisional`) keeps its provisional value, printed as such.
 *
 * The sweep is advisory for raises: the Free limits are set from runs on the account, and the
 * local model is not evidence enough to raise one. `--write` only lowers a key; a chosen value
 * above the current one is printed as a candidate that needs an account run, and not written.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { FREE_CONTRACT } from '../../packages/core/src/system/contract.ts'
import { DESIGN_P50_MS, gate, predictP50, SWEEP_MARGIN } from './model.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const FREE_LIMITS = resolve(here, '../../packages/core/src/system/free-limits.json')

/** The sweep picks the largest candidate that passes at this share of the budgets (model.mjs). */
export { DESIGN_P50_MS, SWEEP_MARGIN }

/** FTS text bytes per entry of a maintenance batch. */
export const BYTES_PER_ENTRY = 4_000

/**
 * What each key sweeps: the proxy cases (ids or classes), the candidates (ascending), and the
 * proxy overrides that put a candidate in force.
 */
export const SWEEP = [
  {
    key: 'listPageSize',
    cases: ['page.list', 'admin.read'],
    candidates: [6, 9, 12, 18, 24, 30, 48],
    overrides: (n) => ({ limits: { listPageSize: n }, listPerPage: n }),
  },
  {
    key: 'relationsPerPage',
    cases: ['page.item (worst)'],
    candidates: [10, 20, 50, 100],
    overrides: (n) => ({ limits: { relationsPerPage: n } }),
  },
  {
    key: 'searchResults',
    cases: ['page.search'],
    candidates: [5, 10, 20, 30],
    overrides: (n) => ({ limits: { searchResults: n } }),
  },
  {
    key: 'sitemapChunk',
    cases: ['crawl.sitemap'],
    // Down to 100: a sitemap index lists as many chunks as it needs, whatever their size.
    candidates: [100, 250, 500, 1_000],
    overrides: (n) => ({ limits: { sitemapChunk: n } }),
  },
  {
    key: 'maintenanceBatch',
    cases: ['system.batch'],
    candidates: [3, 5, 10, 20, 30, 50],
    overrides: (n) => ({ limits: { maintenanceBatch: n, maintenanceBytes: BYTES_PER_ENTRY * n } }),
  },
  {
    key: 'csvChunkRows',
    cases: ['export.page'],
    candidates: [100, 250, 500, 1_000, 2_000],
    overrides: (n) => ({ limits: { csvChunkRows: n } }),
  },
  {
    key: 'richTextBytes',
    // The rich text pages too: the worst-case item's body is as long as this limit allows.
    cases: ['admin.save', 'admin.publish', 'page.item (worst)'],
    candidates: [4_096, 8_192, 12_288, 16_384, 32_768, 65_536, 131_072],
    overrides: (n) => ({ limits: { richTextBytes: n, jsonBodyBytes: 4 * n } }),
  },
  {
    key: 'deliveriesPerTick',
    cases: ['cron.tick:deliveries'],
    candidates: [1, 2, 3, 5],
    overrides: (n) => ({ limits: { deliveriesPerTick: n } }),
    // Sweep this key on its own with `--only deliveriesPerTick`.
    provisional: 3,
  },
  {
    key: 'auditPruneBatch',
    cases: ['cron.tick:audit.prune'],
    candidates: [100, 250, 500, 1_000],
    overrides: (n) => ({ limits: { auditPruneBatch: n } }),
  },
  {
    key: 'cleanupBatch',
    cases: ['cron.tick:auth.cleanup'],
    candidates: [100, 250, 500, 1_000],
    overrides: (n) => ({ limits: { cleanupBatch: n } }),
  },
]

/**
 * The value of one key: the largest candidate whose run passes.
 * @param {{ key: string, candidates: number[] }} entry
 * @param {(entry: object, candidate: number) => Promise<{ ok: boolean, predictedMs?: number }>} run
 * @returns {Promise<{ key: string, value: number, predictedMs: number | null }>}
 */
export async function chooseValue(entry, run) {
  const largestFirst = [...entry.candidates].sort((a, b) => b - a)
  for (const candidate of largestFirst) {
    const result = await run(entry, candidate)
    if (result.ok)
      return { key: entry.key, value: candidate, predictedMs: result.predictedMs ?? null }
  }
  throw new Error(`no candidate for ${entry.key}`)
}

/**
 * Whether the measured cases of one proxy run pass, and the highest predicted p50 among them
 * (null when no case has a first run). A case passes its hard gates (model.mjs `gate`; fetches
 * count only up to the class cap, see the header) and, with `margin` below 1, warm JS within that
 * share of the warm budget; a request case's predicted first-run p50 (model.mjs `predictP50`,
 * its first run measured with the candidate in force) must be at most `margin` × DESIGN_P50_MS.
 * @param {{ id: string, cls: string, kind: string, fetch: number, jsWarmP95: number,
 *   jsFirstMs?: number }[]} cases
 * @param {{ id: string, fetchMax: number }[]} classes
 * @param {import('./model.mjs').Calibration} cal
 */
export function judge(cases, classes, cal, margin = 1) {
  const { warmJsBudgetMs } = FREE_CONTRACT
  let ok = cases.length > 0
  let predictedMs = null
  const lines = []
  for (const c of cases) {
    const cls = classes.find((k) => k.id === c.cls.split(':')[0])
    const sample = { ...c, fetch: Math.min(c.fetch, cls.fetchMax) }
    const reasons = [...gate(sample, cls).reasons]
    const predicted = sample.jsFirstMs === undefined ? null : predictP50(sample, cal)
    if (predicted !== null) predictedMs = Math.max(predictedMs ?? 0, predicted)
    if (reasons.length === 0) {
      if (sample.jsWarmP95 > warmJsBudgetMs * margin) {
        reasons.push(`over ${Math.round(margin * 100)}% of the budgets`)
      } else if (predicted !== null && predicted > DESIGN_P50_MS * margin) {
        reasons.push(`p50 over ${(DESIGN_P50_MS * margin).toFixed(1)} ms`)
      }
    }
    ok &&= reasons.length === 0
    const first =
      c.jsFirstMs === undefined
        ? ', no first run'
        : `, first ${c.jsFirstMs.toFixed(2)} ms, p50 ${predicted.toFixed(2)} ms`
    lines.push(
      `${c.id}: js ${c.jsWarmP95.toFixed(2)} ms${first}${reasons.length === 0 ? '' : ` (${reasons.join('; ')})`}`,
    )
  }
  return { ok, predictedMs, lines }
}

/** The proxy as the sweep drives it: one run per candidate, only the key's cases. */
async function proxyRunner(cal) {
  const { FIRST_RUNS, runProxy } = await import('./cpu-proxy.mjs')
  return async (entry, candidate) => {
    const warn = console.warn
    // Candidates above the Free value warn, and a cut relation list warns: expected here.
    console.warn = () => {}
    let result
    try {
      result = await runProxy({
        only: entry.cases,
        overrides: entry.overrides(candidate),
        cal,
        firstRuns: FIRST_RUNS,
      })
    } finally {
      console.warn = warn
    }
    const verdict = judge(result.cases, result.classes, cal, SWEEP_MARGIN)
    console.log(`  ${entry.key} = ${candidate}: ${verdict.ok ? 'pass' : 'FAIL'}`)
    for (const line of verdict.lines) console.log(`      ${line}`)
    return verdict
  }
}

/**
 * The values of `keys` (the whole table when null). A key with no passing candidate comes back
 * as `{ value: null, noCandidate: true }`, and the sweep goes on with the next key.
 */
export async function sweep(keys, run) {
  const chosen = []
  for (const entry of SWEEP) {
    if (keys !== null && !keys.includes(entry.key)) continue
    try {
      chosen.push(await chooseValue(entry, run))
    } catch (err) {
      if (String(err.message) === `no candidate for ${entry.key}`) {
        chosen.push({ key: entry.key, value: null, predictedMs: null, noCandidate: true })
        continue
      }
      if (entry.provisional === undefined || !String(err.message).includes('no case or class')) {
        throw err
      }
      chosen.push({
        key: entry.key,
        value: entry.provisional,
        predictedMs: null,
        provisional: true,
      })
    }
  }
  return chosen
}

/** Whether the chosen value of a key is above its current value: a candidate only (see header). */
export function isRaise(current, c) {
  return c.value !== null && current[c.key] !== undefined && c.value > current[c.key]
}

/**
 * `free-limits.json` with the chosen values merged in (`maintenanceBytes` follows the batch). A
 * key with no passing candidate keeps its current value, and so does a key whose chosen value
 * is above it (`isRaise`): the sweep only lowers a limit.
 */
export function mergeLimits(current, chosen) {
  const next = { ...current }
  const found = chosen.filter((c) => c.value !== null && !isRaise(current, c))
  for (const c of found) next[c.key] = c.value
  const batch = found.find((c) => c.key === 'maintenanceBatch')
  if (batch !== undefined) next.maintenanceBytes = BYTES_PER_ENTRY * batch.value
  return next
}

async function main() {
  const { values } = parseArgs({
    options: { write: { type: 'boolean' }, only: { type: 'string', multiple: true } },
  })
  const keys = values.only ?? null
  const unknown = (keys ?? []).filter((k) => !SWEEP.some((e) => e.key === k))
  if (unknown.length > 0) {
    console.error(`unknown limit ${unknown.join(', ')}`)
    process.exitCode = 2
    return
  }
  const cal = JSON.parse(await readFile(resolve(here, 'calibration.json'), 'utf8'))
  const chosen = await sweep(keys, await proxyRunner(cal))
  const current = JSON.parse(await readFile(FREE_LIMITS, 'utf8'))
  console.log(
    `\nFree-profile limits (largest candidate whose cases pass the hard gates, warm JS within ${SWEEP_MARGIN * 100}% of its budget, and a predicted p50 within ${(DESIGN_P50_MS * SWEEP_MARGIN).toFixed(1)} ms):`,
  )
  for (const c of chosen) {
    const value = c.noCandidate ? current[c.key] : c.value
    const note = c.noCandidate
      ? 'no candidate passes: keeps its current value'
      : isRaise(current, c)
        ? `candidate, needs an account run (now ${current[c.key]}; --write keeps it)`
        : c.provisional
          ? 'provisional (no case yet)'
          : c.predictedMs === null
            ? 'no first run: hard gates only'
            : `predicted p50 ${c.predictedMs.toFixed(2)} ms`
    console.log(`  ${c.key.padEnd(18)} ${String(value).padStart(8)}  ${note}`)
  }
  if (values.write === true) {
    await writeFile(FREE_LIMITS, `${JSON.stringify(mergeLimits(current, chosen), null, 2)}\n`)
    console.log(`wrote ${FREE_LIMITS}`)
  }
  const none = chosen.filter((c) => c.noCandidate).map((c) => c.key)
  if (none.length > 0) {
    console.error(`no candidate for ${none.join(', ')}`)
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (err) {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  }
}
