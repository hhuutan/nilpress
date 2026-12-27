#!/usr/bin/env node
/**
 * The CPU proxy: the Workers Free contract checked in CI, one case per endpoint class. The
 * starter site runs under Node with a `node:sqlite`-backed D1 shim, a counting R2 fake and a
 * counting `fetch` stub. A PROXY: a warm V8 on this machine, the time spent inside SQLite
 * subtracted, normalised to the reference host's speed (model.mjs, calibration.json).
 * Authoritative numbers come from `nilpress bench --suite free` on a real Free account, which
 * `calibrate.mjs` fits the sweep's model to.
 *
 *   node scripts/budgets/cpu-proxy.mjs      (after `nilpress build` of the starter)
 *   node scripts/budgets/cpu-proxy.mjs --case page.list [--case …] [--profile]
 *
 * Bundles a measurement entry with esbuild (no externals: the starter config, the theme, the
 * plugins and core in one file), imports it, seeds 200 projects and 5,000 indexed paths, then
 * times each case: a full garbage collection (what the seed and earlier cases left is not
 * charged to it), 50 warm-up runs, then 7 batches of 100 measured runs. Its warm JS time is the
 * minimum of the 7 batch p95s (model.mjs `warmP95`, the least disturbed batch: interference
 * only adds time, so noise on a shared runner does not fail a case near a budget); the table
 * shows the range of the batch p95s and their median, for diagnosis. A request case is one
 * `app.request` with a collecting execution context: the body is read as bytes, as the runtime
 * sends it, and every `waitUntil` promise settled before the clock stops; the body is decoded
 * only for a check, after it. Its D1, R2 and fetch calls are those of its heaviest run.
 *
 * The gate does not depend on the host's speed: the run also times the fixed reference workload
 * (reference.mjs) the same way, in batches of 300 runs (4 before the cases, one after each case
 * and 4 after them all), and its warm p95 is the minimum of all those batch p95s (the same estimator). Each case's JS
 * time is scaled by calibration.json `referenceMs` / that time (model.mjs `hostFactor`) before
 * the gate, and so is the startup time; the table prints both the measured (`raw`) and the
 * normalised times, and its header the host factor. This normalises a slower CPU, not a host
 * that takes the core away mid-run: a time slice given to another process lands whole in a p95.
 *
 * `--case <id>` measures only the cases with that id or class (`page.item` names both item
 * cases, `page.item (worst)` one), and skips the startup. `--profile` records a V8 CPU profile of the measured runs of those cases
 * into `cpu-proxy.cpuprofile` in the working directory, the format `node --cpu-prof` writes,
 * with positions mapped back to the source files; `profile-top.mjs` lists its hottest
 * functions. The profiler slows the runs, so the times printed with it are not gated.
 *
 * After the warm batches of every case, each request case's first run is timed in fresh
 * processes (first-run.mjs: its first request after the startup warm-up, the least disturbed of
 * 5), side by side; the table shows it as `first`, and the model's p50 for it (model.mjs
 * `predictP50`, the sweep's design figure; not gated). Not with `--profile`.
 *
 * The hard gates (model.mjs `gate`), with no exemption: warm JS p95 within 1.5 ms, binding calls
 * within the class caps. The startup case bundles the starter's Worker entry for Node and imports
 * it in 3 fresh processes: median × calibration.json `startupFactor` within 300 ms. A full run
 * (no `--case`) then checks for regressions against the base commit (regression.mjs): its proxy
 * bundle, built from `git archive`, measured with these cases side by side with head's. The base
 * is `BUDGETS_BASE`, else the merge base of HEAD and origin/develop, else develop; without one,
 * the check is skipped and says why. Any failing gate or regression fails the run.
 */
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { Session } from 'node:inspector/promises'
import { SourceMap } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { measureStartupMs } from '../../packages/cli/src/build.ts'
import { workerEntrySource } from '../../packages/cli/src/entry-template.ts'
import { createD1 } from './d1-shim.mjs'
import {
  budgetProblems,
  gate,
  hostFactor,
  medianBatchP95,
  normalise,
  p95,
  predictP50,
  warmP95,
} from './model.mjs'
import { referenceWorkload } from './reference.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const starter = join(root, 'examples/starter')

/** The warm-up runs of a case, untimed. */
export const WARMUP = 50
const BATCHES = 7
/** The runs of one measured batch of a case. */
export const BATCH_RUNS = 100
const STARTUP_RUNS = 3
/** The reference workload's batches before the cases and after them (one more after each case). */
export const REF_EDGE_BATCHES = 4
/** The reference runs before its first batch, untimed (about 150 ms here). */
const REF_WARMUP = 500
/** The runs of one reference batch: 3 × a case's, so one GC or interrupt moves its p95 less. */
const REF_BATCH_RUNS = 300
/** The reference runs before each of its batches, untimed: the case before it left the caches cold. */
const REF_REWARM = 10
const PROJECTS = 200
/**
 * The worst-case item page: `limits.relationsPerPage` related projects (each with a cover of
 * its own, so the media resolver dedupes nothing) and gallery images.
 */
const WORST_GALLERY = 12
/** The worst-case item's rich text body in each locale, in bytes of JSON (within the limit). */
const WORST_BODY_BYTES = 50_000
const INDEXED_PATHS = 5000
const SITE = 'https://www.example.com'
/** The scheduled time of the cron cases: 03:00 UTC, when the audit prune is due. */
const CRON_AT = '2026-11-28T03:00:00.000Z'
const KEEP_FILES = process.env.CPU_PROXY_KEEP === '1'
/** A full garbage collection (`--expose-gc` turned on for a new context, without a flag). */
export const collectGarbage = (() => {
  setFlagsFromString('--expose-gc')
  return runInNewContext('gc')
})()
const PROFILE_FILE = 'cpu-proxy.cpuprofile'
/** The profiler's sampling interval, in µs (`node --cpu-prof` samples every 1,000). */
const PROFILE_INTERVAL_US = 100

/**
 * First runs of each request case (first-run.mjs) in `pnpm budgets`, the calibration and the
 * sweep: the minimum of this many fresh processes.
 */
export const FIRST_RUNS = 5

/** The measurement entry: everything that needs the starter and core, bundled as one module. */
export const ENTRY = `
import {
  allTablesFor, createApp, createScheduledHandler, ddlFor, ENDPOINT_CLASSES, FREE_CONTRACT,
  MediaStore, resolveConfig, RoleStore,
} from '@nilpress/core'
import starterConfig from './nilpress.config'

export { ENDPOINT_CLASSES, FREE_CONTRACT }

/**
 * The starter with the sweep's overrides (\`globalThis.__NILPRESS_PROXY__\`, set by runProxy):
 * \`limits\`, and \`listPerPage\`, the items per page of the project list.
 */
const OVERRIDES = globalThis.__NILPRESS_PROXY__ ?? {}
const starter = {
  ...starterConfig,
  ...(OVERRIDES.limits === undefined ? {} : { limits: OVERRIDES.limits }),
  ...(OVERRIDES.listPerPage === undefined
    ? {}
    : {
        theme: {
          ...starterConfig.theme,
          routes: {
            ...starterConfig.theme.routes,
            'projects:list': {
              ...starterConfig.theme.routes['projects:list'],
              perPage: OVERRIDES.listPerPage,
            },
          },
        },
      }),
}

const FIVE = { default: 'en', available: ['en', 'vi', 'fr', 'de', 'es'] }
const OWNER = { kind: 'user', id: 'bench-owner', permissions: new Set(['*']) }

const EXTRA = ['fr', 'de', 'es']
/** \`{ en, vi }\` paths plus one for each extra locale: the English path under \`/<locale>\`. */
const withExtra = (paths) => {
  if (typeof paths === 'string') return paths
  const out = { ...paths }
  for (const l of EXTRA) out[l] = paths.en === '/' ? '/' + l : '/' + l + paths.en
  return out
}

/** The starter with five locales: every route gets a path in each new one. */
function fiveLocales() {
  return {
    ...starter,
    locales: FIVE,
    theme: {
      ...starter.theme,
      routes: Object.fromEntries(
        Object.entries(starter.theme.routes).map(([key, route]) => [
          key,
          route.path === undefined ? route : { ...route, path: withExtra(route.path) },
        ]),
      ),
    },
    collections: starter.collections.map((c) =>
      c.routes === undefined
        ? c
        : {
            ...c,
            routes: {
              ...(c.routes.list === undefined ? {} : { list: withExtra(c.routes.list) }),
              ...(c.routes.item === undefined ? {} : { item: withExtra(c.routes.item) }),
            },
          },
    ),
  }
}

/** The starter with photos of up to 10 MB (two of them, within the 25 MB budget). */
function largePhotos() {
  return {
    ...starter,
    forms: starter.forms.map((f) =>
      f.name !== 'quote-request'
        ? f
        : {
            ...f,
            fields: { ...f.fields, photos: { ...f.fields.photos, max: 2, maxBytes: 10 * 1024 * 1024 } },
          },
    ),
  }
}

/**
 * variant: 'starter' | 'five' | 'largePhotos'; asOwner: every request is signed in as the
 * owner. Purges go through the Cloudflare client of NILPRESS_PURGE_TOKEN, so through the
 * counting fetch.
 */
export function makeApp(variant, { cache, asOwner }) {
  const input =
    variant === 'five' ? fiveLocales() : variant === 'largePhotos' ? largePhotos() : starter
  return createApp(input, {
    cache,
    cacheVersion: 'bench',
    ...(asOwner ? { resolvePrincipal: async () => OWNER } : {}),
  })
}

/** The starter's scheduled handler, its jobs chosen by \`now\`. */
export function makeScheduled(now) {
  return createScheduledHandler(starter, { now })
}

export function schemaStatements() {
  return allTablesFor(resolveConfig(starter)).flatMap(ddlFor)
}

/** Seeds the built-in roles (owner, admin, editor, viewer). */
export function seedRoles(db, now) {
  return new RoleStore(db, now).seedBuiltins()
}

export function mediaStore(db, bucket, now) {
  return new MediaStore(db, bucket, resolveConfig(starter), now)
}

export const limits = resolveConfig(starter).limits
`

/**
 * Bundles `contents` (resolved from `resolveDir`) into `outfile` as one ES module for Node, from
 * the working directory `workingDir`. With `quiet`, a failing build only throws: its error is not
 * also printed.
 */
async function bundleForNode(
  contents,
  resolveDir,
  sourcefile,
  outfile,
  { sourcemap = false, workingDir = starter, quiet = false } = {},
) {
  await build({
    stdin: { contents, resolveDir, sourcefile, loader: 'ts' },
    absWorkingDir: workingDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    jsx: 'automatic',
    jsxImportSource: 'hono/jsx',
    external: ['node:*'],
    outfile,
    sourcemap,
    logLevel: quiet ? 'silent' : 'error',
    // Some dependencies use require() of Node built-ins from ESM output.
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
  })
  return outfile
}

/**
 * Bundles a measurement entry (`ENTRY`, or `contents` that build on it) into `outfile`, with a
 * source map for the profiler when `sourcemap`. `starterDir` is the starter it builds: this
 * checkout's, or a base commit's tree (regression.mjs, `quiet`: it reports a failing build itself).
 */
export const bundleMeasureEntry = (
  outfile,
  { contents = ENTRY, sourcemap = false, starterDir = starter, quiet = false } = {},
) =>
  bundleForNode(contents, starterDir, 'measure-entry.ts', outfile, {
    sourcemap,
    workingDir: starterDir,
    quiet,
  })

/** Whether `hostname` (a URL's) is this machine. */
const isLocalHost = (hostname) =>
  hostname === 'localhost' ||
  hostname.endsWith('.localhost') ||
  hostname === '[::1]' ||
  /^127\.\d+\.\d+\.\d+$/.test(hostname)

/**
 * `fetch` restricted to this machine: a request to any other host rejects, and is recorded in
 * `blocked`. What a measuring process leaves as its global `fetch` once a measurement ends: the
 * starter's env holds a purge token and a zone id, and work a request left running in the
 * background (a purge after a publish of the seed, which runs without an execution context) can
 * outlive the measurement, above all one that failed mid-seed. It must never reach the real API.
 * @param {typeof fetch} fetch
 * @returns {typeof fetch & { offline: true, blocked: string[] }}
 */
export function offlineFetch(fetch) {
  if (fetch?.offline === true) return fetch
  const guarded = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (!isLocalHost(url.hostname)) {
      guarded.blocked.push(url.href)
      throw new Error(
        `a measuring process may not reach ${url.host}: this request came after its measurement ended`,
      )
    }
    return fetch(input, init)
  }
  guarded.offline = true
  guarded.blocked = []
  return guarded
}

/**
 * Installs the counting `fetch` stub of a measurement (`countingFetch`) as the global `fetch`.
 * `restore()` never puts back a `fetch` that can reach the network: it installs `offlineFetch`
 * of the one it replaced.
 */
export function installCountingFetch() {
  const before = globalThis.fetch
  const net = countingFetch()
  globalThis.fetch = net.fetch
  return {
    net,
    restore: () => {
      globalThis.fetch = offlineFetch(before)
    },
  }
}

/** A Cache that never holds anything: every request is a miss. */
const noCache = {
  match: async () => undefined,
  put: async () => {},
  delete: async () => false,
}

/** An in-memory Cache keyed by URL, for the cache-hit case. */
function memoryCache() {
  const store = new Map()
  return {
    match: async (req) => {
      const hit = store.get(typeof req === 'string' ? req : req.url)
      return hit === undefined
        ? undefined
        : new Response(hit.body.slice(0), {
            status: hit.status,
            headers: hit.headers,
          })
    },
    put: async (req, res) => {
      store.set(typeof req === 'string' ? req : req.url, {
        status: res.status,
        headers: [...res.headers],
        body: await res.arrayBuffer(),
      })
    },
    delete: async (req) => store.delete(typeof req === 'string' ? req : req.url),
  }
}

/**
 * The chunks of an R2 `put` value. A stream is read to its end, its chunks kept as they come
 * (no copy): R2 consumes a streamed body natively, so the proxy charges no JS per byte for it.
 */
async function chunksOf(value) {
  if (typeof value === 'string') return [new TextEncoder().encode(value)]
  if (value instanceof Uint8Array) return [value.slice()]
  if (value instanceof ArrayBuffer) return [new Uint8Array(value.slice(0))]
  if (ArrayBuffer.isView(value)) return [new Uint8Array(value.buffer.slice(0))]
  const chunks = []
  const reader = value.getReader()
  for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value)
  return chunks
}

/** The bytes of stored chunks, in one array. */
function joined(chunks) {
  if (chunks.length === 1) return chunks[0].slice()
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

/**
 * Node has no \`FixedLengthStream\`: a pass-through that fails as workerd's does when it sees
 * fewer or more bytes than expected. Its chunks pass through JS here, where workerd pipes them
 * natively; the measured bodies come in two chunks, so that cost stays small.
 */
export class NodeFixedLengthStream extends TransformStream {
  constructor(expected) {
    let seen = 0
    super({
      transform(chunk, controller) {
        seen += chunk.byteLength
        if (seen > expected) {
          throw new TypeError('Attempt to write too many bytes through a FixedLengthStream.')
        }
        controller.enqueue(chunk)
      },
      flush() {
        if (seen !== expected) {
          throw new TypeError('FixedLengthStream did not see all expected bytes before close().')
        }
      },
    })
  }
}

/** An R2 stand-in that keeps objects in a Map and counts the calls made to it. */
function countingBucket() {
  const objects = new Map()
  let calls = 0
  const head = (key, o) => ({
    key,
    size: o.size,
    etag: key,
    httpEtag: `"${key}"`,
    httpMetadata: o.httpMetadata,
    customMetadata: o.customMetadata,
    uploaded: o.uploaded,
    writeHttpMetadata: (headers) => {
      if (o.httpMetadata.contentType !== undefined) {
        headers.set('content-type', o.httpMetadata.contentType)
      }
      if (o.httpMetadata.cacheControl !== undefined) {
        headers.set('cache-control', o.httpMetadata.cacheControl)
      }
    },
  })
  const bucket = {
    put: async (key, value, opts = {}) => {
      calls++
      const chunks = await chunksOf(value)
      const o = {
        chunks,
        size: chunks.reduce((n, c) => n + c.byteLength, 0),
        httpMetadata: opts.httpMetadata ?? {},
        customMetadata: opts.customMetadata ?? {},
        uploaded: new Date(),
      }
      objects.set(key, o)
      return head(key, o)
    },
    get: async (key) => {
      calls++
      const o = objects.get(key)
      return o === undefined ? null : { ...head(key, o), body: joined(o.chunks) }
    },
    head: async (key) => {
      calls++
      const o = objects.get(key)
      return o === undefined ? null : head(key, o)
    },
    delete: async (keys) => {
      calls++
      for (const k of [keys].flat()) objects.delete(k)
    },
    list: async (opts = {}) => {
      calls++
      const prefix = opts.prefix ?? ''
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix))
      return {
        objects: keys.map((k) => head(k, objects.get(k))),
        truncated: false,
      }
    },
  }
  return {
    bucket,
    keys: () => [...objects.keys()],
    calls: () => calls,
    resetCalls: () => {
      calls = 0
    },
  }
}

/**
 * A `fetch` stand-in that counts its calls: Turnstile's siteverify, the Cloudflare API and any
 * other service (Telegram, IndexNow) succeed.
 */
export function countingFetch() {
  let calls = 0
  return {
    fetch: async (input) => {
      calls++
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.hostname === 'challenges.cloudflare.com') return Response.json({ success: true })
      if (url.hostname === 'api.cloudflare.com') return Response.json({ success: true, result: {} })
      return Response.json({ ok: true })
    },
    calls: () => calls,
    resetCalls: () => {
      calls = 0
    },
  }
}

/** An execution context that collects `waitUntil` promises, to settle in the timed window. */
function collectingCtx() {
  const pending = []
  return {
    waitUntil: (promise) => {
      pending.push(promise)
    },
    passThroughOnException: () => {},
    props: {},
    /** Waits for every collected promise (and those they add); rethrows the first failure. */
    settle: async () => {
      while (pending.length > 0) {
        for (const r of await Promise.allSettled(pending.splice(0))) {
          if (r.status === 'rejected') throw r.reason
        }
      }
    },
  }
}

const statements = (d1) => d1.reduce((sum, c) => sum + c.statements, 0)
/** True when run `a` made more binding calls than `b` (more D1 statements on a tie). */
const heavier = (a, b) => {
  const calls = (r) => r.d1.length + r.r2 + r.fetch
  return calls(a) > calls(b) || (calls(a) === calls(b) && statements(a.d1) > statements(b.d1))
}

const paragraph = (text) => ({
  doc: {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  },
})
/** A rich text body of the most 200-character paragraphs that fit in `bytes` bytes of JSON. */
function longBody(bytes, seed) {
  const sentence = `Paragraph ${seed} of the kitchen story: oak cabinets, quartz worktops and a deep sink. `
  const block = {
    type: 'paragraph',
    content: [{ type: 'text', text: sentence.repeat(3).slice(0, 200) }],
  }
  const wrapper = JSON.stringify({ doc: { type: 'doc', content: [] } }).length
  const each = JSON.stringify(block).length + 1
  const content = Array.from({ length: Math.floor((bytes - wrapper) / each) }, () => block)
  return { doc: { type: 'doc', content } }
}

/**
 * A rich text body of about `bytes` bytes of JSON, as an editor writes one: headings, paragraphs
 * with bold, italic and linked runs, lists and an inline image every 12 blocks (from `images`).
 */
function richBody(bytes, seed, images) {
  const text = (s) => ({ type: 'text', text: s })
  const content = []
  let size = 0
  for (let n = 0; size < bytes; n++) {
    let block
    if (n % 12 === 11) block = { type: 'image', mediaId: images[n % images.length], alt: '' }
    else if (n % 6 === 0)
      block = {
        type: 'heading',
        level: 2,
        content: [text(`Stage ${n / 6 + 1}: ${seed}`)],
      }
    else if (n % 6 === 3) {
      block = {
        type: 'list',
        ordered: false,
        items: ['Oak cabinets & handles', 'Quartz worktop <20 mm>', 'A "deep" sink'].map((s) => [
          { type: 'paragraph', content: [text(s)] },
        ]),
      }
    } else {
      block = {
        type: 'paragraph',
        content: [
          text(`Paragraph ${n} of the ${seed} story: we removed the old units and `),
          { type: 'text', text: 'rebuilt the walls', marks: ['bold'] },
          text(', fitted new oak cabinets with soft-close hinges, and laid a '),
          { type: 'text', text: 'quartz worktop', marks: ['italic'] },
          text(' over a deep ceramic sink. See '),
          { type: 'text', text: 'our process', href: '/services' },
          text(' for the steps & timings.'),
        ],
      }
    }
    content.push(block)
    size += JSON.stringify(block).length + 1
  }
  return { doc: { type: 'doc', content } }
}

/**
 * @typedef {{ id: string, cls: string, kind: 'request' | 'cron', jsWarmP95: number,
 *   batchP95s: number[], medianP95: number, d1: { statements: number }[], r2: number, fetch: number,
 *   jsFirstMs?: number, startupWarmMs?: number }} ProxyResult
 * `cls` is an endpoint class id, or `cron.tick:<job>` for a cron job (the suite's class name).
 * A request case's `jsFirstMs` and `startupWarmMs` come from first-run.mjs (host-normalised).
 */

/**
 * A V8 CPU profiler over the measured runs of the selected cases: started at the first measured
 * batch, stopped by `save`.
 */
export function caseProfiler(bundle) {
  const session = new Session()
  let started = false
  return {
    start: async () => {
      if (started) return
      started = true
      session.connect()
      await session.post('Profiler.enable')
      await session.post('Profiler.setSamplingInterval', {
        interval: PROFILE_INTERVAL_US,
      })
      await session.post('Profiler.start')
    },
    /** Writes the profile to `file`, its bundle positions mapped back to the source files. */
    save: async (file) => {
      if (!started) throw new Error('--profile: no case was measured')
      const { profile } = await session.post('Profiler.stop')
      session.disconnect()
      await mapToSources(profile, bundle)
      await writeFile(file, JSON.stringify(profile))
    },
  }
}

/** Rewrites the call frames of `profile` in `bundle` to their source file, line and column. */
async function mapToSources(profile, bundle) {
  const map = new SourceMap(JSON.parse(await readFile(`${bundle}.map`, 'utf8')))
  const url = pathToFileURL(bundle).href
  for (const { callFrame } of profile.nodes) {
    if (callFrame.url !== url) continue
    const entry = map.findEntry(callFrame.lineNumber, callFrame.columnNumber)
    if (entry.originalSource === undefined) continue
    const source = entry.originalSource.startsWith('file://')
      ? entry.originalSource
      : pathToFileURL(resolve(dirname(bundle), entry.originalSource)).href
    callFrame.url = source
    callFrame.lineNumber = entry.originalLine
    callFrame.columnNumber = entry.originalColumn
  }
}

/**
 * The host's speed: the reference workload timed like a case (a full garbage collection, the
 * warm-up, batches of `BATCH_RUNS` runs), one batch per `batch()` call so that the batches can
 * be spread over the run. `ms()` is the minimum of the batch p95s (`warmP95`).
 */
export function referenceClock() {
  const batches = []
  let sink = 0
  return {
    batch() {
      collectGarbage()
      const rewarm = batches.length === 0 ? REF_WARMUP : REF_REWARM
      for (let i = 0; i < rewarm; i++) sink ^= referenceWorkload()
      const samples = []
      for (let k = 0; k < REF_BATCH_RUNS; k++) {
        const t0 = performance.now()
        sink ^= referenceWorkload()
        samples.push(performance.now() - t0)
      }
      batches.push(samples)
    },
    ms: () => warmP95(batches),
    batchP95s: () => batches.map(p95),
    medianMs: () => medianBatchP95(batches),
    /** Keeps the workload's result alive, so the JIT cannot drop it. */
    sink: () => sink,
  }
}

/** calibration.json. */
export async function readCalibration() {
  return JSON.parse(await readFile(new URL('./calibration.json', import.meta.url), 'utf8'))
}

/**
 * Bundles and seeds the starter, then measures every case and the startup. With `only` (case ids
 * or class ids), only the matching cases, and no startup (`startupMs` is null). With `profile`,
 * writes a CPU profile of the measured runs to `profile` (a path), and measures no first runs.
 * The cases' JS times are normalised to the reference host (`cal.referenceMs`); `host` is this
 * host's reference time and factor. `startupMs` is as measured (multiply by `host.factor` to
 * normalise it). After the warm batches of every case, each request case's first run is the
 * minimum of `firstRuns` fresh processes (first-run.mjs `measureFirstRun`, with `overrides`), run
 * side by side and normalised by the same host factor as the warm batches; `firstRuns: 0`
 * measures none.
 * @param {{ only?: string[] | null, profile?: string | null, overrides?: object,
 *   cal?: import('./model.mjs').Calibration, firstRuns?: number }} [opts]
 * @returns {Promise<{ cases: (ProxyResult & { jsRawP95: number })[], startupMs: number | null,
 *   host: { referenceMs: number, batchP95s: number[], medianMs: number, factor: number },
 *   classes: import('./model.mjs').ClassCaps[], contract: Record<string, number> }>}
 */
export async function runProxy({
  only = null,
  profile = null,
  overrides = {},
  cal = null,
  firstRuns = FIRST_RUNS,
} = {}) {
  // Run the measuring process with `node --max-semi-space-size=64` (the `budgets` script, the
  // sweep and the calibration do): a bigger young generation removes the ~2 ms scavenge pauses
  // that Node 22 adds to the p95 of the warm batches. V8 reads the flag at startup, so it cannot
  // be set here, only checked.
  if (!process.execArgv.includes('--max-semi-space-size=64')) {
    console.warn('cpu-proxy: run node with --max-semi-space-size=64, or GC pauses inflate the p95')
  }
  const calibration = cal ?? (await readCalibration())
  const dir = await mkdtemp(join(tmpdir(), 'nilpress-cpu-proxy-'))
  const { net, restore } = installCountingFetch()
  const hadFixedLength = 'FixedLengthStream' in globalThis
  if (!hadFixedLength) globalThis.FixedLengthStream = NodeFixedLengthStream
  try {
    const bundle = await bundleMeasureEntry(join(dir, 'm.mjs'), { sourcemap: profile !== null })
    globalThis.__NILPRESS_PROXY__ = overrides
    const m = await import(pathToFileURL(bundle).href)
    const classOf = (c) => {
      const cls = m.ENDPOINT_CLASSES.find((k) => k.id === c.cls.split(':')[0])
      if (cls === undefined) throw new Error(`${c.id}: no endpoint class ${c.cls}`)
      return cls
    }
    const profiler = profile === null ? null : caseProfiler(bundle)
    const reference = referenceClock()
    for (let b = 0; b < REF_EDGE_BATCHES; b++) reference.batch()
    const { results: measured } = await measureCases(m, net, {
      only,
      profiler,
      // Not under the profiler: the reference would show in the profile.
      afterCase: profiler === null ? () => reference.batch() : () => {},
    })
    if (profiler !== null) await profiler.save(profile)
    for (let b = 0; b < REF_EDGE_BATCHES; b++) reference.batch()
    const hostReferenceMs = reference.ms()
    const factor = hostFactor(calibration, hostReferenceMs)
    const host = {
      referenceMs: hostReferenceMs,
      batchP95s: reference.batchP95s(),
      medianMs: reference.medianMs(),
      factor,
    }
    const warm = measured.map((c) => normalise({ ...c, kind: classOf(c).kind }, factor))
    const missing = (only ?? []).filter((n) => !warm.some((c) => c.id === n || c.cls === n))
    if (missing.length > 0) throw new Error(`--case: no case or class ${missing.join(', ')}`)
    const cases =
      profile === null && firstRuns > 0
        ? await withFirstRuns(warm, { runs: firstRuns, overrides, hostFactor: factor })
        : warm
    const startupMs = only === null ? await measureStartup(dir) : null
    return {
      cases,
      startupMs,
      host,
      classes: m.ENDPOINT_CLASSES,
      contract: m.FREE_CONTRACT,
    }
  } finally {
    restore()
    delete globalThis.__NILPRESS_PROXY__
    if (!hadFixedLength) delete globalThis.FixedLengthStream
    if (!KEEP_FILES) await rm(dir, { recursive: true, force: true })
  }
}

/**
 * `cases` with the first run of each request case (`jsFirstMs`, the minimum of `runs` fresh
 * processes, and `startupWarmMs`, their median), measured with `overrides` in force and
 * normalised by `hostFactor`, the one the warm batches use. first-run.mjs runs them side by
 * side, on half the cores.
 */
async function withFirstRuns(cases, { runs, overrides, hostFactor }) {
  // Loaded here only: first-run.mjs builds on this module.
  const { measureFirstRun } = await import('./first-run.mjs')
  return Promise.all(
    cases.map(async (c) => {
      if (c.kind !== 'request') return c
      const { jsFirstMs, startupWarmMs } = await measureFirstRun(c.id, {
        runs,
        overrides,
        hostFactor,
      })
      return { ...c, jsFirstMs, startupWarmMs }
    }),
  )
}

/**
 * Seeds the starter site, then measures each case (each one `only` names, by id or class), the
 * measured runs under `profiler` when given, and calls `afterCase` after each. Each case is
 * written as `measure(id, cls, makeRun)`: `makeRun` makes its apps and does its setup, only when
 * the case is measured, and returns the timed `run(i)`.
 *
 * With `first` (first-run.mjs), it times instead the first request of one case, the first one
 * `only` names (by id, or by class too unless `first.exact`), on apps of `first.module`: another
 * copy of the bundle, imported in this fresh process, which has run nothing but its startup
 * warm-up. `m` seeds the site and sends every request a case only prepares, so none of them
 * warms `first.module`. A cron case has no first run.
 *
 * With `timing` (regression.mjs), each case `only` names is handed to `timing(id, cls, makeRun)`,
 * which makes and times its run itself, instead of being timed here; it is not in `results`.
 *
 * Returns the measured cases, and the ids of every case `only` names, in order (`matched`).
 * @param {{ only: string[] | null, profiler?: ReturnType<typeof caseProfiler> | null,
 *   afterCase?: () => void, first?: { module: object, exact?: boolean } | null,
 *   timing?: ((id: string, cls: string, makeRun: () => Promise<Function>) => Promise<void>)
 *     | null }} opts
 */
export async function measureCases(
  m,
  net,
  { only, profiler = null, afterCase = () => {}, first = null, timing = null },
) {
  const d1 = createD1()
  const r2 = countingBucket()
  // The starter sets auxDatabase: true. DB_AUX is the same shim database (every table is in it),
  // which also keeps the shim time subtracted from one place.
  const env = {
    DB: d1.db,
    DB_AUX: d1.db,
    MEDIA: r2.bucket,
    FORM_FILES: r2.bucket,
    // A production site with every key set: cache purges, Turnstile checks and both plugins'
    // notifications are outbound fetches.
    NILPRESS_PURGE_TOKEN: 'bench-token',
    CF_ZONE_ID: 'bench-zone',
    TURNSTILE_SECRET_KEY: 'bench-secret',
    TURNSTILE_SITE_KEY: 'bench-site-key',
    TELEGRAM_BOT_TOKEN: 'bench-bot-token',
    TELEGRAM_CHAT_ID: 'bench-chat',
    INDEXNOW_KEY: 'bench-indexnow-key',
  }

  await d1.db.batch(m.schemaStatements().map((sql) => d1.db.prepare(sql)))

  let tick = Date.UTC(2026, 10, 28)
  const now = () => {
    tick += 1000
    return new Date(tick).toISOString()
  }
  // The apps of the seed and of each case's setup. A case's own apps come from `cm` (`pub()`,
  // `owner()`), the measured copy of the bundle under `first`.
  const admin = m.makeApp('starter', { cache: noCache, asOwner: true })
  const admin5 = m.makeApp('five', { cache: noCache, asOwner: true })
  const visitor = m.makeApp('starter', { cache: noCache, asOwner: false })
  const cm = first?.module ?? m
  const apiFor = (app) => async (method, path, body) => {
    const headers = { origin: SITE }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await app.request(
      `${SITE}/api/v1${path}`,
      {
        method,
        headers,
        body: body === undefined ? null : JSON.stringify(body),
      },
      env,
    )
    const text = await res.text()
    if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${text}`)
    return text === '' ? null : JSON.parse(text)
  }
  const api = apiFor(admin)
  const api5 = apiFor(admin5)
  const publish = (a, path, doc) =>
    a('POST', `${path}/publish`, {
      locales: 'all',
      expectedUpdatedAt: doc.updatedAt,
    })

  // ---- seed: site settings, contact extras, a category, 200 projects, 5,000 indexed paths ----
  const siteDoc = await api('PATCH', '/singletons/site', {
    data: {
      org_type: 'LocalBusiness',
      org: {
        phone: '+84 28 0000 0000',
        email: 'hello@example.com',
        street: '1 Example Street',
        locality: 'Example City',
        country: 'VN',
      },
    },
    locales: {
      en: {
        name: 'Example Co.',
        description: 'Kitchens, bathrooms and renovations.',
      },
      vi: {
        name: 'Example Co.',
        description: 'Nhà bếp, phòng tắm và cải tạo nhà.',
      },
    },
  })
  await publish(api, '/singletons/site', siteDoc)
  const contact = await api('PATCH', '/singletons/contact-info', {
    locales: {
      en: { hours: 'Mon-Fri 8:00-17:00', service_area: 'Example City' },
      vi: {
        hours: 'Thứ 2 - Thứ 6, 8:00-17:00',
        service_area: 'Thành phố Ví Dụ',
      },
    },
  })
  await publish(api, '/singletons/contact-info', contact)
  const kitchens = await api('POST', '/collections/categories', {
    locales: { en: { name: 'Kitchens' }, vi: { name: 'Nhà bếp' } },
  })
  await publish(api, `/collections/categories/${kitchens.id}`, kitchens)

  const webp = new Uint8Array(64)
  webp.set([
    ...new TextEncoder().encode('RIFF'),
    0,
    0,
    0,
    0,
    ...new TextEncoder().encode('WEBPVP8 '),
  ])
  const media = m.mediaStore(d1.db, r2.bucket, now)
  const image = async (alt) =>
    (
      await media.upload(
        {
          kind: 'image',
          width: 1600,
          height: 900,
          filename: 'photo.webp',
          alt,
          variants: [
            { width: 800, bytes: webp },
            { width: 1600, bytes: webp },
          ],
        },
        null,
      )
    ).id
  const cover = await image({ en: 'The finished kitchen' })
  const gallery = [await image({}), await image({})]

  const projects = []
  for (let i = 0; i < PROJECTS; i++) {
    const doc = await api('POST', '/collections/projects', {
      data: {
        category: kitchens.id,
        featured: i % 25 === 0,
        // Every project has a cover of its own: a listed page is the worst page.
        cover: i === 0 ? cover : await image({ en: `Cover ${i}` }),
        ...(i % 4 === 0 ? { gallery } : {}),
        related: projects.slice(-2).map((p) => p.id),
      },
      locales: {
        en: {
          title: `Oak kitchen refit ${i}`,
          summary: `New oak cabinets and a quartz worktop, project ${i}.`,
          body: paragraph(`Finished on schedule, project ${i}.`),
        },
        vi: {
          title: `Cải tạo bếp gỗ sồi ${i}`,
          summary: `Tủ gỗ sồi mới và mặt đá thạch anh, dự án ${i}.`,
          body: paragraph(`Hoàn thành đúng hẹn, dự án ${i}.`),
        },
      },
    })
    const published = await publish(api, `/collections/projects/${doc.id}`, doc)
    projects.push({
      id: doc.id,
      updatedAt: published.updatedAt,
      en: `oak-kitchen-refit-${i}`,
    })
  }
  // The worst-case item, shown with five locales: a full gallery, `relationsPerPage` related
  // projects (each with a cover of its own) and a long rich text body in every locale.
  const worstGallery = []
  for (let i = 0; i < WORST_GALLERY; i++) worstGallery.push(await image({ en: `Photo ${i}` }))
  const worstBody = (locale) =>
    richBody(Math.min(WORST_BODY_BYTES, m.limits.richTextBytes - 512), locale, worstGallery)
  // One request per language, as the admin saves them: five bodies would pass the body cap.
  const fiveWrites = [
    {
      data: {
        gallery: worstGallery,
        related: projects.slice(1, 1 + m.limits.relationsPerPage).map((p) => p.id),
      },
      locales: { en: { body: worstBody('en') } },
    },
    { locales: { vi: { body: worstBody('vi') } } },
    {
      locales: {
        fr: {
          title: 'Cuisine en chêne',
          summary: 'Placards en chêne neufs.',
          body: worstBody('fr'),
        },
      },
    },
    {
      locales: {
        de: {
          title: 'Eichenküche',
          summary: 'Neue Eichenschränke.',
          body: worstBody('de'),
        },
      },
    },
    {
      locales: {
        es: {
          title: 'Cocina de roble',
          summary: 'Armarios de roble nuevos.',
          body: worstBody('es'),
        },
      },
    },
  ]
  let five = projects[0]
  for (const write of fiveWrites) {
    five = await api5('PATCH', `/collections/projects/${projects[0].id}`, {
      ...write,
      expectedUpdatedAt: five.updatedAt,
    })
  }
  const fivePublished = await api5('POST', `/collections/projects/${projects[0].id}/publish`, {
    locales: 'all',
    expectedUpdatedAt: five.updatedAt,
  })
  projects[0].updatedAt = fivePublished.updatedAt

  // Bulk path rows (what a 5,000-entry site's path index holds), in one transaction.
  const bulk = []
  for (let i = 0; i < INDEXED_PATHS - PROJECTS; i++) {
    for (const [locale, prefix] of [
      ['en', 'projects'],
      ['vi', 'du-an'],
    ]) {
      bulk.push(
        d1.db
          .prepare(
            'INSERT INTO np_entry_paths (collection, entry_id, locale, path, noindex, updated_at) VALUES (?, ?, ?, ?, 0, ?)',
          )
          .bind('projects', `bulk${i}`, locale, `/${prefix}/bulk-${i}`, '2026-11-28T00:00:00.000Z'),
      )
    }
  }
  await d1.db.batch(bulk)

  // ---- measurement ----
  const results = []
  const matched = []
  const selected = (id, cls) =>
    only === null || only.includes(id) || (first?.exact !== true && only.includes(cls))
  /**
   * One timed invocation: `body`'s time minus the time inside SQLite, and the D1, R2 and fetch
   * calls it made.
   */
  async function invoke(body) {
    d1.resetShimMs()
    d1.resetCalls()
    r2.resetCalls()
    net.resetCalls()
    const t0 = performance.now()
    const out = await body()
    const ms = performance.now() - t0 - d1.shimMs()
    return { ms, d1: d1.calls(), r2: r2.calls(), fetch: net.calls(), out }
  }
  /**
   * Runs `run(i)` (from `makeRun()`) for the warm-up, then for each measured batch; keeps the least
   * disturbed batch p95 and the heaviest run. A case `only` does not name is skipped. Under
   * `first`, times `run(0)` alone instead (`measureFirst`).
   */
  async function measure(id, cls, makeRun) {
    if (!selected(id, cls)) return
    matched.push(id)
    if (first !== null) return measureFirst(id, cls, makeRun)
    if (timing !== null) return timing(id, cls, makeRun)
    const run = await makeRun()
    let heaviest = null
    const keep = (r) => {
      if (heaviest === null || heavier(r, heaviest)) heaviest = r
      return r
    }
    // Garbage left by the seed and earlier cases is collected first, not charged to this case;
    // the warm-up then brings the heap back to a steady state.
    collectGarbage()
    let i = 0
    while (i < WARMUP) keep(await run(i++))
    await profiler?.start()
    const batches = []
    for (let b = 0; b < BATCHES; b++) {
      const samples = []
      for (let k = 0; k < BATCH_RUNS; k++) samples.push(keep(await run(i++)).ms)
      batches.push(samples)
    }
    results.push({
      id,
      cls,
      jsWarmP95: warmP95(batches),
      batchP95s: batches.map(p95),
      medianP95: medianBatchP95(batches),
      d1: heaviest.d1,
      r2: heaviest.r2,
      fetch: heaviest.fetch,
    })
    afterCase()
  }
  /**
   * The first run of the first case selected, `jsFirstMs` (raw): the time of `run(0)`, after a
   * full garbage collection, as `measure` times each run. One case per process: a second one
   * would run on code the first has compiled.
   */
  async function measureFirst(id, cls, makeRun) {
    if (matched.length > 1) return
    if (cls.startsWith('cron.tick:')) {
      throw new Error(`${id}: a cron case has no first run (its warm term alone predicts it)`)
    }
    const run = await makeRun()
    collectGarbage()
    await profiler?.start()
    const r = await run(0)
    results.push({ id, cls, jsFirstMs: r.ms })
  }
  /**
   * One request through `app`, its body read and its `waitUntil` work settled. The body is read
   * as bytes, as the runtime sends it; `out.text` decodes it when asked, after the clock stops
   * (decoding every body would add garbage whose collection lands in later timed runs).
   */
  const request = async (app, path, init = {}) => {
    const r = await invoke(async () => {
      const ctx = collectingCtx()
      const res = await app.request(`${SITE}${path}`, init, env, ctx)
      const body = await res.arrayBuffer()
      await ctx.settle()
      return { res, body }
    })
    const { res, body } = r.out
    return {
      ...r,
      out: {
        res,
        get text() {
          return new TextDecoder().decode(body)
        },
      },
    }
  }
  /**
   * A GET case: checks the status and the cache state after timing, and the expected text (one
   * string or several) in the first run's body.
   */
  const get =
    (app, path, { status = 200, text = null, hit = null, init = {} } = {}) =>
    async (i = 0) => {
      const r = await request(app, path, init)
      const { res } = r.out
      if (res.status !== status) {
        throw new Error(`${path}: expected ${status}, got ${res.status}: ${r.out.text}`)
      }
      if (text !== null && i === 0) {
        const body = r.out.text
        for (const t of [text].flat()) {
          if (!body.includes(t)) throw new Error(`${path}: response lacks "${t}"`)
        }
      }
      if (hit !== null && (res.headers.get('x-nilpress-cache') === 'HIT') !== hit) {
        throw new Error(`${path}: cache ${hit ? 'miss, expected a hit' : 'hit, expected a miss'}`)
      }
      return r
    }
  /** A JSON request as the owner: the parsed body, or an error on a non-2xx status. */
  const json = async (app, method, path, body) => {
    const r = await request(app, path, {
      method,
      headers: { origin: SITE, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!r.out.res.ok)
      throw new Error(`${method} ${path} failed (${r.out.res.status}): ${r.out.text}`)
    return { ...r, body: JSON.parse(r.out.text) }
  }

  // Each case gets apps of its own: its first run pays for what a fresh isolate loads once.
  const pub = () => cm.makeApp('starter', { cache: noCache, asOwner: false })
  const owner = () => cm.makeApp('starter', { cache: noCache, asOwner: true })
  const mid = projects[Math.floor(PROJECTS / 2)]
  const coverKey = r2.keys().find((k) => k.startsWith(`media/${cover}/`))
  if (coverKey === undefined) throw new Error('the cover image has no object in the bucket')

  await measure('page.static', 'page.static', () => get(pub(), '/'))
  await measure('page.item', 'page.item', () =>
    get(pub(), `/projects/${projects[4].en}`, { text: 'Oak kitchen refit 4' }),
  )
  await measure('page.item (worst)', 'page.item', () =>
    get(cm.makeApp('five', { cache: noCache, asOwner: false }), `/projects/${projects[0].en}`, {
      // Its alternates, the end of its body, its last gallery photo and a related project.
      text: ['hreflang="de"', 'of the en story', 'alt="Photo 11"', 'Oak kitchen refit 3'],
    }),
  )
  // Page 1 of the list at the limit: every item has a cover of its own and two related projects.
  await measure(`page.list (worst, ${m.limits.listPageSize} per page)`, 'page.list', () =>
    get(pub(), '/projects', { text: 'Oak kitchen refit' }),
  )
  await measure('page.list (page 2)', 'page.list', () =>
    get(pub(), '/projects?page=2', { text: 'Oak kitchen refit' }),
  )
  await measure('page.search', 'page.search', () =>
    get(pub(), '/search?q=oak', { text: 'Oak kitchen refit' }),
  )
  await measure('page.notFound', 'page.notFound', () =>
    get(pub(), '/no-such-page', { status: 404 }),
  )
  await measure(
    `crawl.sitemap (${Math.min(m.limits.sitemapChunk, INDEXED_PATHS)} URLs)`,
    'crawl.sitemap',
    () => get(pub(), '/sitemap-projects-en-1.xml', { text: '/projects/bulk-' }),
  )
  await measure('crawl.feed', 'crawl.feed', () =>
    get(pub(), '/feed.xml', { text: 'Oak kitchen refit' }),
  )
  await measure('media.serve', 'media.serve', () => get(pub(), `/${coverKey}`))
  await measure('api.read (list)', 'api.read', () => get(pub(), '/api/v1/collections/projects'))
  await measure('api.read (get)', 'api.read', () =>
    get(pub(), `/api/v1/collections/projects/${mid.id}`),
  )
  await measure('page.hit', 'page.hit', async () => {
    // The cache is filled by another app first: every timed request is a hit.
    const edge = memoryCache()
    const hitPath = `/projects/${projects[4].en}`
    await get(m.makeApp('starter', { cache: edge, asOwner: false }), hitPath, {
      hit: false,
    })()
    return get(cm.makeApp('starter', { cache: edge, asOwner: false }), hitPath, { hit: true })
  })
  await measure('admin.read', 'admin.read', () =>
    get(owner(), `/api/v1/collections/projects?limit=${m.limits.listPageSize}&version=draft`),
  )
  await measure('admin.dashboard', 'admin.dashboard', async () => {
    // The dashboard of the owner with every block filled: new submissions, review requests,
    // drafts that are not live yet, and recent edits.
    for (let i = 0; i < 6; i++) {
      await d1.db
        .prepare(
          'INSERT INTO f_quote_request (id, created_at, status, name, phone, service, message) ' +
            "VALUES (?, ?, 'new', ?, '+84 90 123 4567', 'kitchen', 'A new kitchen, please.')",
        )
        .bind(`dash-${i}`, now(), `Example Customer ${i}`)
        .run()
    }
    for (let i = 0; i < 12; i++) {
      const id = projects[100 + i].id
      await api('PATCH', `/collections/projects/${id}`, {
        locales: { en: { summary: `Draft summary ${i}.` } },
      })
      if (i < 6) await api('POST', `/collections/projects/${id}/review`, {})
    }
    const filled = get(owner(), '/api/v1/admin/dashboard', {
      text: ['"submissions":[{', '"reviews":{'],
    })
    return async (i = 0) => {
      const r = await filled(i)
      if (i === 0) {
        const d = JSON.parse(r.out.text)
        const empty = ['reviews', 'notLive', 'recent'].filter((k) => d[k]?.items.length === 0)
        if (d.submissions?.[0]?.items.length === 0) empty.push('submissions')
        if (empty.length > 0) throw new Error(`admin.dashboard: empty blocks ${empty.join(', ')}`)
      }
      return r
    }
  })

  // Sign-in and re-authentication. Clients derive the key (PBKDF2, 600,000 iterations); the
  // Worker never does, so how the key was derived does not matter here (1,000 iterations).
  const editorEmail = 'bench-editor@example.com'
  const salt = randomBytes(16).toString('base64url')
  const keyOf = (password) =>
    pbkdf2Sync(
      password.normalize('NFKC'),
      Buffer.from(salt, 'base64url'),
      1000,
      32,
      'sha256',
    ).toString('base64url')
  const key = keyOf('bench editor password')
  await m.seedRoles(d1.db, now)
  await api('POST', '/users', {
    email: editorEmail,
    roles: ['editor'],
    credential: { salt, key },
  })
  const post = (app, path, body, headers = {}) =>
    request(app, path, {
      method: 'POST',
      headers: { origin: SITE, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  const expectStatus = (status, what) => (r) => {
    if (r.out.res.status !== status) {
      throw new Error(`${what}: expected ${status}, got ${r.out.res.status}: ${r.out.text}`)
    }
    return r
  }
  await measure('auth.salt (known email)', 'auth.salt', () => {
    const signIn = pub()
    return () =>
      post(signIn, '/api/v1/auth/salt', { email: editorEmail }).then(expectStatus(200, 'salt'))
  })
  await measure('auth.salt (unknown email)', 'auth.salt', () => {
    const signIn = pub()
    return (n) =>
      post(signIn, '/api/v1/auth/salt', {
        email: `nobody-${n}@example.com`,
      }).then(expectStatus(200, 'salt'))
  })
  await measure('auth.login', 'auth.login', () => {
    const signIn = pub()
    return () =>
      post(signIn, '/api/v1/auth/login', { email: editorEmail, key }).then(
        expectStatus(200, 'login'),
      )
  })
  // A new address and email for each failure, so that no throttle key ever locks.
  await measure('auth.login (unknown email)', 'auth.login', () => {
    const signIn = pub()
    return (n) =>
      post(
        signIn,
        '/api/v1/auth/login',
        { email: `nobody-${n}@example.com`, key },
        { 'cf-connecting-ip': `10.1.${n >> 8}.${n & 255}` },
      ).then(expectStatus(401, 'login'))
  })
  const session = (
    await post(visitor, '/api/v1/auth/login', { email: editorEmail, key })
  ).out.res.headers
    .get('set-cookie')
    .split(';')[0]
  await measure('auth.reauth (token create)', 'auth.reauth', () => {
    const reauth = pub()
    return () =>
      post(
        reauth,
        '/api/v1/auth/tokens',
        { name: 'ci', permissions: [], currentKey: key },
        { cookie: session },
      ).then(expectStatus(201, 'token create'))
  })
  // The same password again each time, so that the current key stays right.
  await measure('auth.reauth (password change)', 'auth.reauth', () => {
    const reauth = pub()
    return () =>
      post(
        reauth,
        '/api/v1/auth/password',
        { currentKey: key, newSalt: salt, newKey: key },
        { cookie: session },
      ).then(expectStatus(204, 'password change'))
  })

  // Writes: a save of every field in two locales with 50 KB bodies, and a publish of such a draft.
  const target = projects[7]
  const worstCase = (n) => ({
    data: {
      category: kitchens.id,
      featured: true,
      cover,
      gallery,
      related: [projects[1].id, projects[2].id, projects[3].id],
    },
    locales: {
      en: {
        title: `Worst case ${n}`,
        summary: `Summary ${n} `.repeat(20),
        body: longBody(m.limits.richTextBytes, n),
      },
      vi: {
        title: `Trường hợp xấu ${n}`,
        summary: `Tóm tắt ${n} `.repeat(20),
        body: longBody(m.limits.richTextBytes, n + 1),
      },
    },
  })
  const save = async (app, n) => {
    const r = await json(app, 'PATCH', `/api/v1/collections/projects/${target.id}`, {
      ...worstCase(n),
      expectedUpdatedAt: target.updatedAt,
    })
    target.updatedAt = r.body.updatedAt
    return r
  }
  await measure('admin.save (worst case)', 'admin.save', () => {
    const saver = owner()
    return (n) => save(saver, n)
  })
  await measure('admin.publish (worst case)', 'admin.publish', () => {
    const publisher = owner()
    return async (n) => {
      await save(admin, n) // the draft to publish (not timed)
      const r = await json(publisher, 'POST', `/api/v1/collections/projects/${target.id}/publish`, {
        locales: 'all',
        expectedUpdatedAt: target.updatedAt,
      })
      target.updatedAt = r.body.updatedAt
      return r
    }
  })
  // A reindex batch starts at the heaviest entry (the worst-case item: five bodies at the limit),
  // whatever the random ids order first: the cursor is the id just before it.
  const ids = projects.map((p) => p.id).sort()
  const before = ids[ids.indexOf(projects[0].id) - 1] ?? ''
  await measure('system.batch (reindex)', 'system.batch', () => {
    const reindexer = owner()
    return () =>
      json(reindexer, 'POST', '/api/v1/system/reindex', {
        collection: 'projects',
        cursor: `projects:${before}`,
      })
  })

  // Media uploads, as the admin sends them: a ticket for a photo's two variants, a 5 MiB PDF
  // streamed in one PUT, and the completion of an upload whose files are stored.
  const uploadImage = {
    kind: 'image',
    width: 1600,
    height: 900,
    filename: 'kitchen.webp',
    alt: { en: 'The finished kitchen' },
    variants: [
      { width: 800, size: webp.byteLength },
      { width: 1600, size: webp.byteLength },
    ],
  }
  await measure('media.ticket', 'media.ticket', () => {
    const ticketer = owner()
    return () => json(ticketer, 'POST', '/api/v1/media/uploads', uploadImage)
  })
  const PDF_BYTES = 5 * 1024 * 1024
  const pdf = new Uint8Array(PDF_BYTES)
  pdf.set(new TextEncoder().encode('%PDF-1.7\n'))
  const pdfTicket = await api('POST', '/media/uploads', {
    kind: 'file',
    filename: 'Price list.pdf',
    size: PDF_BYTES,
    type: 'application/pdf',
  })
  // A body as the runtime delivers one: a first read of about 6.4 KB, then the rest.
  const FIRST_READ = 6400
  const streamed = (bytes) => {
    const chunks = [bytes.subarray(0, FIRST_READ), bytes.subarray(FIRST_READ)]
    return new ReadableStream({
      pull(controller) {
        const chunk = chunks.shift()
        if (chunk === undefined) controller.close()
        else controller.enqueue(chunk)
      },
    })
  }
  const putFile = (app, url, ticket, bytes) =>
    request(app, url, {
      method: 'PUT',
      headers: {
        'x-nilpress-ticket': ticket,
        'content-length': String(bytes.byteLength),
      },
      body: streamed(bytes),
      duplex: 'half',
    }).then(expectStatus(204, `PUT ${url}`))
  await measure(`media.put (${PDF_BYTES / 1024 / 1024} MiB)`, 'media.put', () => {
    const putter = pub()
    return () => putFile(putter, pdfTicket.files[0].url, pdfTicket.ticket, pdf)
  })
  await measure('media.complete', 'media.complete', () => {
    const completer = owner()
    return async () => {
      // The ticket and the files (not timed).
      const t = await api('POST', '/media/uploads', uploadImage)
      for (const f of t.files) await putFile(admin, f.url, t.ticket, webp)
      return json(completer, 'POST', `/api/v1/media/uploads/${t.id}/complete`, {
        ticket: t.ticket,
      })
    }
  })

  // A text-only quote request, urlencoded as the starter's form posts it without photos, from a
  // new address each time (the intake allows 10 posts per address in 10 minutes).
  const quoteFields = (n) => ({
    name: `Example Customer ${n}`,
    phone: '+84 90 123 4567',
    service: 'kitchen',
    message: 'A new kitchen with oak cabinets, please.',
  })
  const address = (net, n) => `10.${net}.${(n >> 8) & 255}.${n & 255}`
  await measure('form.submit (text)', 'form.submit', () => {
    const intake = pub()
    return async (n) => {
      // Encoded before the clock starts, with the Content-Length a browser sends.
      const body = new TextEncoder().encode(
        new URLSearchParams({
          ...quoteFields(n),
          'cf-turnstile-response': 'bench-token',
        }).toString(),
      )
      const r = await request(intake, '/forms/quote-request', {
        method: 'POST',
        headers: {
          origin: SITE,
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': String(body.byteLength),
          'cf-connecting-ip': address(0, n),
        },
        body,
      })
      return expectStatus(201, 'form submit')(r)
    }
  })

  // Form attachments as the forms script sends them: a ticket for three photos, one 10 MB photo
  // streamed in one PUT, and the submission that claims an upload whose photo is stored.
  const photo = (size) => {
    const bytes = new Uint8Array(size)
    bytes.set([0xff, 0xd8, 0xff, 0xe0])
    return bytes
  }
  /** A JSON post with the Content-Length a browser sends, encoded before the clock starts. */
  const postSized = (app, path, value, ip) => {
    const body = new TextEncoder().encode(JSON.stringify(value))
    return request(app, path, {
      method: 'POST',
      headers: {
        origin: SITE,
        'content-type': 'application/json',
        'content-length': String(body.byteLength),
        'cf-connecting-ip': ip,
      },
      body,
    })
  }
  const formTicket = (app, files, n) =>
    postSized(
      app,
      '/forms/quote-request/uploads',
      { files, turnstileToken: 'bench-token' },
      address(1, n),
    ).then(expectStatus(201, 'form ticket'))
  const threePhotos = [1, 2, 3].map((i) => ({
    field: 'photos',
    filename: `kitchen-${i}.jpg`,
    size: 2 * 1024 * 1024,
  }))
  await measure('form.ticket', 'form.ticket', () => {
    const ticketer = pub()
    return (n) => formTicket(ticketer, threePhotos, n)
  })

  const PHOTO_BYTES = 10 * 1024 * 1024
  await measure(`form.put (${PHOTO_BYTES / 1024 / 1024} MiB)`, 'form.put', async () => {
    const bigPhoto = photo(PHOTO_BYTES)
    // One ticket for every run: each PUT replaces the same object while the upload is pending.
    const bigTicket = JSON.parse(
      (
        await formTicket(
          m.makeApp('largePhotos', { cache: noCache, asOwner: false }),
          [{ field: 'photos', filename: 'kitchen.jpg', size: PHOTO_BYTES }],
          0,
        )
      ).out.text,
    )
    const large = cm.makeApp('largePhotos', { cache: noCache, asOwner: false })
    return () => putFile(large, bigTicket.files[0].url, bigTicket.ticket, bigPhoto)
  })

  const smallPhoto = photo(200 * 1024)
  await measure('form.submit (with attachments)', 'form.submit', () => {
    const submitter = pub()
    return async (n) => {
      // The ticket and the photo (not timed), as the forms script sends them just before.
      const t = JSON.parse(
        (
          await formTicket(
            submitter,
            [
              {
                field: 'photos',
                filename: 'kitchen.jpg',
                size: smallPhoto.byteLength,
              },
            ],
            100_000 + n,
          )
        ).out.text,
      )
      await putFile(submitter, t.files[0].url, t.ticket, smallPhoto)
      const r = await postSized(
        submitter,
        '/forms/quote-request',
        { ...quoteFields(n), _attachments: t.ticket },
        address(2, n),
      )
      return expectStatus(201, 'form submit with attachments')(r)
    }
  })

  // One page of the form CSV export: a full page of `csvChunkRows` submissions, as the owner.
  await d1.db
    .prepare(
      'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ' +
        'INSERT INTO f_quote_request (id, created_at, status, name, phone, service, message) ' +
        "SELECT 'export-' || i, '2026-11-20T08:' || substr('0' || (i / 60 % 60), -2) || ':' || " +
        "substr('0' || (i % 60), -2) || 'Z', 'new', 'Example Customer ' || i, '+84 90 123 4567', " +
        "'kitchen', 'A new kitchen with oak cabinets, please.' FROM n",
    )
    .bind(m.limits.csvChunkRows)
    .run()
  await measure('export.page', 'export.page', () =>
    get(owner(), '/api/v1/forms/quote-request/export.csv', {
      text: 'id,created_at,status,name',
    }),
  )

  // Measured binding calls per tick (D1 / R2 / fetch; caps 4 / 2 / 40): purge.flush 3 / 0 / 1,
  // auth.cleanup 3 / 0 / 0, audit.prune 3 / 0 / 0, uploads.sweep media turn 4 / 1 / 0, forms turn
  // 3 / 2 / 0, deliveries 3 / 0 / one per queued hook, counters.recount 4 / 0 / 0.
  // The cron tick, one case per job: the heaviest tick the job can make (a full batch of rows),
  // seeded before each run (not timed), on a handler whose clock is the tick's time.
  const MINUTE = 60_000
  const TICK_SLOT_MS = 15 * MINUTE
  /** A time in a 15-minute slot that sweeps media uploads (even) or form uploads (odd). */
  const sweepAt = (media) => {
    let slot = Math.floor(Date.parse(CRON_AT) / TICK_SLOT_MS)
    if (slot % 2 === (media ? 1 : 0)) slot++
    return new Date(slot * TICK_SLOT_MS).toISOString()
  }
  const ago = (at, minutes) => new Date(Date.parse(at) - minutes * MINUTE).toISOString()
  const OLD = '2026-11-01T00:00:00.000Z'
  /** `n` rows of `SELECT <columns> FROM n`, inserted with `insert` (a statement ending before the SELECT). */
  const rows = (insert, columns, n, ...params) =>
    d1.db
      .prepare(
        'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ' +
          `${insert} SELECT ${columns} FROM n`,
      )
      .bind(n, ...params)
  /** The other jobs just ran, so only the job under test is due. */
  const justRan = (at, ...names) =>
    names.map((name) =>
      d1.db
        .prepare('INSERT INTO np_jobs (name, last_run_at, more) VALUES (?, ?, 0)')
        .bind(name, at),
    )
  const clean = () => [
    d1.db.prepare('DELETE FROM np_jobs'),
    d1.db.prepare('DELETE FROM np_purge_queue'),
    d1.db.prepare('DELETE FROM np_purge_state'),
    d1.db.prepare('DELETE FROM np_sessions'),
    d1.db.prepare('DELETE FROM np_webauthn_challenges'),
    d1.db.prepare('DELETE FROM np_login_attempts'),
    d1.db.prepare("DELETE FROM np_audit_log WHERE id LIKE 'cron-%'"),
    d1.db.prepare('DELETE FROM np_media_pending'),
    d1.db.prepare('DELETE FROM np_form_uploads_pending'),
    d1.db.prepare('DELETE FROM np_deliveries'),
  ]
  const failures = []
  const ticked = []
  /**
   * Runs `body` with the console captured: the handler logs a `nilpress-cron` marker and a
   * `nilpress-rows` line each tick, and a failing job only logs its error. Only while a tick
   * runs, so that another measurement in this process (regression.mjs measures two bundles side
   * by side) keeps its own console.
   */
  const capturing = async (body) => {
    const log = console.log
    const error = console.error
    console.log = (...args) => {
      if (typeof args[0] === 'string' && args[0].startsWith('nilpress-cron ')) {
        ticked.push(JSON.parse(args[0].slice('nilpress-cron '.length)).job)
      } else if (!(typeof args[0] === 'string' && args[0].startsWith('nilpress-rows ')))
        log(...args)
    }
    console.error = (...args) => failures.push(args)
    try {
      return await body()
    } finally {
      console.log = log
      console.error = error
    }
  }
  /** One tick at `at` that must run `job`, after `seed` (an array of statements, not timed). */
  const tickCase = (id, job, at, seed, afterEach = async () => {}) =>
    measure(id, `cron.tick:${job}`, () => {
      const scheduled = m.makeScheduled(() => at)
      return async () => {
        ticked.length = 0
        await d1.db.batch([...clean(), ...seed()])
        const r = await capturing(() =>
          invoke(async () => {
            const ctx = collectingCtx()
            await scheduled(
              {
                scheduledTime: Date.parse(at),
                cron: '* * * * *',
                noRetry: () => {},
              },
              env,
              ctx,
            )
            await ctx.settle()
          }),
        )
        if (failures.length > 0) {
          throw new Error(`a scheduled job failed: ${failures[0].join(' ')}`)
        }
        if (ticked.length !== 1 || ticked[0] !== job) {
          throw new Error(`the tick ran ${ticked.join(', ') || 'nothing'}, not ${job}`)
        }
        await afterEach()
        return r
      }
    })
  // 500 queued tags: the longest queue (queueing past 500 collapses it into `<host>:all`).
  // Every tick reads the queue head (at most 100 rows), whichever job it runs.
  const QUEUE_CAP = 500
  const fullQueue = () =>
    rows(
      'INSERT INTO np_purge_queue (tag, enqueued_at, attempts)',
      "'www.example.com:bench-' || i, '2026-11-28T02:55:00.000Z', 0",
      QUEUE_CAP,
    )
  /** The last flush made no progress: other due jobs go first. */
  const stalledFlush = () =>
    d1.db
      .prepare("INSERT INTO np_jobs (name, last_run_at, more) VALUES ('purge.flush', ?, 1)")
      .bind(ago(CRON_AT, 1))
  await tickCase('cron.tick:purge.flush (500 queued)', 'purge.flush', CRON_AT, () => [fullQueue()])
  await tickCase('cron.tick:purge.flush (stalled, 500 queued)', 'purge.flush', CRON_AT, () => [
    ...justRan(CRON_AT, 'auth.cleanup', 'uploads.sweep', 'audit.prune', 'counters.recount'),
    stalledFlush(),
    fullQueue(),
  ])
  const cleanupBatch = m.limits.cleanupBatch
  const authRows = () => [
    rows(
      'INSERT INTO np_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, absolute_expires_at)',
      `'bench-' || i, 'u1', '${OLD}', '${OLD}', '${OLD}', '${OLD}'`,
      cleanupBatch,
    ),
    rows(
      'INSERT INTO np_webauthn_challenges (challenge, user_id, kind, expires_at)',
      `'bench-' || i, NULL, 'login', '${OLD}'`,
      cleanupBatch,
    ),
    rows(
      'INSERT INTO np_login_attempts (key, failures, window_start, locked_until)',
      `'ip:bench-' || i, 3, '${OLD}', NULL`,
      cleanupBatch,
    ),
  ]
  await tickCase('cron.tick:auth.cleanup (full batches)', 'auth.cleanup', CRON_AT, authRows)
  // A stalled flush with the longest queue: the tick reads its head, then runs another job.
  await tickCase(
    'cron.tick:auth.cleanup (full batches, stalled flush, 500 queued)',
    'auth.cleanup',
    CRON_AT,
    () => [...authRows(), stalledFlush(), fullQueue()],
  )
  // Hook deliveries: a full batch of form submissions (the Telegram hook makes 1 fetch each),
  // with more queued behind it.
  const submitted = JSON.stringify({
    type: 'form.submitted',
    form: 'quote-request',
    id: 'bench-sub',
    data: {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      message: 'A kitchen, please.',
    },
    meta: { path: '/contact', country: 'VN' },
    attachments: [],
  })
  await tickCase('cron.tick:deliveries (full batch)', 'deliveries', CRON_AT, () => [
    // The timer jobs ran just now: an overdue one would go before the deliveries.
    ...justRan(CRON_AT, 'auth.cleanup', 'uploads.sweep', 'audit.prune', 'counters.recount'),
    rows(
      'INSERT INTO np_deliveries (id, event, enqueued_at, attempts)',
      `'bench-' || i, ?, '2026-11-28T02:55:00.000Z', 0`,
      m.limits.deliveriesPerTick + 2,
      submitted,
    ),
  ])
  await tickCase('cron.tick:audit.prune (full batch)', 'audit.prune', CRON_AT, () => [
    ...justRan(CRON_AT, 'auth.cleanup', 'uploads.sweep'),
    rows(
      'INSERT INTO np_audit_log (id, at, actor, action, target_type, target_id, summary)',
      `'cron-' || i, '${OLD}', NULL, 'entry.save', 'entry', 'x', 's'`,
      m.limits.auditPruneBatch,
    ),
  ])
  // Uploads that expired 20 minutes ago (past the 15-minute grace). The media turn deletes
  // 20 uploads' objects in one R2 call; the forms turn lists and deletes one upload's.
  const mediaAt = sweepAt(true)
  await tickCase('cron.tick:uploads.sweep (media turn)', 'uploads.sweep', mediaAt, () => [
    ...justRan(mediaAt, 'auth.cleanup', 'audit.prune'),
    rows(
      'INSERT INTO np_media_pending (id, keys, record, actor, expires_at)',
      `'bench-' || i, '["media/bench-' || i || '/a","media/bench-' || i || '/b","media/bench-' || i || '/c"]', '{}', NULL, '${ago(mediaAt, 20)}'`,
      20,
    ),
  ])
  const formsAt = sweepAt(false)
  await tickCase('cron.tick:uploads.sweep (forms turn)', 'uploads.sweep', formsAt, () => {
    for (const n of [1, 2, 3]) {
      r2.bucket.put(`forms/quote-request/bench-1/photo-${n}.jpg`, new Uint8Array(8))
    }
    return [
      ...justRan(formsAt, 'auth.cleanup', 'audit.prune'),
      rows(
        'INSERT INTO np_form_uploads_pending (submission_id, form, ticket_hash, expires_at)',
        `'bench-' || i, 'quote-request', 'h', '${ago(formsAt, 20)}'`,
        2,
      ),
    ]
  })
  // The first tick of a run, its heaviest: it starts the recount of every collection, then counts
  // the first entries. A later tick makes as many calls and sends fewer statements.
  await tickCase('cron.tick:counters.recount (start)', 'counters.recount', CRON_AT, () =>
    justRan(CRON_AT, 'auth.cleanup', 'uploads.sweep', 'audit.prune'),
  )

  d1.close()
  return { results, matched }
}

/** Bundles the starter's Worker entry for Node and times its import in fresh processes. */
async function measureStartup(dir) {
  const nilpressDir = join(starter, '.nilpress')
  if (!existsSync(join(nilpressDir, 'assets-manifest.json'))) {
    throw new Error(
      'examples/starter/.nilpress has no build: run `pnpm --filter starter site:build` first',
    )
  }
  const worker = await bundleForNode(
    workerEntrySource('bench'),
    nilpressDir,
    'worker.ts',
    join(dir, 'worker.mjs'),
  )
  return measureStartupMs(worker, STARTUP_RUNS)
}

const fmt = (n, width = 7) => n.toFixed(2).padStart(width)

/** The median of `xs`. */
export function median(xs) {
  const s = [...xs].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/**
 * Gates every case and the startup (when measured) on the hard gates, prints the table with the
 * model's p50 of each request case (not gated), and returns the gated results.
 */
function report({ cases, startupMs, host, classes, contract }, cal) {
  const byId = new Map(classes.map((c) => [c.id, c]))
  const rows = cases.map((c) => ({
    ...c,
    p50: c.jsFirstMs === undefined ? null : predictP50(c, cal),
    ...gate(c, byId.get(c.cls.split(':')[0])),
  }))
  const startupCold = startupMs === null ? null : startupMs * host.factor * cal.startupFactor
  const startup =
    startupCold === null
      ? null
      : {
          id: 'startup',
          cls: 'startup',
          ok: startupCold <= contract.startupMaxMs,
          reasons:
            startupCold <= contract.startupMaxMs
              ? []
              : [`startup ${startupCold.toFixed(1)} ms > ${contract.startupMaxMs} ms`],
        }
  const status = (r) => (r.ok ? 'ok' : `FAIL: ${r.reasons.join('; ')}`)

  const width = Math.max(...rows.map((r) => r.id.length))
  const clsWidth = Math.max(...rows.map((r) => r.cls.length))
  console.log(
    `CPU proxy (Node ${process.versions.node}, ${WARMUP} warm-up runs, then js p95 = min of ${BATCHES} batch p95s of ${BATCH_RUNS} runs; SQLite time subtracted)`,
  )
  const refs = host.batchP95s
  console.log(
    `host: reference workload ${host.referenceMs.toFixed(3)} ms here (min of ${refs.length} batches, ${Math.min(...refs).toFixed(3)}-${Math.max(...refs).toFixed(3)}, median ${host.medianMs.toFixed(3)}), ${cal.referenceMs} ms on the reference host: factor ${host.factor.toFixed(3)}; js p95 = raw × ${host.factor.toFixed(3)}`,
  )
  const { a, b, c, rmseMs } = cal.model
  console.log(
    `p50 = ${a} + ${b} × first + ${c} × bindings (D1 ${cal.d1CallMs} ms/call + ${cal.d1StatementMs} ms/statement, R2 ${cal.r2CallMs}, fetch ${cal.fetchMs}), RMSE ${rmseMs} ms: the sweep's model, not gated; calibration: ${cal.source}`,
  )
  const firsts = rows.filter((r) => r.jsFirstMs !== undefined)
  if (firsts.length > 0) {
    console.log(
      "first = the case's first request in a fresh process after the startup warm-up (first-run.mjs), least disturbed of the processes, host-normalised",
    )
  }
  console.log(
    `${'case'.padEnd(width)}  ${'class'.padEnd(clsWidth)}     raw  js p95  (min-max; median)       first  D1 (stmts)  R2  fetch      p50  status`,
  )
  for (const r of rows) {
    const d1 = `${r.d1.length} (${statements(r.d1)})`.padEnd(10)
    const spread = `${Math.min(...r.batchP95s).toFixed(2)}-${Math.max(...r.batchP95s).toFixed(2)}; ${r.medianP95.toFixed(2)}`
    const first = r.jsFirstMs === undefined ? '-'.padStart(6) : fmt(r.jsFirstMs, 6)
    const p50 = r.p50 === null ? '-'.padStart(7) : fmt(r.p50)
    console.log(
      `${r.id.padEnd(width)}  ${r.cls.padEnd(clsWidth)}  ${fmt(r.jsRawP95, 6)}  ${fmt(r.jsWarmP95, 6)}  ${spread.padEnd(18)}  ${first}  ${d1}  ${String(r.r2).padStart(2)}  ${String(r.fetch).padStart(5)}  ${p50}  ${status(r)}`,
    )
  }
  if (startup !== null) {
    console.log(
      `startup: median ${startupMs.toFixed(1)} ms of ${STARTUP_RUNS} fresh processes × host ${host.factor.toFixed(3)} × ${cal.startupFactor} = ${startupCold.toFixed(1)} ms (<= ${contract.startupMaxMs} ms)  ${status(startup)}`,
    )
  }
  if (firsts.length > 0) {
    const warmUps = firsts.map((r) => r.startupWarmMs)
    console.log(
      `startup with the warm-up (import and warm-up, host-normalised, not gated): median ${median(warmUps).toFixed(1)} ms, ${Math.min(...warmUps).toFixed(1)}-${Math.max(...warmUps).toFixed(1)} over the request cases`,
    )
  }
  console.log(
    `hard gates: warm js p95 <= ${contract.warmJsBudgetMs} ms, binding calls within the class caps, startup <= ${contract.startupMaxMs} ms`,
  )
  console.log('proxy measurement — authoritative numbers come from `nilpress bench --suite free`')
  return startup === null ? rows : [...rows, startup]
}

async function main() {
  const { values } = parseArgs({
    options: {
      case: { type: 'string', multiple: true },
      profile: { type: 'boolean' },
    },
  })
  const only = values.case ?? null
  if (values.profile === true && only === null) {
    console.error('usage: node scripts/budgets/cpu-proxy.mjs --case <id> [--case <id>…] --profile')
    process.exitCode = 2
    return
  }
  const profile = values.profile === true ? resolve(PROFILE_FILE) : null
  const cal = await readCalibration()
  const result = await runProxy({ only, profile, cal })
  if (profile !== null) {
    report(result, cal)
    console.log(`profile: ${profile} (times above include the profiler's overhead; not gated)`)
    return
  }
  const gated = report(result, cal)
  // A full run only. Loaded here only: regression.mjs builds on this module.
  const regression =
    only === null ? await (await import('./regression.mjs')).checkAgainstBase() : null
  const problems = budgetProblems(gated, regression)
  if (problems.length > 0) {
    for (const p of problems) console.error(p)
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Not a top-level await: first-run.mjs, which the run imports, imports this module, and that
  // import would wait for this one's evaluation, which would wait for the run.
  main().catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
}
