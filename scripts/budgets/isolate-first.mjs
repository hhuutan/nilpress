#!/usr/bin/env node
/**
 * An isolate's first request, profiled in local workerd: what a request of a class costs as the
 * first request of a fresh isolate, after the startup warm-up, against the same class's tenth.
 *
 *   node scripts/budgets/isolate-first.mjs --class <cls> [--class …] [--after <cls>] [--runs 3]
 *     [--top 15] [--requests 10] [--out <dir>]
 *
 * Local only: it runs the starter's own wrangler (`examples/starter`, built with
 * `pnpm --filter starter site:build`) as `wrangler dev --local`, with `WRANGLER_SEND_METRICS=false`
 * and without any Cloudflare credential in its environment. It never deploys and never runs a
 * remote or account command; the databases are miniflare's (`--persist-to` a temporary directory,
 * the migrations applied with `d1 migrations apply --local`). It refuses to start when the starter
 * has a `.dev.vars`, `.env` or `.env.local` (`refuseSecretFiles`): wrangler dev would load it.
 *
 * 1. Setup: the migrations, an owner (`buildCreateUserStatements`, through `d1 execute --local`),
 *    then, through the API of a first `wrangler dev`, an API token, `ENTRIES` published projects,
 *    a draft for `admin.save` and a published entry for `admin.publish`.
 * 2. For each class and run: a `wrangler dev` that prepares what the class's requests need (the
 *    uploads of `media.complete` and `media.put`), stopped; then a fresh one, on free ports
 *    (never 8787), whose isolate has run only the warm-up. Its first request is the measured
 *    class's, marked with the bench header (its `nilpress-bench` line must say `n: 1`), under a
 *    CPU profile taken through the inspector (`--inspector-port`, `Profiler.start`/`stop`); then
 *    requests 2 to `--requests` of the same class, the last one profiled too. Each profile ends
 *    once the request's `nilpress-rows` line is logged: its after-response work is in it.
 *    With `--after <cls>`, one marked request of that class goes first, not profiled: the
 *    measured class's first request is then the isolate's second (`n: 2`), the first of its
 *    class (`classN: 1`). Each `admin.publish` follows an unmarked save of its entry in the same
 *    process, as the bench suite sends it.
 * 3. Each profile is mapped to the sources through the bundle's source map, and its time is the
 *    time the isolate ran (`busyProfile`): local workerd reports no CPU time of its own. The top
 *    frames by self time are printed (`profile-top.mjs`), per run and as the mean of the runs,
 *    and the profiles and `summary.json` are written to `--out`.
 *
 * Read the numbers as local and relative: workerd samples about every 75 µs whatever interval is
 * asked for, a host is faster than the edge, and `wrangler dev` wraps the Worker in middleware
 * of its own (`wrangler/templates/middleware/*` frames) that a deployed Worker does not run.
 *
 * The first request of `page.item` (a seeded project's page) and of `crawl.feed` is an anonymous
 * edge cache miss (the local cache is emptied before each fresh process); their later ones carry
 * the bench bypass (`BENCH_BYPASS_HEADER`, with the token), so the tenth also pays the token's
 * resolution.
 * Only the process groups this script starts are stopped (wrangler dev, and the setup's
 * `d1 migrations apply` and `d1 execute`), and only the temporary state directory it makes is
 * removed, on an error or a signal too.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { SourceMap } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { BENCH_BYPASS_HEADER, BENCH_HEADER } from '../../packages/cli/src/bench.ts'
import { loadProject } from '../../packages/cli/src/config.ts'
import { databaseName } from '../../packages/cli/src/migrate.ts'
import { renderStatements } from '../../packages/cli/src/sql.ts'
import { newCredential } from '../../packages/cli/src/user.ts'
import { resolveWranglerBin } from '../../packages/cli/src/wrangler.ts'
import { topBySelfTime } from './profile-top.mjs'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const STARTER = join(root, 'examples/starter')

/** The classes this script can send. */
export const CLASSES = [
  'page.item',
  'media.complete',
  'media.put',
  'crawl.feed',
  'admin.read',
  'admin.save',
  'admin.publish',
  'auth.reauth',
  'system.batch',
]

/** The profiler's sampling interval, in µs. */
const SAMPLING_US = 20
/** How long a `wrangler dev` may take to be ready, and a request's log lines to appear (ms). */
const READY_MS = 120_000
const LOG_MS = 15_000
/**
 * How long the unmarked save before each `admin.publish` is given for its after-response work
 * (an unmarked request logs no `nilpress-rows` line to wait for), so none of it is profiled.
 */
const SETTLE_MS = 500
/**
 * Published projects seeded for `page.item`, `crawl.feed` (its feed holds 20) and `admin.read`.
 */
const ENTRIES = 25
const EMAIL = 'owner@example.com'
/** The media ticket of `media.complete` (as the bench suite sends it): two WebP variants. */
const IMAGE_WIDTHS = [32, 16]
const IMAGE_BYTES = 64
/** The PDF of `media.put` (as the bench suite sends it). */
const PDF_BYTES = 5 * 1024 * 1024

/**
 * The classes of `values`, each one this script can send.
 * @param {string[]} values
 */
export function parseClasses(values) {
  if (values.length === 0) throw new Error(`--class is required: one of ${CLASSES.join(', ')}`)
  for (const cls of values) {
    if (!CLASSES.includes(cls)) {
      throw new Error(`--class ${cls}: not one this script sends (${CLASSES.join(', ')})`)
    }
  }
  return [...new Set(values)]
}

/**
 * The class `--after` sends first, or `null`: one this script can send, and none of `classes`,
 * whose first request must stay the first of its class on the isolate.
 * @param {string | undefined} value
 * @param {string[]} classes
 */
export function parseAfter(value, classes) {
  if (value === undefined) return null
  if (!CLASSES.includes(value)) {
    throw new Error(`--after ${value}: not one this script sends (${CLASSES.join(', ')})`)
  }
  if (classes.includes(value)) {
    throw new Error(`--after ${value}: it is measured too, so its first request would not be`)
  }
  return value
}

/**
 * The isolate's count of marked requests (`n`) the measured class's first request must carry:
 * the first, or the second after `--after`'s.
 * @param {string | null} after
 */
export function firstRequestN(after) {
  return after === null ? 1 : 2
}

/**
 * `profile` with the time the isolate did not run taken out. `(idle)` samples last 0, and no
 * sample lasts more than twice the sampler's interval (the median sample that is not idle): the
 * sampler ticks while the isolate runs, so a longer sample is mostly time the isolate's thread
 * spent out of it, waiting on D1, R2 or the cache (a long GC pause is undercounted with them).
 * `topBySelfTime` skips a sample that lasts 0. `profile` is not changed.
 * @param {import('./profile-top.mjs').CpuProfile} profile
 */
export function busyProfile(profile) {
  const idle = new Set(
    profile.nodes.filter((n) => n.callFrame.functionName === '(idle)').map((n) => n.id),
  )
  // timeDeltas[i + 1] is how long sample i lasts (profile-top.mjs).
  const lasts = (i) => (i + 1 < profile.samples.length ? profile.timeDeltas[i + 1] : 0)
  const running = profile.samples.flatMap((id, i) => (idle.has(id) ? [] : [lasts(i)]))
  const cap = 2 * median(running.length === 0 ? [0] : running)
  const timeDeltas = [...profile.timeDeltas]
  for (let i = 0; i + 1 < profile.samples.length; i++) {
    timeDeltas[i + 1] = idle.has(profile.samples[i]) ? 0 : Math.min(lasts(i), cap)
  }
  return { ...profile, timeDeltas }
}

/**
 * A copy of `profile` whose call frames in `bundle` (by its file name, as workerd reports it)
 * point to their source file (a `file:` URL), line and column, through `<bundle>.map`.
 * @param {import('./profile-top.mjs').CpuProfile} profile
 * @param {string} bundle
 */
export async function mapToSources(profile, bundle) {
  const map = new SourceMap(JSON.parse(await readFile(`${bundle}.map`, 'utf8')))
  const name = bundle.split('/').at(-1)
  const nodes = profile.nodes.map((node) => {
    const { callFrame } = node
    if (callFrame.url !== name && callFrame.url !== pathToFileURL(bundle).href) return node
    const entry = map.findEntry(callFrame.lineNumber, callFrame.columnNumber)
    if (entry.originalSource === undefined) return node
    const url = entry.originalSource.startsWith('file://')
      ? entry.originalSource
      : pathToFileURL(resolve(dirname(bundle), entry.originalSource)).href
    return {
      ...node,
      callFrame: {
        ...callFrame,
        url,
        lineNumber: entry.originalLine,
        columnNumber: entry.originalColumn,
      },
    }
  })
  return { ...profile, nodes }
}

/** The median of `xs` (not empty). */
function median(xs) {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** A progress line, on stderr. */
const progress = (msg) => process.stderr.write(`isolate-first: ${msg}\n`)

/**
 * The mean of several runs' functions by self time (each `topBySelfTime` of one profile, with
 * every function): the `top` hottest, their share of the mean total.
 * @param {{ totalMs: number, functions: import('./profile-top.mjs').HotFunction[] }[]} runs
 * @param {number} top
 */
export function meanTop(runs, top) {
  /** @type {Map<string, import('./profile-top.mjs').HotFunction>} */
  const byFunction = new Map()
  for (const { functions } of runs) {
    for (const f of functions) {
      const key = `${f.name}\n${f.where}`
      const sum = byFunction.get(key) ?? { name: f.name, where: f.where, selfMs: 0, share: 0 }
      sum.selfMs += f.selfMs
      byFunction.set(key, sum)
    }
  }
  const totalMs = runs.reduce((sum, r) => sum + r.totalMs, 0) / runs.length
  const functions = [...byFunction.values()]
    .map((f) => ({ ...f, selfMs: f.selfMs / runs.length }))
    .sort((a, b) => b.selfMs - a.selfMs)
    .slice(0, top)
    .map((f) => ({ ...f, share: totalMs === 0 ? 0 : f.selfMs / totalMs }))
  return { totalMs, functions }
}

/** The environment of every wrangler run: no metrics, and no Cloudflare credential. */
function localEnv() {
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' }
  for (const key of Object.keys(env)) {
    if (/^(CLOUDFLARE_|CF_API_|NILPRESS_PURGE_TOKEN$|NILPRESS_TOKEN$)/.test(key)) delete env[key]
  }
  return env
}

/** The files `wrangler dev` (no `--env`) loads its Worker's secrets and variables from. */
const SECRET_FILES = ['.dev.vars', '.env', '.env.local']

/**
 * Throws when `dir` (the starter) has a file `wrangler dev` loads secrets from: the Worker would
 * get them, and a purge token there would send real requests to the Cloudflare API.
 * @param {string} dir
 */
export function refuseSecretFiles(dir = STARTER) {
  const found = SECRET_FILES.filter((name) => existsSync(join(dir, name)))
  if (found.length === 0) return
  const them = found.length === 1 ? 'it' : 'them'
  throw new Error(
    `${dir} has ${found.join(', ')}: wrangler dev loads ${them}, and a purge token there would ` +
      `make real requests. Move ${them} out of the starter and run again.`,
  )
}

/** A free TCP port on 127.0.0.1, never 8787. */
async function freePort() {
  for (;;) {
    const port = await new Promise((done, fail) => {
      const server = createServer()
      server.on('error', fail)
      server.listen(0, '127.0.0.1', () => {
        const { port } = /** @type {import('node:net').AddressInfo} */ (server.address())
        server.close(() => done(port))
      })
    })
    if (port !== 8787) return port
  }
}

/** The process groups this script started and has not stopped yet. */
const running = new Set()
/** The temporary directories this script made and has not removed yet. */
const scratch = new Set()

/** Marks `dir` as this script's: `cleanUpOwned` removes it. */
export function ownDir(dir) {
  scratch.add(dir)
}

/**
 * Stops every process group this script started and has not stopped (SIGKILL), and removes
 * every directory it owns. Synchronous, for the `exit` handler; nothing else is touched.
 */
export function cleanUpOwned() {
  for (const pid of running) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {}
    running.delete(pid)
  }
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true })
    scratch.delete(dir)
  }
}

process.on('exit', cleanUpOwned)
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => process.exit(130))
}

/**
 * Runs `node <args>` in the starter, in a process group of its own that `cleanUpOwned` stops,
 * with the local environment (`localEnv`): its exit code (1 when a signal stopped it) and output.
 * @param {string[]} args
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runOwned(args) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, {
      cwd: STARTER,
      env: localEnv(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (child.pid !== undefined) running.add(child.pid)
    const stdout = []
    const stderr = []
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.on('error', fail)
    child.on('close', (code) => {
      running.delete(child.pid)
      done({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    })
  })
}

/** The bundle directories wrangler dev has written in the starter. */
function devBundles() {
  const dir = join(STARTER, '.wrangler/tmp')
  let names = []
  try {
    names = readdirSync(dir).filter((n) => n.startsWith('dev-'))
  } catch {}
  return names.map((n) => join(dir, n, 'worker.js'))
}

/**
 * Starts `wrangler dev --local` of the starter on free ports, in a process group of its own,
 * and waits until it is ready.
 * @param {string} persist
 */
async function startDev(persist) {
  const port = await freePort()
  const inspectorPort = await freePort()
  const before = new Set(devBundles())
  const args = [
    resolveWranglerBin(STARTER),
    'dev',
    '--local',
    '--ip',
    '127.0.0.1',
    '--port',
    String(port),
    '--inspector-port',
    String(inspectorPort),
    '--persist-to',
    persist,
    '--show-interactive-dev-session=false',
  ]
  const child = spawn(process.execPath, args, {
    cwd: STARTER,
    env: localEnv(),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  running.add(child.pid)
  const exited = new Promise((done) => child.once('exit', done))
  /** @type {string[]} */
  const lines = []
  /** @type {Set<() => void>} */
  const listeners = new Set()
  for (const stream of [child.stdout, child.stderr]) {
    let rest = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => {
      const parts = (rest + chunk).split('\n')
      rest = parts.pop() ?? ''
      // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI colour codes
      for (const part of parts) lines.push(part.replace(/\u001b\[[0-9;]*m/g, ''))
      for (const listener of listeners) listener()
    })
  }
  let gone = false
  exited.then(() => {
    gone = true
    for (const listener of listeners) listener()
  })
  /**
   * The first line from index `from` on that `test` accepts.
   * @param {(line: string) => boolean} test
   * @param {number} from
   * @param {number} ms
   * @returns {Promise<{ line: string, index: number }>}
   */
  const waitForLine = (test, from, ms) =>
    new Promise((done, fail) => {
      const check = () => {
        const index = lines.findIndex((line, i) => i >= from && test(line))
        if (index >= 0) {
          finish()
          done({ line: lines[index], index })
        } else if (gone) {
          finish()
          fail(new Error(`wrangler dev exited:\n${lines.slice(-30).join('\n')}`))
        }
      }
      const timer = setTimeout(() => {
        finish()
        fail(
          new Error(`no expected wrangler dev output in ${ms} ms:\n${lines.slice(-30).join('\n')}`),
        )
      }, ms)
      const finish = () => {
        clearTimeout(timer)
        listeners.delete(check)
      }
      listeners.add(check)
      check()
    })
  const stop = async () => {
    if (!running.has(child.pid)) return
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {}
    const late = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
    }, 10_000)
    await exited
    clearTimeout(late)
    running.delete(child.pid)
  }
  try {
    await waitForLine((line) => line.includes('Ready on http'), 0, READY_MS)
    if (lines.some((line) => /wrangler login|not logged in|CLOUDFLARE_API_TOKEN/i.test(line))) {
      throw new Error(`wrangler dev asked for a login in local mode:\n${lines.join('\n')}`)
    }
  } catch (err) {
    await stop()
    throw err
  }
  progress(`wrangler dev ready on port ${port}, inspector ${inspectorPort} (pid ${child.pid})`)
  const [bundle] = devBundles()
    .filter((b) => !before.has(b))
    .map((b) => ({ b, t: statSync(b).mtimeMs }))
    .sort((x, y) => y.t - x.t)
    .map(({ b }) => b)
  return { origin: `http://127.0.0.1:${port}`, inspectorPort, lines, waitForLine, bundle, stop }
}

/**
 * A Chrome DevTools Protocol client of the Worker's inspector (wrangler's inspector proxy wants a
 * local `Origin`).
 * @param {number} port
 */
async function connectInspector(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { origin: 'http://localhost' },
  })
  await new Promise((done, fail) => {
    ws.onopen = done
    ws.onerror = () => fail(new Error(`cannot connect to the inspector on port ${port}`))
  })
  let id = 0
  const pending = new Map()
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data))
    if (msg.id === undefined || !pending.has(msg.id)) return
    const { done, fail } = pending.get(msg.id)
    pending.delete(msg.id)
    // workerd runs the Profiler commands itself: it answers those but `Profiler.stop` by sending
    // the command back, without a result.
    if (msg.error !== undefined) fail(new Error(`${msg.error.message} (${msg.error.code})`))
    else done(msg.result ?? {})
  }
  return {
    /** @type {(method: string, params?: object) => Promise<any>} */
    send: (method, params = {}) =>
      new Promise((done, fail) => {
        const n = ++id
        pending.set(n, { done, fail })
        ws.send(JSON.stringify({ id: n, method, params }))
      }),
    close: () => ws.close(),
  }
}

/**
 * @typedef {{ method: string, path: string, auth?: 'token' | 'session', json?: unknown,
 *   body?: Uint8Array, headers?: Record<string, string> }} Req
 */

/** The site's API, as the owner. */
class Client {
  /** @param {string} origin */
  constructor(origin) {
    this.origin = origin
    this.token = ''
    this.cookie = ''
  }

  /**
   * Sends `req`; `cls` marks it as a request of that class. Throws on a status of 300 or more.
   * @param {Req} req
   * @param {string} [cls]
   */
  async call(req, cls) {
    const headers = { ...req.headers }
    if (req.auth === 'token') headers.authorization = `Bearer ${this.token}`
    if (req.auth === 'session') headers.cookie = this.cookie
    if (req.method !== 'GET') headers.origin = this.origin
    if (cls !== undefined) headers[BENCH_HEADER] = cls
    let body = req.body ?? null
    if (req.json !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(req.json)
    }
    const started = performance.now()
    const res = await fetch(new URL(req.path, this.origin), { method: req.method, headers, body })
    const text = await res.text()
    const wallMs = performance.now() - started
    if (res.status >= 300)
      throw new Error(`${req.method} ${req.path} answered ${res.status}: ${text}`)
    let json = null
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: res.status, json, wallMs, setCookies: res.headers.getSetCookie() }
  }
}

/** A 64-byte WebP header, enough for the type sniffer (as the bench suite sends). */
function webpBytes() {
  const bytes = new Uint8Array(IMAGE_BYTES)
  bytes.set(new TextEncoder().encode('RIFF'), 0)
  new DataView(bytes.buffer).setUint32(4, IMAGE_BYTES - 8, true)
  bytes.set(new TextEncoder().encode('WEBPVP8 '), 8)
  return bytes
}

/** A file of `PDF_BYTES` that starts with a PDF header. */
function pdfBytes() {
  const bytes = new Uint8Array(PDF_BYTES)
  bytes.set(new TextEncoder().encode('%PDF-1.4\n'), 0)
  bytes.set(new TextEncoder().encode('\n%%EOF\n'), PDF_BYTES - 7)
  return bytes
}

/** A rich text body of `n` paragraphs. */
function body(n, seed) {
  const text = `Paragraph of project ${seed}: oak cabinets, quartz worktops and a deep sink. `
  return {
    doc: {
      type: 'doc',
      content: Array.from({ length: n }, () => ({
        type: 'paragraph',
        content: [{ type: 'text', text: text.repeat(3) }],
      })),
    },
  }
}

/**
 * Everything the measured classes need that outlives a process: the owner, its session and API
 * token, the seeded entries, and the credentials of `auth.reauth`.
 */
class Site {
  /** @param {string} persist */
  constructor(persist) {
    this.persist = persist
    this.password = randomBytes(12).toString('hex')
    this.entryId = ''
    /** The published entry `admin.publish` publishes again, each time after a save. */
    this.publishId = ''
    this.cookie = ''
    this.token = ''
    /** The key the owner's stored salt derives, and the credential each password change sets. */
    this.key = ''
    /** @type {{ salt: string, key: string } | null} */
    this.next = null
    this.saves = 0
  }

  async setup() {
    const project = await loadProject(STARTER)
    const wrangler = (args) =>
      runOwned([resolveWranglerBin(STARTER), ...args, '--local', '--persist-to', this.persist])
    for (const binding of ['DB', 'DB_AUX']) {
      const r = await wrangler(['d1', 'migrations', 'apply', databaseName(project, binding)])
      if (r.code !== 0) throw new Error(`migrations of ${binding}: ${r.stdout}\n${r.stderr}`)
    }
    progress('migrations applied')
    const credential = await newCredential(project.core, this.password)
    this.key = credential.key
    this.next = await newCredential(project.core, this.password)
    const stmts = await project.core.buildCreateUserStatements(
      { email: EMAIL, credential, roles: ['owner'], name: 'Example Co. owner' },
      { now: new Date().toISOString() },
    )
    const file = join(this.persist, 'owner.sql')
    await writeFile(file, renderStatements(stmts), { mode: 0o600 })
    const r = await wrangler(['d1', 'execute', databaseName(project, 'DB'), '--file', file])
    await rm(file)
    if (r.code !== 0) throw new Error(`creating the owner: ${r.stdout}\n${r.stderr}`)
    progress('owner created')

    const dev = await startDev(this.persist)
    try {
      const api = this.client(dev.origin)
      const login = await api.call({
        method: 'POST',
        path: '/api/v1/auth/login',
        json: { email: EMAIL, key: this.key },
      })
      this.cookie = login.setCookies.map((c) => c.split(';')[0]).join('; ')
      api.cookie = this.cookie
      const token = await api.call({
        method: 'POST',
        path: '/api/v1/auth/tokens',
        auth: 'session',
        json: { name: 'isolate-first', permissions: ['*'], currentKey: this.key },
      })
      this.token = token.json.token
      api.token = this.token
      for (let i = 1; i <= ENTRIES; i++) {
        const created = await api.call({
          method: 'POST',
          path: '/api/v1/collections/projects',
          auth: 'token',
          json: {
            data: {},
            locales: {
              en: {
                title: `Example Co. project ${i}`,
                slug: `example-project-${i}`,
                summary: `A kitchen renovation by Example Co., number ${i}.`,
                body: body(10, i),
              },
            },
          },
        })
        await api.call({
          method: 'POST',
          path: `/api/v1/collections/projects/${created.json.id}/publish`,
          auth: 'token',
          json: { locales: 'all' },
        })
      }
      const draft = await api.call({
        method: 'POST',
        path: '/api/v1/collections/projects',
        auth: 'token',
        json: { data: {}, locales: { en: { title: 'Example Co. draft', slug: 'example-draft' } } },
      })
      this.entryId = draft.json.id
      const published = await api.call({
        method: 'POST',
        path: '/api/v1/collections/projects',
        auth: 'token',
        json: {
          data: {},
          locales: {
            en: { title: 'Example Co. published', slug: 'example-published', body: body(10, 0) },
          },
        },
      })
      this.publishId = published.json.id
      await api.call(this.publishRequest())
    } finally {
      await dev.stop()
    }
  }

  /** The publish of `admin.publish` (as the bench suite sends it). */
  publishRequest() {
    return {
      method: 'POST',
      path: `/api/v1/collections/projects/${this.publishId}/publish`,
      auth: /** @type {const} */ ('token'),
      json: { locales: 'all' },
    }
  }

  /**
   * The unmarked request the bench suite sends before each request of `cls`, in the same
   * process, or `null`: `admin.publish`'s save of the entry it publishes.
   * @param {string} cls
   * @returns {Req | null}
   */
  before(cls) {
    if (cls !== 'admin.publish') return null
    this.saves++
    return {
      method: 'PATCH',
      path: `/api/v1/collections/projects/${this.publishId}`,
      auth: 'token',
      json: { data: {}, locales: { en: { summary: `Saved ${this.saves}` } } },
    }
  }

  /** @param {string} origin */
  client(origin) {
    const api = new Client(origin)
    api.token = this.token
    api.cookie = this.cookie
    return api
  }

  /**
   * What `count` requests of `cls` need prepared in an earlier process: upload tickets (with
   * their files for `media.complete`), or nothing.
   * @param {string} cls
   * @param {number} count
   */
  async prepare(cls, count) {
    if (cls !== 'media.complete' && cls !== 'media.put') return Array(count).fill(null)
    const dev = await startDev(this.persist)
    try {
      const api = this.client(dev.origin)
      const prepared = []
      for (let i = 0; i < count; i++) {
        const image = cls === 'media.complete'
        const ticket = await api.call({
          method: 'POST',
          path: '/api/v1/media/uploads',
          auth: 'token',
          json: image
            ? {
                kind: 'image',
                width: IMAGE_WIDTHS[0],
                height: IMAGE_WIDTHS[0],
                filename: 'example.webp',
                variants: IMAGE_WIDTHS.map((width) => ({ width, size: IMAGE_BYTES })),
              }
            : { kind: 'file', filename: 'example.pdf', size: PDF_BYTES, type: 'application/pdf' },
        })
        const t = ticket.json
        if (image) {
          for (const f of t.files) await api.call(put(t, f.name, webpBytes()))
        }
        prepared.push(t)
      }
      return prepared
    } finally {
      await dev.stop()
    }
  }

  /**
   * The request of `cls`, the `i`-th of its process (from 0), with what `prepare` made for it.
   * @param {string} cls
   * @param {number} i
   * @param {any} prepared
   * @returns {Req}
   */
  request(cls, i, prepared) {
    switch (cls) {
      case 'media.complete':
        return {
          method: 'POST',
          path: `/api/v1/media/uploads/${prepared.id}/complete`,
          auth: 'token',
          json: { ticket: prepared.ticket },
        }
      case 'media.put':
        return put(prepared, prepared.files[0].name, pdfBytes())
      case 'page.item':
        return pastTheCache('/projects/example-project-1', i)
      case 'crawl.feed':
        return pastTheCache('/feed.xml', i)
      case 'admin.read':
        return {
          method: 'GET',
          path: '/api/v1/collections/projects?limit=20&version=draft',
          auth: 'token',
        }
      case 'admin.save':
        this.saves++
        return {
          method: 'PATCH',
          path: `/api/v1/collections/projects/${this.entryId}`,
          auth: 'token',
          json: {
            data: {},
            locales: {
              en: { title: `Example Co. save ${this.saves}`, summary: `Saved ${this.saves}` },
            },
          },
        }
      case 'admin.publish':
        return this.publishRequest()
      case 'auth.reauth': {
        // The password changed to itself under the second salt: from then on that salt's key.
        const req = {
          method: 'POST',
          path: '/api/v1/auth/password',
          auth: /** @type {const} */ ('session'),
          json: { currentKey: this.key, newSalt: this.next?.salt, newKey: this.next?.key },
        }
        this.key = this.next?.key ?? this.key
        return req
      }
      case 'system.batch':
        // The first page of a reindex (as the bench suite sends it).
        return {
          method: 'POST',
          path: '/api/v1/system/reindex',
          auth: 'token',
          json: { collection: 'projects' },
        }
      default:
        throw new Error(`no request for ${cls}`)
    }
  }
}

/**
 * The `i`-th GET of the cacheable `path` (from 0): the first one an anonymous edge cache miss,
 * the others rendered past the cache.
 * @param {string} path
 * @param {number} i
 * @returns {Req}
 */
function pastTheCache(path, i) {
  return i === 0
    ? { method: 'GET', path }
    : { method: 'GET', path, auth: 'token', headers: { [BENCH_BYPASS_HEADER]: '1' } }
}

/** A ticketed upload of `file`, authorised by the ticket alone. */
function put(ticket, file, bytes) {
  return {
    method: 'PUT',
    path: `/api/v1/media/uploads/${ticket.id}/${file}`,
    headers: { 'x-nilpress-ticket': ticket.ticket },
    body: bytes,
  }
}

/**
 * Sends `req` as a request of `cls` and waits until its after-response work is done (its
 * `nilpress-rows` line): its marker (`n`, `classN`) and wall time.
 */
async function sendMarked(dev, api, req, cls) {
  const from = dev.lines.length
  const reply = await api.call(req, cls)
  const marker = await dev.waitForLine((l) => l.includes('nilpress-bench {'), from, LOG_MS)
  await dev.waitForLine((l) => l.includes('nilpress-rows {'), marker.index, LOG_MS)
  const json = JSON.parse(marker.line.slice(marker.line.indexOf('{')))
  return { status: reply.status, wallMs: reply.wallMs, n: json.n, classN: json.classN }
}

/**
 * Profiles `fn` through `cdp`: the profile, mapped to the sources of `bundle`.
 * @param {Awaited<ReturnType<typeof connectInspector>>} cdp
 */
async function profiled(cdp, bundle, fn) {
  await cdp.send('Profiler.setSamplingInterval', { interval: SAMPLING_US })
  await cdp.send('Profiler.start')
  let result
  let failure = null
  try {
    result = await fn()
  } catch (err) {
    failure = err
  }
  const { profile } = await cdp.send('Profiler.stop')
  if (failure !== null) throw failure
  return { result, profile: await mapToSources(profile, bundle) }
}

/**
 * One run of `cls`: a fresh process, its first and its last request profiled. With `after`, one
 * request of that class goes first, marked and not profiled, so that `cls`'s first request is
 * the first of its class on an isolate that has served another.
 */
async function measureRun(site, cls, { requests, top, out, run, after }) {
  const prepared = await site.prepare(cls, requests)
  const [preparedAfter] = after === null ? [] : await site.prepare(after, 1)
  // An empty edge cache: the first request of page.item and crawl.feed is a miss.
  await rm(join(site.persist, 'v3/cache'), { recursive: true, force: true })
  const dev = await startDev(site.persist)
  try {
    const api = site.client(dev.origin)
    const cdp = await connectInspector(dev.inspectorPort)
    try {
      await cdp.send('Profiler.enable')
      if (after !== null) {
        const sent = await sendMarked(dev, api, site.request(after, 0, preparedAfter), after)
        if (sent.n !== 1)
          throw new Error(`--after ${after}: it was the isolate's request ${sent.n}`)
      }
      /** @type {Record<string, any>} */
      const sides = {}
      for (let i = 0; i < requests; i++) {
        const before = site.before(cls)
        if (before !== null) {
          await api.call(before)
          await new Promise((done) => setTimeout(done, SETTLE_MS))
        }
        const req = site.request(cls, i, prepared[i])
        const side = i === 0 ? 'first' : i === requests - 1 ? 'last' : null
        if (side === null) {
          await sendMarked(dev, api, req, cls)
          continue
        }
        const { result, profile } = await profiled(cdp, dev.bundle, () =>
          sendMarked(dev, api, req, cls),
        )
        const n = firstRequestN(after)
        if (side === 'first' && (result.n !== n || result.classN !== 1)) {
          throw new Error(
            `${cls}: the first request was the isolate's request ${result.n} (expected ${n}), its class's ${result.classN}`,
          )
        }
        const file = join(out, `${cls}-run${run}-${side}.cpuprofile`)
        await writeFile(file, JSON.stringify(profile))
        const busy = topBySelfTime(busyProfile(profile), Number.MAX_SAFE_INTEGER)
        sides[side] = { ...result, file, ...busy, top: busy.functions.slice(0, top) }
      }
      return sides
    } finally {
      cdp.close()
    }
  } finally {
    await dev.stop()
  }
}

/** Prints `functions` by self time, one a line. */
function printFunctions(functions) {
  for (const f of functions) {
    console.log(
      `    ${f.selfMs.toFixed(2).padStart(6)}  ${`${(f.share * 100).toFixed(1)}%`.padStart(6)}  ${f.name}${f.where === '' ? '' : `  (${f.where})`}`,
    )
  }
}

function printSide(label, side) {
  console.log(
    `  ${label}: ${side.totalMs.toFixed(2)} ms busy (status ${side.status}, n ${side.n}, classN ${side.classN}, wall ${side.wallMs.toFixed(0)} ms) ${side.file}`,
  )
  printFunctions(side.top)
}

async function main() {
  const { values } = parseArgs({
    options: {
      class: { type: 'string', multiple: true, default: [] },
      runs: { type: 'string', default: '3' },
      requests: { type: 'string', default: '10' },
      top: { type: 'string', default: '15' },
      out: { type: 'string' },
      after: { type: 'string' },
    },
  })
  refuseSecretFiles()
  const classes = parseClasses(values.class)
  const after = parseAfter(values.after, classes)
  const runs = Number(values.runs)
  const requests = Number(values.requests)
  const top = Number(values.top)
  if (![runs, requests, top].every((n) => Number.isInteger(n) && n >= 1) || requests < 2) {
    throw new Error('--runs and --top take a positive integer, --requests one of 2 or more')
  }
  const out = resolve(values.out ?? (await mkdtemp(join(tmpdir(), 'isolate-first-out-'))))
  await mkdir(out, { recursive: true })
  const persist = await mkdtemp(join(tmpdir(), 'isolate-first-state-'))
  ownDir(persist)
  const summary = []
  try {
    const site = new Site(persist)
    console.log(`setting up the starter in local workerd (state in ${persist})`)
    await site.setup()
    for (const cls of classes) {
      /** @type {{ first: any[], last: any[] }} */
      const sides = { first: [], last: [] }
      for (let run = 1; run <= runs; run++) {
        const measured = await measureRun(site, cls, { requests, top, out, run, after })
        console.log(`\n${cls}${after === null ? '' : ` after ${after}`}, run ${run}`)
        printSide('first request', measured.first)
        printSide(`request ${requests}`, measured.last)
        sides.first.push(measured.first)
        sides.last.push(measured.last)
      }
      summary.push({ cls: after === null ? cls : `${cls} after ${after}`, sides })
    }
  } finally {
    await rm(persist, { recursive: true, force: true })
  }
  const report = []
  for (const { cls, sides } of summary) {
    const entry = { cls }
    for (const [side, label] of [
      ['first', 'first request'],
      ['last', `request ${requests}`],
    ]) {
      const mean = meanTop(sides[side], top)
      const busy = sides[side].map((s) => s.totalMs)
      console.log(
        `\n${cls}, ${label}: busy ms ${busy.map((x) => x.toFixed(2)).join(', ')} (median ${median(busy).toFixed(2)}); mean of ${runs} runs by self time:`,
      )
      printFunctions(mean.functions)
      entry[side] = { busyMs: busy, medianMs: median(busy), top: mean.functions }
    }
    report.push(entry)
  }
  console.log(`\nbusy ms of the isolate, median of ${runs} runs`)
  for (const { cls, first, last } of report) {
    console.log(
      `  ${cls.padEnd(15)} first ${first.medianMs.toFixed(2)}  request ${requests} ${last.medianMs.toFixed(2)}`,
    )
  }
  await writeFile(join(out, 'summary.json'), JSON.stringify(report, null, 2))
  console.log(`profiles and summary.json in ${out}`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (err) {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  }
}
