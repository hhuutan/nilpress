import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { EndpointClassId } from '@nilpress/core'
import type { CommandContext, Io } from './cli.ts'
import { loadProject, type Project } from './config.ts'
import { ProjectError, UsageError } from './errors.ts'
import { FREE_SUITE_OPTIONS, freeSuiteCommand } from './free-suite.ts'
import { parseOptions } from './migrate.ts'
import { sendableOrigin } from './origin.ts'
import { hiddenInput, readStdin } from './prompt.ts'
import { newCredential } from './user.ts'

/** The Workers Free plan's CPU limit per invocation, enforced per isolate (about 2,000 ms of overage, then kills). */
export const FREE_CPU_LIMIT_MS = 10
const LOGINS = 5

/**
 * The CLI's copy of the parts of `FREE_CONTRACT` (`@nilpress/core`) the suite checks: the CLI
 * never imports core at run time. A test keeps the copies in step.
 */
export const CONTRACT_LIMITS = {
  cpuLimitMs: FREE_CPU_LIMIT_MS,
  p99TargetMs: 7,
  startupMaxMs: 300,
} as const

/** The CLI's copy of `FREE_D1_DAILY` (`@nilpress/core`): a Free account's D1 rows per day. */
export const FREE_D1_DAILY = {
  rowsRead: 5_000_000,
  rowsWritten: 100_000,
} as const

/** The request endpoint classes of `ENDPOINT_CLASSES` (`@nilpress/core`), in its order. */
export const REQUEST_CLASS_IDS = [
  'page.hit',
  'page.static',
  'page.item',
  'page.list',
  'page.search',
  'page.notFound',
  'crawl.sitemap',
  'crawl.feed',
  'media.serve',
  'api.read',
  'admin.read',
  'admin.dashboard',
  'admin.save',
  'admin.publish',
  'auth.salt',
  'auth.login',
  'auth.reauth',
  'media.ticket',
  'media.put',
  'media.complete',
  'form.submit',
  'form.ticket',
  'form.put',
  'export.page',
  'system.batch',
] as const satisfies readonly EndpointClassId[]

export type RequestClassId = (typeof REQUEST_CLASS_IDS)[number]

/** `BENCH_HEADER` of `@nilpress/core`: the endpoint class of a suite request. */
export const BENCH_HEADER = 'x-nilpress-bench'
/**
 * `BENCH_BYPASS_HEADER` of `@nilpress/core`: with `1`, the bench header and a token holding
 * `settings.manage`, a cacheable class renders past the edge cache.
 */
export const BENCH_BYPASS_HEADER = 'x-nilpress-bench-bypass'
/** The suite's id of one request, so that its tail event can be left out of the stats. */
export const BENCH_ID_HEADER = 'x-nilpress-bench-id'
/** The exception message of an invocation Cloudflare stopped, whatever its outcome. */
const CPU_KILL = 'Worker exceeded CPU time limit.'

/** Nearest-rank percentile of a list (`p` in 0..100). */
export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length))
  return sorted[rank - 1] as number
}

/**
 * The CPU time of one `wrangler tail --format json` event, in ms: the first of `cpuTime`,
 * `CPUTimeMs`, `cpu_time_ms` that is a number (also looked up under `event`). `null` when the
 * event has none.
 */
export function cpuTimeMs(event: Record<string, unknown>): number | null {
  const inner = event.event
  for (const holder of [event, typeof inner === 'object' && inner !== null ? inner : {}]) {
    for (const key of ['cpuTime', 'CPUTimeMs', 'cpu_time_ms']) {
      const value = (holder as Record<string, unknown>)[key]
      if (typeof value === 'number' && Number.isFinite(value)) return value
    }
  }
  return null
}

/** `GET /path` or `POST /api/v1/auth/login`: the kind of request a tail event describes. */
function requestKind(event: Record<string, unknown>): string | null {
  const request = (event.event as { request?: { url?: unknown; method?: unknown } } | undefined)
    ?.request
  if (typeof request?.url !== 'string') return null
  try {
    const url = new URL(request.url)
    const preview = url.searchParams.has('preview') ? ' (preview)' : ''
    return `${typeof request.method === 'string' ? request.method : 'GET'} ${url.pathname}${preview}`
  } catch {
    return null
  }
}

export interface TailReport {
  events: number
  skipped: number
  kinds: {
    kind: string
    count: number
    p50: number
    p95: number
    max: number
    /** How many requests of the kind ended with each `outcome` (`ok`, `exceededCpu`, ...). */
    outcomes: Record<string, number>
  }[]
  /** Every request whose `outcome` is not `ok`, in file order. */
  flagged: { kind: string; cpu: number; outcome: string }[]
}

/** Marks text between JSON values that is not one: skipped a line at a time. */
const NOISE = Symbol('noise')

/**
 * The index just past the JSON object or array that starts at `start` (brackets counted outside
 * strings), or -1 when it never closes.
 */
function valueEnd(text: string, start: number): number {
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') i++
      else if (ch === '"') inString = false
    } else if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/**
 * The JSON values of a stream of concatenated values: `wrangler tail --format json` writes each
 * event as a pretty-printed object over many lines; one value per line works too. Anything that
 * is not an object or array starting there is noise, skipped up to the end of its line (one
 * `NOISE` per skipped line), so an unbalanced brace never swallows the events after it.
 */
function* jsonValues(text: string): Generator<unknown> {
  let i = 0
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i] as string)) i++
    if (i >= text.length) return
    const ch = text[i]
    if (ch === '{' || ch === '[') {
      const end = valueEnd(text, i)
      if (end !== -1) {
        let value: unknown = NOISE
        try {
          value = JSON.parse(text.slice(i, end))
        } catch {}
        if (value !== NOISE) {
          yield value
          i = end
          continue
        }
      }
    }
    yield NOISE
    const newline = text.indexOf('\n', i)
    i = newline === -1 ? text.length : newline + 1
  }
}

/**
 * Groups the CPU times and outcomes of a tail file by request kind. Throws a `ProjectError` for
 * another shape.
 */
export function parseTail(text: string): TailReport {
  const byKind = new Map<string, { cpu: number[]; outcomes: Record<string, number> }>()
  const flagged: TailReport['flagged'] = []
  let events = 0
  let skipped = 0
  const sample: string[] = []
  for (const event of jsonValues(text)) {
    if (typeof event !== 'object' || event === null || Array.isArray(event)) {
      skipped++
      continue
    }
    events++
    const record = event as Record<string, unknown>
    if (sample.length === 0) sample.push(Object.keys(record).join(', '))
    const cpu = cpuTimeMs(record)
    const kind = requestKind(record)
    if (cpu === null || kind === null) {
      skipped++
      continue
    }
    const outcome = typeof record.outcome === 'string' ? record.outcome : 'unknown'
    const group = byKind.get(kind) ?? { cpu: [], outcomes: {} }
    group.cpu.push(cpu)
    group.outcomes[outcome] = (group.outcomes[outcome] ?? 0) + 1
    byKind.set(kind, group)
    if (outcome !== 'ok') flagged.push({ kind, cpu, outcome })
  }
  if (byKind.size === 0) {
    throw new ProjectError(
      events === 0
        ? 'The tail file has no JSON events: record it with wrangler tail --format json > tail.json.'
        : `The tail file has ${events} events but none with a CPU time (cpuTime, CPUTimeMs or cpu_time_ms) and a request URL (event.request.url). The first event has the keys: ${sample[0]}. Update wrangler or report this shape.`,
    )
  }
  const kinds = [...byKind.entries()]
    .map(([kind, { cpu, outcomes }]) => ({
      kind,
      count: cpu.length,
      p50: percentile(cpu, 50),
      p95: percentile(cpu, 95),
      max: Math.max(...cpu),
      outcomes,
    }))
    .sort((a, b) => a.kind.localeCompare(b.kind))
  return { events, skipped, kinds, flagged }
}

/** CPU time of a class: `null` without samples. */
export type Stats = { n: number; p50: number; p90: number; p99: number; max: number } | null

/** The D1 rows the invocations of a class read (`nilpress-rows`): `null` without samples. */
export type RowStats = { n: number; p50: number; max: number } | null

export interface ClassReport {
  /** An endpoint class, `cron.tick:<job>`, or the legacy `GET /path` kind of other traffic. */
  cls: string
  count: number
  /** The events with `n === 1`: an isolate's first marked request (or, for a cron class, run). */
  cold: Stats
  /** The events with `n >= 2`. */
  warm: Stats
  /** The events with `classN === 1`: this class's first run on an isolate, whatever its `n`. */
  first: Stats
  /**
   * The events with `classN >= 2`. A cacheable class's repeats are the suite's cache-bypassed
   * renders (`BENCH_BYPASS_HEADER`), never cache hits.
   */
  repeat: Stats
  /**
   * Every sample of the class but the bypassed ones (`analyzeTail`'s `bypassed`): what visitors
   * pay. The contract judges a request class on its `p90` and its `max`.
   */
  all: Stats
  /** Events with `outcome: "exceededCpu"`. */
  exceeded: number
  /** Events with a `Worker exceeded CPU time limit.` exception, whatever their outcome. */
  killed: number
  /** The D1 rows read by each invocation that logged them. */
  rowsRead: RowStats
}

/** One marked invocation of the tail, in tail order. */
export interface SuiteEvent {
  isolate: string
  /** How many marked requests (or, for a cron run, runs) the isolate had served, this one included. */
  n: number
  /** How many runs of `cls` the isolate had served, this one included. */
  classN: number
  cls: string
  cpuMs: number
  wallMs: number | null
  outcome: string
  /** Left out of the class's stats (see `exclude`). */
  excluded: boolean
  /** A send past the edge cache: in its class's `repeat` only (see `bypassed`). */
  bypassed: boolean
}

export interface SuiteReport {
  classes: ClassReport[]
  /**
   * The `all` samples of every request class, pooled (cron ticks and other traffic are not):
   * the contract judges the run on its `p99`.
   */
  pooled: Stats
  /**
   * How many of the samples of `pooled` are over `p99TargetMs` (7 ms), counted over exactly
   * those samples: the release gate records it (scripts/budgets/calibrate.mjs), and two gates
   * may have at most 10 together.
   */
  pooledOver7: number
  /** Every marked invocation (with an `n` and a `classN`) in tail order, left-out ones included. */
  events: SuiteEvent[]
  /**
   * The D1 rows read and written by every invocation in the tail that logged them, left-out
   * requests included (they count against the account's daily quotas too).
   */
  rows: { invocations: number; read: number; written: number }
  /** Each isolate seen in a marker: its events and Σ max(0, cpuTime − 10 ms). */
  isolates: { isolate: string; events: number; overageMs: number }[]
  /**
   * The bypassed sends (not left out) that no stat judges: each reached an isolate that had not
   * run its class before (`classN` 1, or no `classN`), so it is no repeat (see `analyzeTail`).
   */
  unjudgedBypassed: number
  /** The Worker Startup Time of each deploy. */
  startupMs: number[]
  /** The distinct `version`s of the markers (`nilpress-bench`, `nilpress-cron`), sorted. */
  workerVersions: string[]
  /**
   * The version the deployed Worker runs: the one `workerVersions` holds, `null` when it holds
   * none (markers of an older Worker) or several. Never the CLI's own version.
   */
  nilpressVersion: string | null
  /**
   * What the run measured lighter than the worst case it is meant to (a sitemap chunk short of
   * `limits.sitemapChunk` URLs, a search term with fewer hits than `limits.searchResults`), one
   * line each. No violation, but a gate recorded from the run is incomplete
   * (scripts/budgets/calibrate.mjs). The tail alone knows of none.
   */
  lighter: string[]
  violations: string[]
}

function rowStats(values: number[]): RowStats {
  if (values.length === 0) return null
  return { n: values.length, p50: percentile(values, 50), max: Math.max(...values) }
}

/** The rows of a `nilpress-rows` marker, or null without one (or with a malformed one). */
function rowsOf(marker: Record<string, unknown> | null): { read: number; written: number } | null {
  const read = marker?.rowsRead
  const written = marker?.rowsWritten
  if (typeof read !== 'number' || typeof written !== 'number') return null
  return { read, written }
}

function stats(values: number[]): Stats {
  if (values.length === 0) return null
  return {
    n: values.length,
    p50: percentile(values, 50),
    p90: percentile(values, 90),
    p99: percentile(values, 99),
    max: Math.max(...values),
  }
}

/** The request headers of a tail event (wrangler keeps their names lower-case). */
function requestHeaders(event: Record<string, unknown>): Record<string, unknown> {
  const headers = (event.event as { request?: { headers?: unknown } } | undefined)?.request?.headers
  return typeof headers === 'object' && headers !== null ? (headers as Record<string, unknown>) : {}
}

function headerOf(event: Record<string, unknown>, name: string): string | null {
  for (const [key, value] of Object.entries(requestHeaders(event))) {
    if (key.toLowerCase() === name && typeof value === 'string') return value
  }
  return null
}

/** The JSON object of the first `<prefix> {…}` log line of a tail event, or null. */
function markerOf(event: Record<string, unknown>, prefix: string): Record<string, unknown> | null {
  const logs = Array.isArray(event.logs) ? event.logs : []
  for (const log of logs) {
    const message = (log as { message?: unknown } | null)?.message
    for (const part of Array.isArray(message) ? message : [message]) {
      if (typeof part !== 'string' || !part.startsWith(`${prefix} `)) continue
      try {
        const value: unknown = JSON.parse(part.slice(prefix.length + 1))
        if (typeof value === 'object' && value !== null) return value as Record<string, unknown>
      } catch {}
    }
  }
  return null
}

const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null)

/** True for a scheduled (cron) event. */
const isScheduled = (event: Record<string, unknown>) =>
  typeof (event.event as { cron?: unknown } | undefined)?.cron === 'string'

const wasKilled = (event: Record<string, unknown>) =>
  (Array.isArray(event.exceptions) ? event.exceptions : []).some((e) => {
    const message = (e as { message?: unknown } | null)?.message
    return typeof message === 'string' && message.includes(CPU_KILL)
  })

/** The class of a tail event: the bench header, the bench log, the cron log, else the legacy kind. */
function classOf(
  event: Record<string, unknown>,
  bench: Record<string, unknown> | null,
  cron: Record<string, unknown> | null,
): string | null {
  const fromHeader = headerOf(event, BENCH_HEADER)
  if (fromHeader !== null) return fromHeader
  const fromLog = text(bench?.class)
  if (fromLog !== null) return fromLog
  const job = text(cron?.job)
  if (job !== null) return `cron.tick:${job}`
  if (isScheduled(event)) return 'cron.tick'
  return requestKind(event)
}

/**
 * Groups the CPU times of a `wrangler tail --format json` recording by endpoint class, split
 * into cold (`n === 1`) and warm samples by the `nilpress-bench` / `nilpress-cron` markers, with
 * the D1 rows each class read (`nilpress-rows`), the overage of each isolate and the contract
 * violations. Events whose `x-nilpress-bench-id` is in `exclude` are left out of the class's
 * stats (CPU time and rows read) only: they still count in its `exceeded` and `killed`, in
 * their isolate's overage and in the run's total of D1 rows. Events whose id is in `bypassed`
 * (the suite's sends past the edge cache, which pay for the token no visitor sends) count in
 * their class's `repeat` only (when the isolate had run the class before: one that had not
 * counts nowhere), never in `all`, `cold`, `warm`, `first`, its rows or `pooled`; like a
 * left-out one, they still count in the kills, the overage and the run's rows; one that is no
 * repeat is counted in `unjudgedBypassed`. An event in both sets is left out. `startupMs` is
 * empty: deploys add it.
 */
export function analyzeTail(
  tail: string,
  opts: {
    exclude?: ReadonlySet<string>
    bypassed?: ReadonlySet<string>
    warn?: (message: string) => void
  } = {},
): SuiteReport {
  const byClass = new Map<
    string,
    {
      all: number[]
      cold: number[]
      warm: number[]
      first: number[]
      repeat: number[]
      exceeded: number
      killed: number
      rowsRead: number[]
    }
  >()
  const byIsolate = new Map<string, { events: number; overageMs: number }>()
  const events: SuiteEvent[] = []
  let warnedClassN = false
  let unjudgedBypassed = 0
  const versions = new Set<string>()
  const total = { invocations: 0, read: 0, written: 0 }
  for (const value of jsonValues(tail)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const event = value as Record<string, unknown>
    const rows = rowsOf(markerOf(event, 'nilpress-rows'))
    if (rows !== null) {
      total.invocations++
      total.read += rows.read
      total.written += rows.written
    }
    const cpu = cpuTimeMs(event)
    if (cpu === null) continue
    const id = headerOf(event, BENCH_ID_HEADER)
    const excluded = id !== null && opts.exclude?.has(id) === true
    const bypassed = id !== null && opts.bypassed?.has(id) === true
    const bench = markerOf(event, 'nilpress-bench')
    const cron = markerOf(event, 'nilpress-cron')
    const cls = classOf(event, bench, cron)
    if (cls === null) continue
    const group = byClass.get(cls) ?? {
      all: [],
      cold: [],
      warm: [],
      first: [],
      repeat: [],
      exceeded: 0,
      killed: 0,
      rowsRead: [],
    }
    const marker = bench ?? cron
    const markedVersion = text(marker?.version)
    if (markedVersion !== null) versions.add(markedVersion)
    const classN = marker?.classN
    const repeat = typeof classN === 'number' && classN >= 2
    if (excluded) {
      // Left out of every stat.
    } else if (bypassed) {
      if (repeat) group.repeat.push(cpu)
      else unjudgedBypassed++
    } else {
      group.all.push(cpu)
      if (rows !== null) group.rowsRead.push(rows.read)
      const n = marker?.n
      if (n === 1) group.cold.push(cpu)
      else if (typeof n === 'number' && n >= 2) group.warm.push(cpu)
      if (classN === 1) group.first.push(cpu)
      else if (repeat) group.repeat.push(cpu)
    }
    if (marker !== null && typeof marker.n === 'number') {
      const markedIsolate = text(marker.isolate)
      if (typeof marker.classN === 'number' && markedIsolate !== null) {
        const wall = (event as { wallTime?: unknown }).wallTime
        events.push({
          isolate: markedIsolate,
          n: marker.n,
          classN: marker.classN,
          cls,
          cpuMs: cpu,
          wallMs: typeof wall === 'number' ? wall : null,
          outcome: typeof event.outcome === 'string' ? event.outcome : 'unknown',
          excluded,
          bypassed,
        })
      } else if (marker.classN === undefined && !warnedClassN) {
        warnedClassN = true
        opts.warn?.(
          'A marker without classN (an older Worker): its sample counts in cold/warm only, not in first/repeat.',
        )
      }
    }
    if (event.outcome === 'exceededCpu') group.exceeded++
    if (wasKilled(event)) group.killed++
    byClass.set(cls, group)
    const isolate = text(marker?.isolate)
    if (isolate !== null) {
      const entry = byIsolate.get(isolate) ?? { events: 0, overageMs: 0 }
      entry.events++
      entry.overageMs = round3(entry.overageMs + Math.max(0, cpu - CONTRACT_LIMITS.cpuLimitMs))
      byIsolate.set(isolate, entry)
    }
  }
  const pooled = [...byClass.entries()].flatMap(([cls, g]) =>
    REQUEST_CLASSES.has(cls) ? g.all : [],
  )
  const report: SuiteReport = {
    classes: [...byClass.entries()]
      .map(([cls, g]) => ({
        cls,
        count: g.all.length,
        cold: stats(g.cold),
        warm: stats(g.warm),
        first: stats(g.first),
        repeat: stats(g.repeat),
        all: stats(g.all),
        exceeded: g.exceeded,
        killed: g.killed,
        rowsRead: rowStats(g.rowsRead),
      }))
      .sort((a, b) => a.cls.localeCompare(b.cls)),
    pooled: stats(pooled),
    pooledOver7: pooled.filter((ms) => ms > CONTRACT_LIMITS.p99TargetMs).length,
    events,
    rows: total,
    isolates: [...byIsolate.entries()]
      .map(([isolate, i]) => ({ isolate, ...i }))
      .sort((a, b) => a.isolate.localeCompare(b.isolate)),
    unjudgedBypassed,
    startupMs: [],
    workerVersions: [...versions].sort(),
    nilpressVersion: versions.size === 1 ? ([...versions][0] as string) : null,
    lighter: [],
    violations: [],
  }
  report.violations = contractViolations(report)
  return report
}

const round3 = (n: number) => Math.round(n * 1000) / 1000
/** `7.5`, `12`: a number of ms without trailing zeros. */
const num = (n: number) => String(Math.round(n * 100) / 100)

const REQUEST_CLASSES: ReadonlySet<string> = new Set(REQUEST_CLASS_IDS)
const isCronTick = (cls: string) => cls === 'cron.tick' || cls.startsWith('cron.tick:')
const isContractClass = (cls: string) => REQUEST_CLASSES.has(cls) || isCronTick(cls)

/** The cron ticks a run must measure (RELEASING.md check 1, docs/free-plan.md). */
export const MIN_CRON_TICKS = 3

/**
 * What breaks the Free-plan contract in a report:
 * - per endpoint class (request classes and `cron.tick:<job>`): p90 over 7 ms, max over 10 ms.
 *   Percentiles are nearest-rank and a class has at most about 50 samples, so its p99 is its
 *   max: the p90 is the class's tail at that size;
 * - the pooled samples of every request class (`pooled`, cron ticks aside): p99 over 7 ms;
 * - for any event: `exceededCpu`, or a `Worker exceeded CPU time limit.` exception;
 * - per request class: no sample on a fresh isolate (`n === 1`);
 * - fewer than `MIN_CRON_TICKS` cron ticks (`cron.tick` and `cron.tick:<job>` events);
 * - any isolate with overage, any startup time over 300 ms;
 * - markers that do not name exactly one Worker version (`worker version: <list>`).
 */
export function contractViolations(r: SuiteReport): string[] {
  const out: string[] = []
  const { cpuLimitMs, p99TargetMs, startupMaxMs } = CONTRACT_LIMITS
  for (const c of r.classes) {
    if (isContractClass(c.cls) && c.all !== null) {
      if (c.all.p90 > p99TargetMs)
        out.push(`${c.cls}: p90 ${num(c.all.p90)} ms > ${p99TargetMs} ms`)
      if (c.all.max > cpuLimitMs) out.push(`${c.cls}: max ${num(c.all.max)} ms > ${cpuLimitMs} ms`)
    }
    if (c.exceeded > 0) out.push(`${c.cls}: ${c.exceeded} exceededCpu`)
    // Without exceededCpu events, the kills were silent: waitUntil work after the response.
    if (c.killed > 0)
      out.push(`${c.cls}: ${c.killed} killed${c.exceeded === 0 ? ' (outcome ok)' : ''}`)
    if (REQUEST_CLASSES.has(c.cls) && c.cold === null) out.push(`${c.cls}: no fresh-isolate sample`)
  }
  if (r.pooled !== null && r.pooled.p99 > p99TargetMs) {
    const samples = `${r.pooled.n} request ${r.pooled.n === 1 ? 'sample' : 'samples'}`
    out.push(`pooled: p99 ${num(r.pooled.p99)} ms > ${p99TargetMs} ms over ${samples}`)
  }
  const ticks = r.classes.filter((c) => isCronTick(c.cls)).reduce((n, c) => n + c.count, 0)
  if (ticks < MIN_CRON_TICKS) {
    out.push(
      `cron.tick: ${ticks} ${ticks === 1 ? 'tick' : 'ticks'} measured, at least ${MIN_CRON_TICKS} needed`,
    )
  }
  for (const i of r.isolates) {
    if (i.overageMs > 0) {
      const events = `${i.events} ${i.events === 1 ? 'event' : 'events'}`
      out.push(`isolate ${i.isolate}: ${i.overageMs.toFixed(1)} ms of overage over ${events}`)
    }
  }
  for (const s of r.startupMs) {
    if (s > startupMaxMs) out.push(`startup ${s} ms > ${startupMaxMs} ms`)
  }
  if (r.workerVersions.length !== 1) {
    out.push(
      `worker version: ${r.workerVersions.length === 0 ? 'none recorded' : r.workerVersions.join(', ')}`,
    )
  }
  return out
}

const ms = (n: number) => `${n.toFixed(1)} ms`

/** `exceededCpu=1, ok=9`: outcome counts, sorted by name. */
const outcomeCounts = (o: Record<string, number>) =>
  Object.keys(o)
    .sort()
    .map((k) => `${k}=${o[k]}`)
    .join(', ')

function formatTail(r: TailReport): string {
  const lines = [`CPU time per request kind (${r.events} events, ${r.skipped} skipped):`]
  for (const k of r.kinds) {
    lines.push(
      `  ${k.kind}  n=${k.count}  p50 ${ms(k.p50)}  p95 ${ms(k.p95)}  max ${ms(k.max)}  outcome ${outcomeCounts(k.outcomes)}`,
    )
  }
  const exceeded = r.flagged.filter((f) => f.outcome === 'exceededCpu').length
  if (exceeded > 0) {
    lines.push(
      `${exceeded} ${exceeded === 1 ? 'request' : 'requests'} ended with outcome exceededCpu: Cloudflare stopped ${exceeded === 1 ? 'it' : 'them'} for using too much CPU time.`,
    )
  }
  if (r.flagged.length > 0) {
    lines.push('Requests whose outcome is not ok:')
    for (const f of r.flagged) lines.push(`  ${f.kind}  cpu ${ms(f.cpu)}  outcome ${f.outcome}`)
  }
  lines.push(
    `Note: on the Workers Free plan the ${FREE_CPU_LIMIT_MS} ms CPU limit is enforced per isolate: an isolate may exceed it for about 2000 ms in total, then every invocation on it is stopped at about ${FREE_CPU_LIMIT_MS} ms. A request over ${FREE_CPU_LIMIT_MS} ms with outcome ok still spends that budget.`,
  )
  return `${lines.join('\n')}\n`
}

async function timed(fn: () => Promise<Response>): Promise<{ res: Response; ms: number }> {
  const start = performance.now()
  const res = await fn()
  await res.arrayBuffer()
  return { res, ms: performance.now() - start }
}

const wall = (label: string, v: number[]) =>
  `  ${label}  n=${v.length}  p50 ${ms(percentile(v, 50))}  p95 ${ms(percentile(v, 95))}  (wall time from here, network included)\n`

/**
 * What `--login` sends for `password`, derived in Node (PBKDF2 at 600,000 iterations, as the
 * admin does): `key` for the salt the site stores, and a fresh `next` credential for a password
 * change to the same password.
 */
export async function deriveLoginKeys(
  core: Project['core'],
  password: string,
  salt: string,
): Promise<{ key: string; next: { salt: string; key: string } }> {
  return {
    key: await core.deriveClientKey(password, salt),
    next: await newCredential(core, password),
  }
}

/** The password for `--login`: stdin or one hidden prompt. */
export async function loginPassword(fromStdin: boolean, io: Io): Promise<string> {
  if (fromStdin) return (await readStdin(io.stdin)).replace(/\r?\n$/, '')
  if (!io.stdin.isTTY) {
    throw new ProjectError(
      'Cannot ask for the password: stdin is not a terminal. Pass --password-stdin.',
    )
  }
  return hiddenInput('Password: ', io)
}

/** `path` resolved on `origin`; a usage error if it resolves anywhere else (the token goes along). */
function onOrigin(path: string, origin: string): URL {
  const url = new URL(path, origin)
  if (url.origin !== origin) {
    throw new UsageError(`--path must stay on ${origin}; ${path} resolves to ${url.origin}.`)
  }
  return url
}

/**
 * `fetch` that never follows a redirect: a 307/308 would resend the token or the password to
 * wherever `Location` points. A 3xx is an error naming it.
 */
export async function benchFetch(url: URL, init: RequestInit): Promise<Response> {
  const res = await fetch(url, { ...init, redirect: 'manual' })
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel()
    throw new ProjectError(
      `${init.method ?? 'GET'} ${url.pathname}${url.search} answered ${res.status} with Location ${res.headers.get('location') ?? '(none)'}: bench does not follow redirects. Pass the site's final origin with --url.`,
    )
  }
  return res
}

/**
 * `nilpress bench --remote --url <origin> [--path /] [--runs 50] [--login --email <e>] [--tail-file f]`,
 * `nilpress bench --tail-file f` alone to summarise a recorded tail file, or
 * `nilpress bench --suite free --remote --url <origin> …` (see `free-suite.ts`).
 */
export async function benchCommand({ args, io }: CommandContext): Promise<number> {
  const v = parseOptions(args, {
    remote: { type: 'boolean' },
    url: { type: 'string' },
    path: { type: 'string' },
    runs: { type: 'string' },
    login: { type: 'boolean' },
    email: { type: 'string' },
    'password-stdin': { type: 'boolean' },
    'tail-file': { type: 'string' },
    suite: { type: 'string' },
    ...FREE_SUITE_OPTIONS,
  })
  if (v.suite !== undefined) {
    if (v.suite !== 'free') throw new UsageError(`--suite takes free; got ${v.suite}.`)
    return freeSuiteCommand(v, io)
  }
  const suiteOnly = Object.keys(FREE_SUITE_OPTIONS).filter(
    (name) => v[name as keyof typeof v] !== undefined,
  )
  if (suiteOnly.length > 0) {
    throw new UsageError(`${suiteOnly.map((o) => `--${o}`).join(', ')}: only with --suite free.`)
  }
  const readTail = (file: string) =>
    readFile(resolve(io.cwd, file), 'utf8').catch((err) => {
      throw new ProjectError(`Cannot read ${file}: ${(err as Error).message}`)
    })
  // A recorded tail file alone: summarise it, without requests (nor a token or a site).
  if (v['tail-file'] !== undefined && v.runs === undefined && v.login !== true) {
    io.stdout.write(formatTail(parseTail(await readTail(v['tail-file']))))
    return 0
  }
  if (v.remote !== true) {
    throw new UsageError(
      'bench measures a deployed site: pass --remote (and --url), or only --tail-file to read a recorded tail file.',
    )
  }
  const runs = v.runs === undefined ? 50 : Number(v.runs)
  if (!Number.isInteger(runs) || runs < 1 || runs > 1000) {
    throw new UsageError(`--runs must be a whole number from 1 to 1000; got ${v.runs}.`)
  }
  const path = v.path ?? '/'
  // `//host/x` and `/\\host/x` are URLs of another host: the token would go there.
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) {
    throw new UsageError(`--path must be a path on the site, starting with one /; got ${path}.`)
  }
  if (v.login === true && v.email === undefined) throw new UsageError('--login needs --email.')
  const token = io.env.NILPRESS_TOKEN
  if (!token) {
    throw new ProjectError(
      'NILPRESS_TOKEN is not set: bench needs an API token with update rights on the measured collection (its preview render bypasses the cache).',
    )
  }
  const tail = v['tail-file'] === undefined ? undefined : await readTail(v['tail-file'])

  const project = await loadProject(io.cwd)
  const origin =
    v.url === undefined
      ? sendableOrigin(project.config.site.url, 'config')
      : sendableOrigin(v.url, 'flag')
  const password = v.login === true ? await loginPassword(v['password-stdin'] === true, io) : null

  io.stdout.write(
    `Benchmarking ${origin}${path}?preview=1 (${runs} runs; each is an uncached render).\nTo measure CPU time, run in another terminal before this command:\n  wrangler tail --format json > tail.json\nthen stop it afterwards and run: nilpress bench --tail-file tail.json\n`,
  )

  const times: number[] = []
  const notBypassed = new Set<string>()
  for (let i = 0; i < runs; i++) {
    const target = onOrigin(`${path}${path.includes('?') ? '&' : '?'}preview=1`, origin)
    const { res, ms: t } = await timed(() =>
      benchFetch(target, { headers: { authorization: `Bearer ${token}` } }),
    )
    if (res.status >= 400) {
      throw new ProjectError(
        `${path}?preview=1 answered ${res.status}${res.status === 401 || res.status === 403 ? ' (check the token)' : ''}.`,
      )
    }
    times.push(t)
    const cache = res.headers.get('x-nilpress-cache')
    if (cache !== 'BYPASS') notBypassed.add(cache ?? 'none')
  }
  io.stdout.write(wall('preview render', times))
  if (notBypassed.size > 0) {
    io.stdout.write(
      `  warning: x-nilpress-cache was ${[...notBypassed].join(', ')}, not BYPASS: the renders may have come from the cache.\n`,
    )
  }

  if (password !== null) {
    const email = v.email as string
    const json = { 'content-type': 'application/json', origin }
    const saltReply = await benchFetch(onOrigin('/api/v1/auth/salt', origin), {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ email }),
    })
    const salt = ((await saltReply.json().catch(() => null)) as { salt?: unknown } | null)?.salt
    if (saltReply.status !== 200 || typeof salt !== 'string') {
      throw new ProjectError(`The salt request answered ${saltReply.status}.`)
    }
    const { key, next } = await deriveLoginKeys(project.core, password, salt)
    const logins: number[] = []
    let cookie = ''
    for (let i = 0; i < LOGINS; i++) {
      const { res, ms: t } = await timed(() =>
        benchFetch(onOrigin('/api/v1/auth/login', origin), {
          method: 'POST',
          headers: json,
          body: JSON.stringify({ email, key }),
        }),
      )
      if (res.status !== 200) {
        throw new ProjectError(`Login answered ${res.status}: check the email and the password.`)
      }
      logins.push(t)
      cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ')
    }
    const withSession = { ...json, cookie }
    const change = await timed(() =>
      benchFetch(onOrigin('/api/v1/auth/password', origin), {
        method: 'POST',
        headers: withSession,
        body: JSON.stringify({ currentKey: key, newSalt: next.salt, newKey: next.key }),
      }),
    )
    if (change.res.status !== 204) {
      throw new ProjectError(`Password change answered ${change.res.status}.`)
    }
    const logout = await timed(() =>
      benchFetch(onOrigin('/api/v1/auth/logout', origin), { method: 'POST', headers: withSession }),
    )
    io.stdout.write(wall(`login (key check)`, logins))
    io.stdout.write(`  password change  ${ms(change.ms)}  (wall time)\n`)
    io.stdout.write(`  logout  ${ms(logout.ms)}  (wall time, status ${logout.res.status})\n`)
  }

  if (tail !== undefined) io.stdout.write(formatTail(parseTail(tail)))
  return 0
}
