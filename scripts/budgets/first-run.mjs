#!/usr/bin/env node
/**
 * The first run of a request case: what the case costs the first time it runs on an isolate,
 * after the startup warm-up. The CPU proxy's warm batches (cpu-proxy.mjs) cannot see it: by
 * then every case before has compiled the code they share. This times it in a fresh Node
 * process per run; the sweep's model (model.mjs `predictP50`) reads it.
 *
 *   node scripts/budgets/first-run.mjs --case <id> [--case …] [--runs <n>] [--passes <n>]
 *   node scripts/budgets/first-run.mjs --case <id> --profile <file>
 *   node scripts/budgets/first-run.mjs --startup [--runs <n>] [--passes <n>]
 *
 * Each process:
 * 1. imports a bundle of the starter's Worker (`createWorker`, from source: no build needed)
 *    and awaits its startup warm-up (`warmUpOf`), with the starter's passes (the production
 *    default, `DEFAULT_WARM_UP_PASSES`) or `--passes <n>`. It fails when the warm-up reports an
 *    error, or a step that failed or timed out: a step left running could pollute the measured
 *    request, and a failing one means the warm-up is not the one production runs;
 * 2. seeds the site and prepares the case exactly as cpu-proxy.mjs does (`measureCases`), with
 *    a second copy of the bundle, so none of that work warms the first;
 * 3. times the case's first request on an app of the warmed copy (its `run(0)`, SQLite time
 *    subtracted, as `measure` times each run), raw: no process normalises its own time.
 * `jsFirstMs` is the minimum raw time over `--runs` processes (5 by default, cpu-proxy.mjs
 * `FIRST_RUNS`), the least disturbed run, times one host factor (model.mjs `hostFactor`): the
 * CPU proxy's own, from the reference workload it times for the warm batches, so the first and
 * warm terms share one scale; a run of this script on its own times the reference once, in the
 * parent, before it starts any process. (A factor per process, from a reference timed in that
 * process under the others' load, varied twofold, and the minimum then picked the process whose
 * reference was the most disturbed.) The processes run side by side, on half the cores, so that
 * they disturb each other less; interference from the others can only add time, as with the
 * proxy's least disturbed batch (model.mjs `warmP95`).
 * `startupWarmMs` is the import plus the warm-up (the median raw time over the processes, times
 * the same factor).
 *
 * `--case <id>` takes a case id or an endpoint class, as cpu-proxy.mjs does, and measures each
 * case it names. `--profile <file>` writes a `.cpuprofile` of the first request of one case (one
 * run; the profiler slows it, so its time is not comparable), with what its `run(0)` prepares
 * untimed, as cpu-proxy.mjs's profile has (frames of the seeding copy stay in `seed.mjs`; those
 * of the measured copy map to the sources). `--startup` prints only
 * `startupWarmMs`, the median over `--runs` processes that import and warm up and stop there.
 * `measureFirstRun` is the same for one case, by its id, with the sweep's limit overrides.
 */
import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  bundleMeasureEntry,
  caseProfiler,
  countingFetch,
  ENTRY,
  FIRST_RUNS,
  measureCases,
  median,
  NodeFixedLengthStream,
  REF_EDGE_BATCHES,
  readCalibration,
  referenceClock,
} from './cpu-proxy.mjs'
import { hostFactor } from './model.mjs'

const SCRIPT = fileURLToPath(import.meta.url)
const DEFAULT_RUNS = FIRST_RUNS
/**
 * The processes that run side by side: one per core on half the cores. With one per core but
 * one, the processes disturbed each other and the minimum moved from run to run.
 */
const CONCURRENCY = Math.max(1, Math.floor(availableParallelism() / 2))
/** The line of a process's output that carries its result. */
const RESULT = 'first-run-result '
const KEEP_FILES = process.env.CPU_PROXY_KEEP === '1'

/**
 * The measured copy: the proxy's entry plus the starter's Worker, which starts its warm-up on
 * import. `globalThis.__NILPRESS_FIRST_RUN__.passes`, when set, replaces the starter's passes.
 * Its source differs from the seeding copy's (`ENTRY`), so V8 shares no compiled code between
 * the two.
 */
const workerEntry = () => `${ENTRY}
import { createWorker, warmUpOf } from '@nilpress/core'

export { warmUpOf }

const PASSES = globalThis.__NILPRESS_FIRST_RUN__?.passes
export const worker = createWorker(
  PASSES === undefined
    ? starter
    : { ...starter, performance: { ...starter.performance, warmUp: { passes: PASSES } } },
  { cacheVersion: 'bench' },
)
`

let bundles = null
/** The seeding and the measured bundles, built once per process and removed at its exit. */
function firstRunBundles() {
  bundles ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nilpress-first-run-'))
    if (!KEEP_FILES) process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
    const [seed, measured] = await Promise.all([
      bundleMeasureEntry(join(dir, 'seed.mjs')),
      // With a source map, for `--profile`.
      bundleMeasureEntry(join(dir, 'measured.mjs'), { contents: workerEntry(), sourcemap: true }),
    ])
    return { seed, measured }
  })()
  return bundles
}

let running = 0
const waiting = []
/** Runs `task` when one of the `CONCURRENCY` slots is free. */
async function limited(task) {
  if (running < CONCURRENCY) running++
  else await new Promise((resume) => waiting.push(resume)) // a finishing task hands its slot over
  try {
    return await task()
  } finally {
    const next = waiting.shift()
    if (next === undefined) running--
    else next()
  }
}

/**
 * How long a measuring process may run before it is killed: a process that hangs (a request
 * that never settles, a handle left open) would otherwise hang `pnpm budgets`.
 */
const CHILD_TIMEOUT_MS = 120_000

/** The case a measuring process's `args` name (`--id` or `--case`), or `startup`. */
function caseOf(args) {
  const at = args.findIndex((a) => a === '--id' || a === '--case')
  return at === -1 ? 'startup' : args[at + 1]
}

/**
 * Runs `script` with `args` in a fresh Node process and resolves its result line. A process that
 * fails, prints no result or has not exited after `timeoutMs` (killed with SIGKILL) rejects with
 * an error that names its case.
 * @param {string} script
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number }} [opts]
 */
export function runChild(script, args, opts = {}) {
  const { env = process.env, timeoutMs = CHILD_TIMEOUT_MS } = opts
  return new Promise((done, fail) => {
    execFile(
      process.execPath,
      ['--max-semi-space-size=64', script, ...args],
      { env, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, killSignal: 'SIGKILL' },
      (err, stdout, stderr) => {
        const line = stdout.split('\n').find((l) => l.startsWith(RESULT))
        if (err === null && line !== undefined) return done(JSON.parse(line.slice(RESULT.length)))
        const label = `first-run ${caseOf(args)}`
        if (err?.killed === true && err.signal === 'SIGKILL') {
          return fail(
            new Error(`${label}: killed after ${timeoutMs / 1000} s, the process did not exit`),
          )
        }
        fail(new Error(`${label}: ${stderr.trim() || err?.message || 'no result'}`))
      },
    )
  })
}

/** One fresh process (`child`) with `args`: its result. */
async function runProcess(args) {
  const { seed, measured } = await firstRunBundles()
  // A compile cache would hand the process code compiled by an earlier one.
  const { NODE_COMPILE_CACHE: _, ...env } = process.env
  return limited(() =>
    runChild(SCRIPT, ['--child', '--seed', seed, '--measured', measured, ...args], { env }),
  )
}

/** The arguments every process of `opts` takes. */
const commonArgs = ({ passes, overrides }) => [
  ...(passes === undefined ? [] : ['--passes', String(passes)]),
  ...(overrides === undefined ? [] : ['--overrides', JSON.stringify(overrides)]),
]

/**
 * One case's samples (each process's raw times) normalised by `factor`, the one host factor of
 * the measurement: the least disturbed first run, the median startup, and each first run
 * (`samples`, normalised).
 */
export const firstRunSummary = (samples, factor) => ({
  id: samples[0].id,
  cls: samples[0].cls,
  jsFirstMs: Math.min(...samples.map((s) => s.jsFirstRawMs)) * factor,
  startupWarmMs: median(samples.map((s) => s.startupRawMs)) * factor,
  samples: samples.map((s) => s.jsFirstRawMs * factor),
  hostFactor: factor,
  passes: samples[0].passes,
})

/** The reference batches the parent times for its host factor (as many as the proxy's edges). */
const PARENT_REF_BATCHES = 2 * REF_EDGE_BATCHES

let parentFactor = null
/**
 * The host factor of a measurement that the CPU proxy does not drive: the reference workload,
 * timed once in this process (before any measuring process starts) with the proxy's estimator.
 */
export function parentHostFactor() {
  parentFactor ??= (async () => {
    const reference = referenceClock()
    for (let b = 0; b < PARENT_REF_BATCHES; b++) reference.batch()
    return hostFactor(await readCalibration(), reference.ms())
  })()
  return parentFactor
}

/**
 * The first run of the request case `caseId` (its id), in `runs` fresh processes: the minimum
 * `jsFirstMs` (the least disturbed run) and the median `startupWarmMs`, normalised by
 * `hostFactor` (the CPU proxy's; by default `parentHostFactor`), with each sample (`samples`)
 * and the warm-up's passes. The case runs on apps of its own, so its
 * first run also pays the app's one-time setup: as on the real account, where each round's
 * focus class is the first request on a fresh isolate, the worst case. `overrides` are the proxy's (cpu-proxy.mjs `ENTRY`: `limits`,
 * `listPerPage`), so the sweep measures each candidate with its own first run. With `profile`,
 * the first process writes a CPU profile of the request to that path.
 * @param {string} caseId
 * @param {{ runs?: number, profile?: string | null, overrides?: object, passes?: number,
 *   hostFactor?: number }} [opts]
 * @returns {Promise<{ id: string, cls: string, jsFirstMs: number, startupWarmMs: number,
 *   samples: number[], hostFactor: number, passes: number }>}
 */
export async function measureFirstRun(caseId, opts = {}) {
  const { runs = DEFAULT_RUNS, profile = null } = opts
  const factor = opts.hostFactor ?? (await parentHostFactor())
  const samples = await Promise.all(
    Array.from({ length: runs }, (_, i) =>
      runProcess([
        '--id',
        caseId,
        ...commonArgs(opts),
        ...(profile !== null && i === 0 ? ['--profile', resolve(profile)] : []),
      ]),
    ),
  )
  return firstRunSummary(samples, factor)
}

/**
 * The startup with the warm-up, `startupWarmMs`: the import of the Worker and its warm-up, in
 * fresh processes that stop there (the median of `runs`), normalised by `parentHostFactor`.
 * @param {{ runs?: number, passes?: number }} [opts]
 */
export async function measureStartupWarm(opts = {}) {
  const { runs = DEFAULT_RUNS } = opts
  const factor = await parentHostFactor()
  const samples = await Promise.all(
    Array.from({ length: runs }, () => runProcess(['--startup', ...commonArgs(opts)])),
  )
  return median(samples.map((s) => s.startupRawMs)) * factor
}

/**
 * What is wrong with a warm-up report (`warmUpOf`): none, an error that stopped it, or a step
 * that failed or was left behind unsettled.
 * @param {import('../../packages/core/src/index.ts').WarmUpReport | null} report
 * @returns {string[]}
 */
export function warmUpProblems(report) {
  if (report === null) return ['the Worker started no warm-up (performance.warmUp is false)']
  const problems = report.error === undefined ? [] : [`the warm-up stopped: ${report.error}`]
  for (const s of report.steps) {
    const step = `${s.method} ${s.path} (${s.cls}, pass ${s.pass})`
    if (s.timedOut === true) problems.push(`${step} timed out`)
    if (s.error !== undefined) problems.push(`${step} failed: ${s.error}`)
  }
  return problems
}

/** One measuring process (see the header). Prints its result on a line of its own. */
async function child(values) {
  globalThis.__NILPRESS_PROXY__ = values.overrides === undefined ? {} : JSON.parse(values.overrides)
  if (values.passes !== undefined) {
    globalThis.__NILPRESS_FIRST_RUN__ = { passes: Number(values.passes) }
  }
  const net = countingFetch()
  globalThis.fetch = net.fetch
  if (!('FixedLengthStream' in globalThis)) globalThis.FixedLengthStream = NodeFixedLengthStream

  const t0 = performance.now()
  const measured = await import(pathToFileURL(values.measured).href)
  const warmUp = await measured.warmUpOf(measured.worker)
  const startupMs = performance.now() - t0
  const problems = warmUpProblems(warmUp)
  if (problems.length > 0)
    throw new Error(`the startup warm-up failed:\n  ${problems.join('\n  ')}`)

  let first = null
  if (values.startup !== true) {
    const seed = await import(pathToFileURL(values.seed).href)
    const name = values.id ?? values.case
    const profiler = values.profile === undefined ? null : caseProfiler(values.measured)
    const { results, matched } = await measureCases(seed, net, {
      only: [name],
      profiler,
      first: { module: measured, exact: values.id !== undefined },
    })
    if (matched.length === 0)
      throw new Error(`no case ${values.id === undefined ? 'or class ' : ''}${name}`)
    if (profiler !== null) await profiler.save(values.profile)
    first = { ...results[0], matched }
  }

  // Raw times: the parent normalises every process by one host factor (see the header).
  const result = {
    passes: warmUp.passes,
    startupRawMs: startupMs,
    ...(first === null
      ? {}
      : { id: first.id, cls: first.cls, matched: first.matched, jsFirstRawMs: first.jsFirstMs }),
  }
  process.stdout.write(`${RESULT}${JSON.stringify(result)}\n`)
}

const fmt = (n) => n.toFixed(2).padStart(7)

async function main() {
  const { values } = parseArgs({
    options: {
      case: { type: 'string', multiple: true },
      profile: { type: 'string' },
      startup: { type: 'boolean' },
      passes: { type: 'string' },
      runs: { type: 'string' },
      // A measuring process (`runProcess`).
      child: { type: 'boolean' },
      id: { type: 'string' },
      seed: { type: 'string' },
      measured: { type: 'string' },
      overrides: { type: 'string' },
    },
  })
  if (values.child === true) return child({ ...values, case: values.case?.[0] })

  const runs = values.runs === undefined ? DEFAULT_RUNS : Number(values.runs)
  const passes = values.passes === undefined ? undefined : Number(values.passes)
  const names = values.case ?? []
  const usage =
    'usage: node scripts/budgets/first-run.mjs --case <id> [--case …] [--runs <n>] [--passes <n>] [--profile <file>]\n' +
    '       node scripts/budgets/first-run.mjs --startup [--runs <n>] [--passes <n>]'
  if (
    !(Number.isInteger(runs) && runs >= 1) ||
    (values.startup === true) === names.length > 0 ||
    (values.profile !== undefined && names.length !== 1)
  ) {
    console.error(usage)
    process.exitCode = 2
    return
  }
  if (values.startup === true) {
    console.log((await measureStartupWarm({ runs, passes })).toFixed(1))
    return
  }

  // The reference first, before any measuring process loads the host.
  const factor = await parentHostFactor()
  // The first process of each name tells which cases it names (an id, or a class's cases).
  const profile = values.profile ?? null
  const probes = await Promise.all(
    names.map((name) =>
      runProcess([
        '--case',
        name,
        ...commonArgs({ passes }),
        ...(profile === null ? [] : ['--profile', resolve(profile)]),
      ]),
    ),
  )
  if (profile !== null && probes[0].matched.length > 1) {
    throw new Error(`--profile: ${names[0]} names ${probes[0].matched.join(', ')}: name one case`)
  }
  const more = profile === null ? runs - 1 : 0
  const ids = [...new Set(probes.flatMap((p) => p.matched))]
  const measured = await Promise.all(
    ids.map(async (id) => {
      const probe = probes.find((p) => p.id === id)
      const extra = probe === undefined ? more + 1 : more
      const rest = await Promise.all(
        Array.from({ length: extra }, () => runProcess(['--id', id, ...commonArgs({ passes })])),
      )
      return firstRunSummary(probe === undefined ? rest : [probe, ...rest], factor)
    }),
  )

  const width = Math.max(4, ...measured.map((r) => r.id.length))
  const clsWidth = Math.max(5, ...measured.map((r) => r.cls.length))
  console.log(
    `first run of each case in a fresh process after the startup warm-up (${measured[0].passes} ${measured[0].passes === 1 ? 'pass' : 'passes'}): least disturbed of ${profile === null ? runs : 1}, SQLite time subtracted, host-normalised`,
  )
  console.log(`${'case'.padEnd(width)}  ${'class'.padEnd(clsWidth)}    first  startup  (runs)`)
  for (const r of measured) {
    console.log(
      `${r.id.padEnd(width)}  ${r.cls.padEnd(clsWidth)}  ${fmt(r.jsFirstMs)}  ${fmt(r.startupWarmMs)}  (${r.samples.map((ms) => ms.toFixed(2)).join(', ')})`,
    )
  }
  if (profile !== null) {
    console.log(`profile: ${resolve(profile)} (the time above includes the profiler's overhead)`)
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === SCRIPT) {
  try {
    await main()
  } catch (err) {
    // A measuring process shows where it failed; the command line only what.
    const child = process.argv.includes('--child')
    console.error(err instanceof Error ? (child ? err.stack : err.message) : err)
    process.exitCode = 1
  }
}
