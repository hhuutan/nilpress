import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NilpressEnv } from '../src/app'
import type { Principal } from '../src/auth/principal'
import { resolveConfig } from '../src/content/resolve'
import { countedEnv } from './helpers/count-env'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

// Some tests import `../src/app` or the core barrel cold; a loaded machine can take well over
// vitest's 5 s default to transform them.
vi.setConfig({ testTimeout: 60_000 })

// Every import of the contract module is dynamic: `the marker is lazy` needs a fresh instance
// imported after its spy is installed.
const contract = () => import('../src/system/contract')

/** The `console.log` lines of the spy that start with `prefix`. */
function linesOf(spy: { mock: { calls: unknown[][] } }, prefix: string): string[] {
  return spy.mock.calls
    .map((args) => args[0])
    .filter((line): line is string => typeof line === 'string' && line.startsWith(prefix))
}

describe('the Free-plan contract', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('FREE_CONTRACT holds the contract', async () => {
    const { FREE_CONTRACT } = await contract()
    expect(FREE_CONTRACT).toEqual({
      cpuLimitMs: 10,
      p99TargetMs: 7,
      warmJsBudgetMs: 1.5,
      startupMaxMs: 300,
      maxBufferedBytes: 8388608,
      maxFetchPerInvocation: 40,
    })
  })

  it('every class is listed once', async () => {
    const { ENDPOINT_CLASSES } = await contract()
    const ids = ENDPOINT_CLASSES.map((c) => c.id)
    expect(ids).toHaveLength(26)
    expect(new Set(ids).size).toBe(26)
    for (const c of ENDPOINT_CLASSES) {
      expect({ id: c.id, kind: c.kind }).toEqual({
        id: c.id,
        kind: c.id === 'cron.tick' ? 'cron' : 'request',
      })
    }
    const caps = Object.fromEntries(
      ENDPOINT_CLASSES.map((c) => [c.id, [c.d1Max, c.r2Max, c.fetchMax, c.rowsReadMax]]),
    )
    expect(caps).toEqual({
      'page.hit': [0, 0, 0, 0],
      'page.static': [2, 0, 0, 6_000],
      'page.item': [2, 1, 0, 350],
      'page.list': [2, 1, 0, 500],
      'page.search': [3, 0, 0, 850],
      'page.notFound': [3, 0, 0, 50],
      'crawl.sitemap': [2, 0, 0, 2_700],
      'crawl.feed': [2, 0, 0, 250],
      'media.serve': [0, 1, 0, 0],
      'api.read': [2, 0, 0, 20_000],
      'admin.read': [3, 0, 0, 20_000],
      'admin.dashboard': [3, 0, 0, 12_000],
      'admin.save': [4, 0, 0, 200],
      'admin.publish': [5, 0, 1, 300],
      'auth.salt': [2, 0, 0, 20],
      'auth.login': [5, 0, 1, 100],
      'auth.reauth': [5, 0, 0, 100],
      'media.ticket': [2, 0, 0, 50],
      'media.put': [1, 1, 0, 20],
      'media.complete': [3, 1, 0, 50],
      'form.submit': [3, 1, 1, 50],
      'form.ticket': [3, 0, 1, 50],
      'form.put': [1, 1, 0, 20],
      'export.page': [2, 0, 0, 1_000],
      'system.batch': [4, 0, 0, 1_000],
      'cron.tick': [4, 2, 40, 6_000],
    })
  })

  it('FREE_D1_DAILY holds the account quotas', async () => {
    const { FREE_D1_DAILY } = await contract()
    expect(FREE_D1_DAILY).toEqual({ rowsRead: 5_000_000, rowsWritten: 100_000 })
  })

  it('the marker is lazy', async () => {
    vi.resetModules()
    const random = vi.spyOn(crypto, 'getRandomValues')
    const { benchMarker } = await contract()
    expect(random).toHaveBeenCalledTimes(0)
    const first = benchMarker()
    const second = benchMarker()
    expect(first.isolate).toMatch(/^[0-9a-f]{8}$/)
    expect(second.isolate).toBe(first.isolate)
    expect([first.n, second.n]).toEqual([1, 2])
    expect(random).toHaveBeenCalledTimes(1)
  })

  it('counts cron runs apart from requests', async () => {
    vi.resetModules()
    const { benchMarker } = await contract()
    // A cron run first: the isolate's first request is still its first.
    const cron = benchMarker('cron')
    const request = benchMarker()
    expect([cron.n, request.n]).toEqual([1, 1])
    expect(request.isolate).toBe(cron.isolate)
    expect([benchMarker('cron').n, benchMarker('request').n]).toEqual([2, 2])
  })

  it('benchMarker counts each class apart and cron jobs apart from requests', async () => {
    vi.resetModules()
    const { benchMarker } = await contract()
    const marks = [
      benchMarker('request', 'page.static'),
      benchMarker('request', 'admin.publish'),
      benchMarker('request', 'admin.publish'),
      benchMarker('cron', 'cron.tick:deliveries'),
    ]
    expect(marks.map((m) => m.n)).toEqual([1, 2, 3, 1])
    expect(marks.map((m) => m.classN)).toEqual([1, 1, 2, 1])
  })

  it("the bench marker carries the Worker's version", async () => {
    // WORKER_VERSION is pinned to the core VERSION by the drift test below, so
    // no cold import of the whole core barrel is needed here.
    const { logBenchRequest, logCronRun, WORKER_VERSION } = await contract()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    logBenchRequest('page.static')
    logCronRun('idle')
    const bench = JSON.parse(
      linesOf(log, 'nilpress-bench')[0]?.slice('nilpress-bench '.length) ?? '',
    )
    const cron = JSON.parse(linesOf(log, 'nilpress-cron')[0]?.slice('nilpress-cron '.length) ?? '')
    expect(bench.version).toBe(WORKER_VERSION)
    expect(cron.version).toBe(WORKER_VERSION)
  })

  it('logs the marker only with the header', async () => {
    const { BENCH_HEADER } = await contract()
    const { createApp } = await import('../src/app')
    const app = createApp(testConfig)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    const marked = await app.request(
      '/api/v1/nope',
      { headers: { [BENCH_HEADER]: 'page.static' } },
      env,
    )
    expect(marked.status).toBe(404)
    const lines = linesOf(log, 'nilpress-bench')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(
      /^nilpress-bench \{"class":"page.static","isolate":"[0-9a-f]{8}","n":\d+,"classN":\d+,"version":"[^"]+"\}$/,
    )
    // Then, once the request is done, the D1 rows it read and wrote.
    expect(linesOf(log, 'nilpress-rows')).toEqual([
      expect.stringMatching(/^nilpress-rows \{"rowsRead":\d+,"rowsWritten":\d+\}$/),
    ])

    log.mockClear()
    await app.request('/api/v1/nope', {}, env)
    expect(linesOf(log, 'nilpress-bench')).toEqual([])
    expect(linesOf(log, 'nilpress-rows')).toEqual([])
  })

  it('logs the D1 rows of a marked request, after-response work included', async () => {
    const { BENCH_HEADER } = await contract()
    const { createApp } = await import('../src/app')
    await resetContent(env.DB, resolveConfig(testConfig))
    const owner: Principal = { kind: 'user', id: 'owner-1', permissions: new Set(['*']) }
    const app = createApp(testConfig, { resolvePrincipal: async () => owner, purgeClient: null })
    const site = 'https://example.test'
    const send = async (path: string, body: unknown, bindings: NilpressEnv, cls?: string) => {
      const headers: Record<string, string> = { origin: site, 'content-type': 'application/json' }
      if (cls !== undefined) headers[BENCH_HEADER] = cls
      const ctx = createExecutionContext()
      const init = { method: 'POST', headers, body: JSON.stringify(body) }
      const res = await app.request(`${site}${path}`, init, bindings, ctx)
      const json = (await res.json()) as { id: string; updatedAt: string }
      await waitOnExecutionContext(ctx)
      return json
    }
    const created = await send(
      '/api/v1/collections/projects',
      { locales: { en: { title: 'Example' } } },
      env as unknown as NilpressEnv,
    )
    const counted = countedEnv(env as unknown as NilpressEnv)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await send(
      `/api/v1/collections/projects/${created.id}/publish`,
      { locales: 'all', expectedUpdatedAt: created.updatedAt },
      counted.env,
      'admin.publish',
    )
    const [line] = linesOf(log, 'nilpress-rows')
    const rows = JSON.parse((line ?? '').slice('nilpress-rows '.length))
    expect(rows).toEqual({ rowsRead: counted.rowsRead(), rowsWritten: counted.rowsWritten() })
    expect(rows.rowsRead).toBeGreaterThan(0)
    expect(rows.rowsWritten).toBeGreaterThan(0)
  })

  it('logs the cron marker on every scheduled run', async () => {
    const { createScheduledHandler } = await import('../src/system/scheduled')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    // The tick may fail on an empty test database: only the markers matter here.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const handler = createScheduledHandler(testConfig, { purgeClient: null })
    const ctx = createExecutionContext()
    await handler(
      createScheduledController({ scheduledTime: Date.parse('2026-11-28T12:30:00.000Z') }),
      env as unknown as NilpressEnv,
      ctx,
    )
    await waitOnExecutionContext(ctx)
    const lines = linesOf(log, 'nilpress-cron')
    expect(lines).toHaveLength(1)
    // Idle on an empty database, else the job the tick ran.
    expect(lines[0]).toMatch(
      /^nilpress-cron \{"job":"[a-z.]+","isolate":"[0-9a-f]{8}","n":\d+,"classN":\d+,"version":"[^"]+"\}$/,
    )
    expect(linesOf(log, 'nilpress-rows')).toEqual([
      expect.stringMatching(/^nilpress-rows \{"rowsRead":\d+,"rowsWritten":\d+\}$/),
    ])
  })
})

describe('the Worker version', () => {
  it("is the one index.ts exports: contract.ts only copies it for the markers' sake", async () => {
    const { VERSION } = await import('../src/index')
    const { WORKER_VERSION } = await contract()
    expect(WORKER_VERSION).toBe(VERSION)
  })
})
