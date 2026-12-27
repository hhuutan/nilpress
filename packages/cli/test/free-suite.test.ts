import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { FREE_LIST_MAX_PAGE, VERSION } from '@nilpress/core'
import { afterEach, describe, expect, it } from 'vitest'
import type { Io } from '../src/cli.ts'
import {
  FormLimiter,
  listPageCount,
  FREE_LIST_MAX_PAGE as SUITE_LIST_MAX_PAGE,
} from '../src/free-suite.ts'
import { FIXTURES, fakeWrangler, makeProject, runCli, type TempProject } from './helpers/project.ts'

const projects: TempProject[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(projects.splice(0).map((p) => p.cleanup()))
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))))
})

/** A stdin that is not a terminal. */
function notATerminal(): Io['stdin'] {
  const s = new PassThrough()
  s.end('')
  return s
}

/** The salt the fake site stores for every email (16 bytes, base64url). */
const SALT = 'AAECAwQFBgcICQoLDA0ODw'

/** A stdin that is not a terminal and holds `text`. */
function piped(text: string): Io['stdin'] {
  const s = new PassThrough()
  s.end(text)
  return s
}

/** A wall-clock time in ms with sub-ms precision, comparable across processes. */
const now = () => performance.timeOrigin + performance.now()

interface Seen {
  method: string
  path: string
  headers: IncomingMessage['headers']
  body: string
  time: number
}

interface SiteOptions {
  /** Paths (without the query) that answer 404, like an endpoint this version does not have. */
  missing?: string[]
  /** The `total` of the services list (absent by default). */
  total?: number
  /** Form tickets and submissions answered before the form throttle answers 429 (default none). */
  formLimit?: number
  /** Paths (with the query) and the error status each answers. */
  errors?: Record<string, number>
  /** The `<url>` elements of every collection sitemap chunk (default: a JSON answer, none). */
  sitemapUrls?: number
  /** Paths (with the query) answered as cache hits, whatever the request carries. */
  hits?: string[]
  /** The entries a search of the collection through the API finds (default 30). */
  searchHits?: number
}

/** Where the fake tail signals it is up (FAKE_TAIL_READY_URL); not a request of the suite. */
const TAIL_READY_PATH = '/__fake-tail-ready'
/** How long the fake site holds the purge for that signal: well below the 30 s test timeout. */
const TAIL_READY_MS = 15_000
/** What the fake site answers, and `suite` throws, when the fake tail never signalled. */
const TAIL_NEVER_READY = `fake tail never signalled ready (${TAIL_READY_PATH}) within ${TAIL_READY_MS / 1000} s`

/**
 * A fake Nilpress site: one published `services` entry, ticketed media uploads (a ticket, a
 * 204 per PUT, an item per complete), the cache purge, and 200 for everything else.
 *
 * It answers the cache purge only once the fake tail has signalled (TAIL_READY_PATH) that it
 * runs. The suite starts the tail just before its first round, and a round starts with the
 * purge; with the waits scaled to 0, nothing else gives the tail, a fresh Node process, time to
 * start before the suite sends, or stops it. A tail stopped before it is up has logged nothing
 * and written no event. (A real run waits 10 s for wrangler tail, which in JSON format prints
 * no sign that it is connected.) Without the signal it answers the purge 500 after
 * TAIL_READY_MS, so the suite stops its tail and `suite` fails with TAIL_NEVER_READY.
 */
async function fakeSite(opts: SiteOptions = {}) {
  const seen: Seen[] = []
  let media = 0
  let uploads = 0
  let formRequests = 0
  let tailUp = () => {}
  const tailReady = new Promise<void>((done) => {
    tailUp = done
  })
  let tailMissed = false
  /** True once the tail is up, false when TAIL_READY_MS pass first. */
  const tailIsUp = () =>
    new Promise<boolean>((done) => {
      const timer = setTimeout(() => done(false), TAIL_READY_MS)
      void tailReady.then(() => {
        clearTimeout(timer)
        done(true)
      })
    })
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    const answer = async () => {
      const path = req.url ?? ''
      const method = req.method ?? ''
      if (method === 'POST' && path === TAIL_READY_PATH) {
        tailUp()
        res.writeHead(204)
        return res.end()
      }
      seen.push({
        method,
        path,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        time: now(),
      })
      const reply = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers })
        res.end(body === undefined ? undefined : JSON.stringify(body))
      }
      if (method === 'POST' && path === '/api/v1/system/cache/purge' && !(await tailIsUp())) {
        tailMissed = true
        return reply(500, { error: { code: 'fake_tail', message: TAIL_NEVER_READY } })
      }
      const site = `http://${req.headers.host}`
      const error = opts.errors?.[path]
      if (error !== undefined) return reply(error, { error: { code: 'x', message: 'Error' } })
      if (opts.missing?.includes(path.split('?')[0] as string)) {
        return reply(404, { error: { code: 'not_found', message: 'Not found' } })
      }
      if (
        method === 'GET' &&
        opts.sitemapUrls !== undefined &&
        /^\/sitemap-[^/?]+\.xml$/.test(path)
      ) {
        const url = (n: number) => `<url><loc>${site}/services/s-${n}</loc></url>`
        const urls = Array.from({ length: opts.sitemapUrls }, (_, n) => url(n)).join('')
        res.writeHead(200, { 'content-type': 'application/xml' })
        return res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset>${urls}</urlset>`)
      }
      if (method === 'GET' && path === '/api/v1/collections/services?limit=1') {
        const total = opts.total === undefined ? {} : { total: opts.total }
        return reply(200, {
          items: [{ id: 'e-1', fields: { title: 'Web Design' } }],
          next: null,
          ...total,
        })
      }
      if (method === 'GET' && path.startsWith('/api/v1/collections/services?q=')) {
        const items = Array.from({ length: opts.searchHits ?? 30 }, (_, n) => ({ id: `e-${n}` }))
        return reply(200, { items, next: null })
      }
      if (method === 'GET' && path === '/api/v1/collections/services/e-1/preview-url') {
        return reply(200, {
          path: '/services/web-design?preview=1',
          livePath: '/services/web-design',
        })
      }
      if (method === 'POST' && path === '/api/v1/collections/services') {
        return reply(201, { id: 'bench-entry' })
      }
      if (method === 'POST' && path === '/api/v1/media/uploads') {
        uploads++
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          kind: string
          variants?: { width: number }[]
        }
        const names =
          body.kind === 'image'
            ? (body.variants ?? []).map((v) => `w${v.width}.webp`)
            : ['nilpress-bench.pdf']
        return reply(201, {
          id: `upload-${uploads}`,
          ticket: `ticket-${uploads}`,
          files: names.map((name) => ({
            name,
            url: `/api/v1/media/uploads/upload-${uploads}/${name}`,
          })),
        })
      }
      if (method === 'PUT' && path.startsWith('/api/v1/media/uploads/')) return reply(204)
      const formUploads = /^\/forms\/([^/]+)\/uploads$/.exec(path)
      if (method === 'POST' && (formUploads !== null || /^\/forms\/[^/]+$/.test(path))) {
        formRequests++
        if (opts.formLimit !== undefined && formRequests > opts.formLimit) {
          return reply(429, { error: { code: 'too_many_attempts', message: 'Too many' } })
        }
      }
      if (method === 'POST' && formUploads !== null) {
        uploads++
        return reply(201, {
          ticket: `form-ticket-${uploads}`,
          submissionId: `sub-${uploads}`,
          files: [
            { field: 'photos', n: 1, url: `/forms/${formUploads[1]}/uploads/sub-${uploads}/1` },
          ],
        })
      }
      if (method === 'PUT' && /^\/forms\/[^/]+\/uploads\/[^/]+\/1$/.test(path)) return reply(204)
      if (method === 'POST' && /^\/forms\/[^/]+$/.test(path)) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { _attachments?: string }
        const id = body._attachments?.replace('form-ticket-', 'sub-') ?? 'sub-text'
        return reply(201, { id, redirect: null })
      }
      if (method === 'POST' && /^\/api\/v1\/media\/uploads\/[^/]+\/complete$/.test(path)) {
        media++
        return reply(201, {
          id: `media-${media}`,
          url: `${site}/media/media-${media}/file`,
          variants: [
            { width: 16, height: 16, url: `${site}/media/media-${media}/w16.webp`, size: 64 },
          ],
        })
      }
      if (method === 'POST' && path === '/api/v1/system/cache/purge') {
        return reply(200, { mode: 'purge', purged: true, queued: 0 })
      }
      if (method === 'POST' && path === '/api/v1/auth/salt') {
        return reply(200, { salt: SALT, iterations: 600000, algorithm: 'pbkdf2-sha256' })
      }
      if (method === 'POST' && path === '/api/v1/auth/login') {
        return reply(200, { user: {} }, { 'set-cookie': '__Host-np_session=abc; Path=/' })
      }
      if (method === 'POST' && path === '/api/v1/auth/password') return reply(204)
      if (method === 'DELETE') return reply(204)
      const cache = opts.hits?.includes(path) === true ? 'HIT' : 'MISS'
      return reply(200, {}, { 'x-nilpress-cache': cache })
    }
    req.on('end', () => {
      // A throw in the fake (a bad body, say) answers 500 rather than going unhandled.
      answer().catch((e: unknown) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(`fake site: ${String(e)}`)
      })
    })
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    tailMissed: () => tailMissed,
  }
}

/** `nilpress bench --suite free` on the fake site with the fake wrangler. */
async function suite(
  extra: string[],
  opts: {
    env?: Record<string, string>
    stdin?: Io['stdin']
    site?: SiteOptions
    classes?: string
    /** The tail's events (default the tail-free.json fixture). */
    tail?: string
    /** Edits the project before the run. */
    setup?: (p: TempProject) => Promise<void>
  } = {},
) {
  const p = await makeProject()
  projects.push(p)
  await opts.setup?.(p)
  const s = await fakeSite(opts.site)
  let tailFile = join(FIXTURES, 'tail-free.json')
  if (opts.tail !== undefined) {
    tailFile = join(p.dir, 'tail-events.json')
    await p.write('tail-events.json', opts.tail)
  }
  const fw = fakeWrangler(p.dir)
  const argv = [
    'bench',
    '--suite',
    'free',
    '--remote',
    '--url',
    s.url,
    '--classes',
    opts.classes ?? 'page.item,api.read',
  ]
  const r = await runCli([...argv, ...extra], {
    cwd: p.dir,
    env: {
      ...fw.env,
      NILPRESS_TOKEN: 'np_secret',
      FAKE_TAIL_FILE: tailFile,
      FAKE_TAIL_READY_URL: `${s.url}${TAIL_READY_PATH}`,
      NILPRESS_BENCH_WAIT_SCALE: '0',
      ...opts.env,
    },
    stdin: opts.stdin ?? notATerminal(),
  })
  if (s.tailMissed()) throw new Error(TAIL_NEVER_READY)
  return { r, site: s, calls: await fw.calls() }
}

/**
 * Tail events within the contract: each class once, on a fresh isolate, reading 100 D1 rows
 * per class in the list (100, 200, …) and writing 1, then the 3 cron ticks a run needs.
 */
function cleanTail(...classes: string[]): string {
  const ticks = [1, 2, 3].map((n) =>
    JSON.stringify({
      outcome: 'ok',
      cpuTime: 2,
      exceptions: [],
      logs: [
        {
          message: [
            `nilpress-cron {"version":"0.0.0","job":"idle","isolate":"cccccccc","n":${n},"classN":${n}}`,
          ],
        },
      ],
      event: { cron: '* * * * *', scheduledTime: 0 },
    }),
  )
  return classes
    .map((cls, i) =>
      JSON.stringify({
        outcome: 'ok',
        cpuTime: 3,
        exceptions: [],
        logs: [
          {
            message: [
              `nilpress-bench {"version":"0.0.0","class":"${cls}","isolate":"0000000${i}","n":1,"classN":1}`,
            ],
          },
          { message: [`nilpress-rows {"rowsRead":${100 * (i + 1)},"rowsWritten":1}`] },
        ],
        event: { request: { url: 'https://www.example.com/', method: 'GET', headers: {} } },
      }),
    )
    .concat(ticks)
    .join('\n')
}

describe('bench --suite free', () => {
  it('deploys once per round, after the purge, then sends the focus class first', async () => {
    const { r, site, calls } = await suite(['--rounds', '2', '--yes'])
    expect(r.stderr).toBe('')
    const deploys = calls.filter((c) => c.argv[0] === 'deploy')
    expect(deploys).toHaveLength(2)
    for (const call of calls) expect(call.env.WRANGLER_SEND_METRICS).toBe('false')
    const purges = site.seen.filter((x) => x.path === '/api/v1/system/cache/purge')
    expect(purges).toHaveLength(2)
    const marked = site.seen.filter((x) => x.headers['x-nilpress-bench'] !== undefined)
    const firstAfter = (time: number) => marked.find((x) => x.time > time)
    const [d1, d2] = deploys.map((d) => d.time as number) as [number, number]
    expect(purges[0]?.time).toBeLessThan(d1)
    expect(purges[1]?.time).toBeGreaterThan(d1)
    expect(purges[1]?.time).toBeLessThan(d2)
    expect(firstAfter(d1)?.headers['x-nilpress-bench']).toBe('page.item')
    expect(firstAfter(d1)?.path).toBe('/services/web-design')
    expect(firstAfter(d2)?.headers['x-nilpress-bench']).toBe('api.read')
    // Each class twice per round, one request at a time; the first anonymous, so no token goes
    // along (the second bypasses the cache with the token, see below).
    expect(marked.map((x) => x.headers['x-nilpress-bench'])).toEqual([
      'page.item',
      'page.item',
      'api.read',
      'api.read',
      'api.read',
      'api.read',
      'page.item',
      'page.item',
    ])
    for (const x of marked.filter((_, i) => i % 2 === 0)) {
      expect(x.headers.authorization).toBeUndefined()
    }
    // Every deploy is a new version.
    const nonces = deploys.map((d) => d.argv.find((a) => a.startsWith('NILPRESS_BENCH_NONCE:')))
    expect(new Set(nonces).size).toBe(2)
  })

  it('the second send of a cacheable class bypasses the cache', async () => {
    const { r, site } = await suite(['--rounds', '1', '--yes'], {
      classes: 'page.item,api.read,page.notFound,admin.dashboard',
      tail: cleanTail('page.item', 'api.read', 'page.notFound', 'admin.dashboard'),
    })
    expect(r.code).toBe(0)
    const marked = site.seen.filter((x) => x.headers['x-nilpress-bench'] !== undefined)
    const sends = (cls: string) =>
      marked
        .filter((x) => x.headers['x-nilpress-bench'] === cls)
        .map((x) => ({
          bypass: x.headers['x-nilpress-bench-bypass'],
          authorization: x.headers.authorization,
        }))
    const anonymous = { bypass: undefined, authorization: undefined }
    const bypassed = { bypass: '1', authorization: 'Bearer np_secret' }
    // A cacheable class: its first send may fill the cache, its second renders past it.
    expect(sends('page.item')).toEqual([anonymous, bypassed])
    expect(sends('api.read')).toEqual([anonymous, bypassed])
    // A page never cached, and an admin read: no bypass.
    expect(sends('page.notFound')).toEqual([anonymous, anonymous])
    const token = { bypass: undefined, authorization: 'Bearer np_secret' }
    expect(sends('admin.dashboard')).toEqual([token, token])
  })

  it('leaves out a bypassed send that a site answered from the cache', async () => {
    // A Worker without the bypass serves the second send of a cached page from the cache.
    const { r } = await suite(['--rounds', '1', '--yes'], {
      tail: cleanTail('page.item', 'api.read'),
      site: { hits: ['/services/web-design'] },
    })
    expect(r.stdout).toMatch(
      /page\.item: GET \/services\/web-design came from the cache \(x-nilpress-cache: HIT\): left out\. \(2 times\)/,
    )
  })

  /** A send's tail event: send `id` of the run, `n` on its isolate (`classN` 1 when it is 1). */
  const marked = (cls: string, id: number, n: number, cpuTime: number, classN = n === 1 ? 1 : 2) =>
    JSON.stringify({
      outcome: 'ok',
      cpuTime,
      exceptions: [],
      logs: [
        {
          message: [
            `nilpress-bench {"version":"0.0.0","class":"${cls}","isolate":"0a0a0a0a","n":${n},"classN":${classN}}`,
          ],
        },
      ],
      event: {
        request: {
          url: 'https://www.example.com/',
          method: 'GET',
          headers: { 'x-nilpress-bench': cls, 'x-nilpress-bench-id': String(id) },
        },
      },
    })

  it("judges a bypassed send in its class's repeat only", async () => {
    // Sends 1 and 2 are page.item's (the focus class), the second past the cache; 3 and 4 api.read's.
    const tail = [
      marked('page.item', 1, 1, 3),
      // 9 ms in all: a p90 violation and a pooled one, were it counted.
      marked('page.item', 2, 2, 9),
      cleanTail('api.read'),
    ].join('\n')
    const args = ['--rounds', '1', '--yes', '--out', 'bench.json']
    const { r } = await suite(args, { tail })
    expect(r.stdout).toMatch(/Result: PASS/)
    expect(r.stdout).toMatch(/class\s+n\s+p90\s+cold\s+first\s+warm\s/)
    expect(r.stdout).toMatch(/page\.item\s+1\s+3\s+3\/3\/3\s/)
    expect(r.stdout).toContain('Pooled request samples (2): p50/p90/p99/max 3/3/3/3 ms.')
    const p = projects.at(-1) as TempProject
    const report = JSON.parse(await p.read('bench.json'))
    expect(report.pooled).toEqual({ n: 2, p50: 3, p90: 3, p99: 3, max: 3 })
    // The bypassed 9 ms send is no pooled sample, so none is over 7 ms.
    expect(report.pooledOver7).toBe(0)
    const item = report.classes.find((c: { cls: string }) => c.cls === 'page.item')
    expect(item).toMatchObject({ count: 1, repeat: { n: 1, max: 9 }, all: { n: 1, max: 3 } })
    expect(report.events[1]).toMatchObject({ cls: 'page.item', excluded: false, bypassed: true })
    expect(r.stdout).toContain('Bypassed sends on an isolate new to their class, in no stat: 0.')
    expect(report.unjudgedBypassed).toBe(0)
  })

  it('counts the bypassed sends that no stat judges', async () => {
    // page.item's second send, past the cache, is the first page.item of its isolate (classN 1):
    // not a repeat, so no stat takes it.
    const tail = [
      marked('page.item', 1, 1, 3),
      marked('page.item', 2, 2, 9, 1),
      cleanTail('api.read'),
    ].join('\n')
    const { r } = await suite(['--rounds', '1', '--yes', '--out', 'bench.json'], { tail })
    expect(r.stdout).toContain('Bypassed sends on an isolate new to their class, in no stat: 1.')
    const p = projects.at(-1) as TempProject
    const report = JSON.parse(await p.read('bench.json'))
    expect(report.unjudgedBypassed).toBe(1)
    const item = report.classes.find((c: { cls: string }) => c.cls === 'page.item')
    expect(item).toMatchObject({ count: 1, repeat: null })
  })

  it("nilpressVersion is the deployed version, not the CLI's", async () => {
    const tail = cleanTail('api.read').replaceAll('0.0.0', '9.8.7')
    const { r } = await suite(['--rounds', '1', '--yes', '--out', 'bench.json'], { tail })
    const p = projects.at(-1) as TempProject
    const report = JSON.parse(await p.read('bench.json'))
    expect(report.nilpressVersion).toBe('9.8.7')
    expect(report.workerVersions).toEqual(['9.8.7'])
    expect(VERSION).not.toBe('9.8.7')
    expect(report.cliVersion).toBe(VERSION)
    expect(r.stdout).not.toMatch(/worker version/)
  })

  it('reads the startup time', async () => {
    const { r } = await suite(['--rounds', '1', '--yes'], { env: { FAKE_STARTUP_MS: '412' } })
    expect(r.code).toBe(1)
    expect(r.stdout).toMatch(/startup 412 ms > 300 ms/)
    expect(r.stdout).toMatch(/Result: FAIL/)
  })

  it('stops only the tail it started', async () => {
    const { calls } = await suite(['--rounds', '1', '--yes'])
    const tails = calls.filter((c) => c.argv[0] === 'tail')
    expect(tails).toHaveLength(1)
    expect(tails[0]?.argv).toEqual(['tail', '--format', 'json'])
    const pid = tails[0]?.pid as number
    expect(pid).toBeGreaterThan(0)
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  })

  it('--fresh none deploys nothing', async () => {
    const { calls, site } = await suite(['--rounds', '2', '--fresh', 'none', '--yes'])
    expect(calls.filter((c) => c.argv[0] === 'deploy')).toEqual([])
    expect(calls.filter((c) => c.argv[0] === 'tail')).toHaveLength(1)
    expect(site.seen.filter((x) => x.headers['x-nilpress-bench'] !== undefined)).toHaveLength(8)
  })

  it('asks before deploying without --yes', async () => {
    const { r, calls, site } = await suite(['--rounds', '1'])
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/--yes/)
    expect(calls).toEqual([])
    expect(site.seen).toEqual([])
  })

  it('refuses options it does not take', async () => {
    const p = await makeProject()
    projects.push(p)
    const env = { NILPRESS_TOKEN: 'np_secret' }
    const run = (...args: string[]) => runCli(['bench', ...args], { cwd: p.dir, env })
    const remote = ['--remote', '--url', 'http://127.0.0.1:1']
    expect((await run('--suite', 'paid', ...remote)).code).toBe(2)
    expect((await run('--suite', 'free', '--url', 'http://127.0.0.1:1')).code).toBe(2)
    expect((await run('--rounds', '2', ...remote)).stderr).toMatch(/only with --suite free/)
    const unknown = await run('--suite', 'free', ...remote, '--classes', 'page.item,cron.tick')
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toMatch(/cron\.tick is not requested/)
    const form = await run('--suite', 'free', ...remote, '--classes', 'form.submit')
    expect(form.stderr).toMatch(/form\.submit needs --form/)
  })

  it('passes when every class is within the contract', async () => {
    const { r } = await suite(['--rounds', '1', '--yes'], {
      tail: cleanTail('page.item', 'api.read'),
    })
    expect(r.stdout).toMatch(/Result: PASS/)
    expect(r.code).toBe(0)
    // The D1 rows of each class (p50/max), and of the whole run against the daily quotas.
    expect(r.stdout).toMatch(/page\.item\s.*\s100\/100\n/)
    expect(r.stdout).toMatch(/api\.read\s.*\s200\/200\n/)
    expect(r.stdout).toContain(
      'D1 rows of this run (2 invocations): 300 read, 0.01% of the daily 5,000,000; 2 written, 0.00% of the daily 100,000.',
    )
  })

  it('fails when a class the site serves answers 404', async () => {
    const { r, site } = await suite(['--rounds', '1', '--yes'], {
      tail: cleanTail('page.item', 'api.read'),
      site: { missing: ['/services/web-design'] },
    })
    expect(r.code).toBe(1)
    expect(r.stdout).toMatch(
      /Violations:\n {2}page\.item: GET \/services\/web-design answered 404\n/,
    )
    expect(r.stdout).not.toMatch(/Skipped:/)
    expect(r.stdout).toMatch(/Result: FAIL \(1 violation /)
    // Not sent again once it failed.
    const item = site.seen.filter((x) => x.headers['x-nilpress-bench'] === 'page.item')
    expect(item).toHaveLength(1)
  })

  it('fails a class whose request answers an error, and does not measure it', async () => {
    // The tail has api.read's request (id 3, after page.item's two): a kill on a fresh isolate.
    const killed = JSON.stringify({
      outcome: 'ok',
      cpuTime: 3,
      exceptions: [{ message: 'Worker exceeded CPU time limit.' }],
      logs: [
        {
          message: [
            'nilpress-bench {"version":"0.0.0","class":"api.read","isolate":"dddddddd","n":1,"classN":1}',
          ],
        },
      ],
      event: {
        request: {
          url: 'https://www.example.com/api/v1/collections/services?limit=10',
          method: 'GET',
          headers: { 'x-nilpress-bench': 'api.read', 'x-nilpress-bench-id': '3' },
        },
      },
    })
    const args = ['--rounds', '1', '--yes', '--out', 'bench.json']
    const { r, site } = await suite(args, {
      tail: `${cleanTail('page.item')}\n${killed}`,
      site: { errors: { '/api/v1/collections/services?limit=10': 503 } },
    })
    expect(r.code).toBe(1)
    const p = projects.at(-1) as TempProject
    const report = JSON.parse(await p.read('bench.json'))
    // Its own violation, its kill (left out of the stats, not of the kills), nothing else.
    expect(report.violations).toEqual([
      'api.read: GET /api/v1/collections/services answered 503',
      'api.read: 1 killed (outcome ok)',
    ])
    expect(report.classes).toContainEqual(
      expect.objectContaining({ cls: 'api.read', count: 0, all: null, killed: 1 }),
    )
    // Not sent again once it failed.
    const read = site.seen.filter((x) => x.headers['x-nilpress-bench'] === 'api.read')
    expect(read).toHaveLength(1)
    expect(r.stdout).not.toMatch(/Warnings:/)
  })

  it('skips a list with one page, and says so', async () => {
    const args = ['--rounds', '1', '--yes', '--out', 'bench.json']
    const { r, site } = await suite(args, {
      classes: 'page.list,api.read',
      tail: cleanTail('api.read'),
      site: { total: 5 },
    })
    expect(r.stdout).toMatch(/Result: PASS/)
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/page\.list: skipped \(the services list has one page/)
    expect(site.seen.some((x) => x.headers['x-nilpress-bench'] === 'page.list')).toBe(false)
    const p = projects.at(-1) as TempProject
    const report = JSON.parse(await p.read('bench.json'))
    expect(Object.keys(report.skipped)).toEqual(['page.list'])
    expect(report).toMatchObject({ rounds: 1, violations: [], startupMs: [12] })
    expect(report.rows).toEqual({ invocations: 1, read: 100, written: 1 })
    expect(report.classes).toContainEqual(
      expect.objectContaining({ cls: 'api.read', rowsRead: { n: 1, p50: 100, max: 100 } }),
    )
  })

  it('fails form.ticket when the site does not serve form uploads', async () => {
    const args = ['--rounds', '1', '--yes', '--form', 'quote-request']
    const { r } = await suite(args, {
      classes: 'form.ticket,api.read',
      tail: cleanTail('api.read'),
      site: { missing: ['/forms/quote-request/uploads'] },
    })
    expect(r.code).toBe(1)
    expect(r.stdout).toMatch(/form\.ticket: POST \/forms\/quote-request\/uploads answered 404/)
  })

  it('sends form.put as ticketed PUTs, then submits each upload and deletes it', async () => {
    const args = ['--rounds', '1', '--yes', '--form', 'quote-request']
    const { r, site } = await suite(args, {
      classes: 'form.ticket,form.put,api.read',
      tail: cleanTail('form.ticket', 'form.put', 'api.read'),
    })
    expect(r.code).toBe(0)
    const tickets = site.seen.filter(
      (x) => x.method === 'POST' && x.path === '/forms/quote-request/uploads',
    )
    // Two for form.ticket (its focus round), one prepared for form.put (its one extra sample).
    expect(tickets).toHaveLength(3)
    expect(JSON.parse(tickets[0]?.body as string)).toEqual({
      files: [{ field: 'photos', filename: 'nilpress-bench', size: 5 * 1024 * 1024 }],
      turnstileToken: 'XXXX.DUMMY.TOKEN.XXXX',
    })
    const puts = site.seen.filter((x) => x.method === 'PUT' && x.path.startsWith('/forms/'))
    expect(puts.map((x) => x.headers['x-nilpress-bench'])).toEqual(['form.put'])
    expect(puts[0]?.headers['x-nilpress-ticket']).toMatch(/^form-ticket-\d+$/)
    expect(puts[0]?.headers['content-length']).toBe(String(5 * 1024 * 1024))
    // A JPEG, the field's first accepted type.
    expect(puts[0]?.body.charCodeAt(0)).toBe(0xfffd)
    const submits = site.seen.filter(
      (x) => x.method === 'POST' && x.path === '/forms/quote-request',
    )
    expect(submits.map((x) => JSON.parse(x.body)._attachments)).toEqual(
      puts.map((x) => x.headers['x-nilpress-ticket']),
    )
    const deletes = site.seen.filter(
      (x) => x.method === 'DELETE' && x.path.includes('/submissions/'),
    )
    expect(deletes.map((x) => x.path)).toEqual(
      submits.map(
        (x) =>
          `/api/v1/forms/quote-request/submissions/${JSON.parse(x.body)._attachments.replace('form-ticket-', 'sub-')}`,
      ),
    )
  })

  it('keeps every form send of a run under the throttle, whatever the rounds', async () => {
    const args = ['--rounds', '6', '--yes', '--form', 'quote-request']
    const { r, site } = await suite(args, {
      classes: 'form.ticket,form.put,form.submit,api.read',
      tail: cleanTail('form.ticket', 'form.put', 'form.submit', 'api.read'),
    })
    expect(r.code).toBe(0)
    const sent = (cls: string) =>
      site.seen.filter((x) => x.headers['x-nilpress-bench'] === cls).length
    expect(sent('api.read')).toBe(12)
    // The counted sends: every ticket request (form.ticket, and form.put's) and every
    // submission without a ticket. All six rounds run within seconds, so at most 9 in all.
    const counted = site.seen.filter(
      (x) =>
        x.method === 'POST' &&
        x.path.startsWith('/forms/') &&
        !(x.path === '/forms/quote-request' && x.body.includes('_attachments')),
    )
    expect(counted).toHaveLength(9)
    expect(sent('form.ticket') + sent('form.put') + sent('form.submit')).toBe(9)
    // Deferred sends are not warnings.
    expect(r.stdout).not.toMatch(/Warnings:/)
  })

  it('list pages are clamped to the Free page cap', () => {
    expect(SUITE_LIST_MAX_PAGE).toBe(FREE_LIST_MAX_PAGE)
    // A list with more pages than the cap shows them only up to the cap on Free.
    expect(listPageCount(100 * 36, 36, 'free')).toBe(FREE_LIST_MAX_PAGE)
    expect(listPageCount(100 * 36, 36, 'paid')).toBe(100)
    expect(listPageCount(2 * 36, 36, 'free')).toBe(2)
    expect(listPageCount(2 * 36 + 1, 36, 'free')).toBe(3)
    expect(listPageCount(0, 36, 'free')).toBe(1)
  })

  describe('FormLimiter', () => {
    const FORMS = ['form.ticket', 'form.put', 'form.submit']
    const ROUND_MS = 100_000
    /** 25 rounds of 100 s: every counted send with its time, in order. */
    function simulate(rounds: number) {
      let clock = 0
      const limiter = new FormLimiter(() => clock)
      const sends: { cls: string; at: number }[] = []
      for (let round = 0; round < rounds; round++) {
        clock = round * ROUND_MS
        const focus = FORMS[round % FORMS.length] as string
        const order = [
          ...FORMS.slice(round % FORMS.length),
          ...FORMS.slice(0, round % FORMS.length),
        ]
        for (const [cls, n] of limiter.plan(order, focus)) {
          for (let i = 0; i < n; i++) {
            limiter.sent(cls)
            sends.push({ cls, at: clock })
          }
        }
      }
      return sends
    }

    it('never more than 9 form sends in any 10 minutes', () => {
      const sends = simulate(25)
      for (const s of sends) {
        const window = sends.filter((x) => x.at <= s.at && x.at > s.at - 600_000)
        expect(window.length).toBeLessThanOrEqual(9)
      }
    })

    it('each form class gets at least 10 samples over 25 rounds of 100 s', () => {
      const sends = simulate(25)
      for (const cls of FORMS) {
        expect(sends.filter((s) => s.cls === cls).length).toBeGreaterThanOrEqual(10)
      }
    })

    it('stamps a send with the time it is made, not the time it was planned', () => {
      let clock = 0
      const limiter = new FormLimiter(() => clock)
      // Three rounds planned at 0 s fill the window's 9 sends: 4 + 4 + 1 (the first two focus
      // classes get their pair and the others one send each; the third has room for one).
      const total = (m: Map<string, number>) => [...m.values()].reduce((x, y) => x + y, 0)
      const planned = [limiter.plan(FORMS, FORMS[0]), limiter.plan(FORMS, FORMS[1])].concat(
        limiter.plan(FORMS, FORMS[2]),
      )
      expect(planned.map(total)).toEqual([4, 4, 1])
      // Each is made 60 s after the one before.
      for (const m of planned) {
        for (const [cls, n] of m) {
          for (let i = 0; i < n; i++) {
            clock += 60_000
            limiter.sent(cls)
          }
        }
      }
      // The first send was made at 60 s, so it still counts at 659 s but not at 660 s.
      clock = 659_000
      expect(total(limiter.plan(FORMS, undefined))).toBe(0)
      clock = 660_000
      expect(total(limiter.plan(FORMS, undefined))).toBe(1)
    })
  })

  it('reports a form throttle answer as a warning, not a measurement', async () => {
    const args = ['--rounds', '1', '--yes', '--form', 'quote-request']
    const { r, site } = await suite(args, {
      classes: 'form.submit,api.read',
      tail: cleanTail('form.submit', 'api.read'),
      site: { formLimit: 1 },
    })
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(
      /form\.submit: POST \/forms\/quote-request answered 429, the form throttle/,
    )
    expect(r.stdout).toMatch(/left out, not a measurement/)
    expect(r.stdout).not.toMatch(/Violations:/)
    expect(site.seen.filter((x) => x.headers['x-nilpress-bench'] === 'form.submit')).toHaveLength(2)
  })

  it('--item chooses the page.item path, and rejects anything but a site path', async () => {
    const { r, site } = await suite(['--rounds', '1', '--yes', '--item', '/services/worst-case'], {
      tail: cleanTail('page.item', 'api.read'),
    })
    expect(r.code).toBe(0)
    const item = site.seen.filter((x) => x.headers['x-nilpress-bench'] === 'page.item')
    expect(item.map((x) => x.path)).toEqual(['/services/worst-case', '/services/worst-case'])
    expect(site.seen.some((x) => x.path.endsWith('/preview-url'))).toBe(false)
    const p = await makeProject()
    projects.push(p)
    const bad = await runCli(
      [
        'bench',
        '--suite',
        'free',
        '--remote',
        '--url',
        'http://127.0.0.1:1',
        '--item',
        'services/x',
      ],
      { cwd: p.dir, env: { NILPRESS_TOKEN: 'np_secret' } },
    )
    expect(bad.code).toBe(2)
    expect(bad.stderr).toMatch(/--item: services\/x is not a site path/)
  })

  it('--sitemap measures the given chunk and records a chunk below sitemapChunk URLs as lighter', async () => {
    const chunk = '/sitemap-services-en-2.xml'
    const run = (urls: number) =>
      suite(['--rounds', '1', '--yes', '--sitemap', chunk, '--out', 'bench.json'], {
        classes: 'crawl.sitemap,api.read',
        tail: cleanTail('crawl.sitemap', 'api.read'),
        site: { sitemapUrls: urls },
      })
    // The Free profile's sitemapChunk is 250: a chunk of 249 URLs is not a full one.
    const { r, site } = await run(249)
    expect(r.code).toBe(0)
    const sitemaps = site.seen.filter((x) => x.path.startsWith('/sitemap-'))
    // Once unmarked, before the tail and the first round, then the two measured requests.
    expect(sitemaps.map((x) => [x.path, x.headers['x-nilpress-bench'] ?? null])).toEqual([
      [chunk, null],
      [chunk, 'crawl.sitemap'],
      [chunk, 'crawl.sitemap'],
    ])
    const lighter =
      'crawl.sitemap: /sitemap-services-en-2.xml holds 249 URLs, fewer than sitemapChunk (250): it measures less than a full chunk.'
    // Measuring less is no warning: the report lists it, and a gate of the run is incomplete.
    expect(r.stdout).toContain(
      `Lighter than the worst case (a gate of this run is incomplete):\n  ${lighter}\n`,
    )
    expect(r.stdout).not.toMatch(/Warnings:/)
    const report = async () => JSON.parse(await (projects.at(-1) as TempProject).read('bench.json'))
    expect((await report()).lighter).toEqual([lighter])
    const full = await run(250)
    expect(full.r.code).toBe(0)
    expect(full.r.stdout).not.toMatch(/Warnings:|Lighter/)
    expect((await report()).lighter).toEqual([])
    const p = await makeProject()
    projects.push(p)
    const bad = await runCli(
      ['bench', '--suite', 'free', '--remote', '--url', 'http://127.0.0.1:1', '--sitemap', 'x.xml'],
      { cwd: p.dir, env: { NILPRESS_TOKEN: 'np_secret' } },
    )
    expect(bad.code).toBe(2)
    expect(bad.stderr).toMatch(/--sitemap: x\.xml is not a site path/)
  })

  it('page.search uses --search and records fewer hits than searchResults as lighter', async () => {
    const searchTheme = async (p: TempProject) => {
      await p.edit('theme/index.tsx', (t) =>
        t.replace(
          '    home: {',
          "    search: { path: { en: '/search' }, view: () => <h1>Search</h1> },\n    home: {",
        ),
      )
    }
    const run = (hits: number, extra: string[] = []) =>
      suite(['--rounds', '1', '--yes', '--out', 'bench.json', ...extra], {
        classes: 'page.search,api.read',
        tail: cleanTail('page.search', 'api.read'),
        site: { searchHits: hits },
        setup: searchTheme,
      })
    // The Free profile's searchResults is 30: 29 hits is not a full page of results.
    const { r, site } = await run(29)
    expect(r.code).toBe(0)
    const searches = site.seen.filter((x) => x.path.startsWith('/search'))
    // The default term is the first word of the first published entry's title; the second send
    // repeats it, which finds the same results under another cache key: no bypass.
    expect(searches.map((x) => x.path)).toEqual(['/search?q=Web', '/search?q=Web%20Web'])
    expect(searches.map((x) => x.headers['x-nilpress-bench-bypass'] ?? null)).toEqual([null, null])
    expect(searches.map((x) => x.headers.authorization ?? null)).toEqual([null, null])
    // The count is read once through the API, unmarked, so it is no sample.
    const counts = site.seen.filter((x) => x.path.startsWith('/api/v1/collections/services?q='))
    expect(counts.map((x) => [x.path, x.headers['x-nilpress-bench'] ?? null])).toEqual([
      ['/api/v1/collections/services?q=Web&limit=30&count=false', null],
    ])
    const lighter =
      'page.search: "Web" matches 29 entries of services, fewer than searchResults (30): it renders less than a full page of results (pass --search).'
    expect(r.stdout).toContain(
      `Lighter than the worst case (a gate of this run is incomplete):\n  ${lighter}\n`,
    )
    expect(r.stdout).not.toMatch(/Warnings:/)
    const report = async () => JSON.parse(await (projects.at(-1) as TempProject).read('bench.json'))
    expect((await report()).lighter).toEqual([lighter])
    const full = await run(30, ['--search', 'plumbing'])
    expect(full.r.stdout).not.toMatch(/Warnings:|Lighter/)
    expect((await report()).lighter).toEqual([])
    expect(full.site.seen.filter((x) => x.path.startsWith('/search')).map((x) => x.path)).toEqual([
      '/search?q=plumbing',
      '/search?q=plumbing%20plumbing',
    ])
  })

  it('judges both page.search sends of a round: neither is bypassed', async () => {
    const searchTheme = async (p: TempProject) => {
      await p.edit('theme/index.tsx', (t) =>
        t.replace(
          '    home: {',
          "    search: { path: { en: '/search' }, view: () => <h1>Search</h1> },\n    home: {",
        ),
      )
    }
    // Sends 1 and 2 are page.search's (the focus class): 3 ms, then 6 ms on the same isolate.
    const tail = [
      marked('page.search', 1, 1, 3),
      marked('page.search', 2, 2, 6),
      cleanTail('api.read'),
    ].join('\n')
    const { r, site } = await suite(['--rounds', '2', '--yes', '--out', 'bench.json'], {
      classes: 'page.search,api.read',
      tail,
      setup: searchTheme,
    })
    expect(r.code).toBe(0)
    // Every round sends the term, then the term twice, each a render of its own cache key.
    const searches = site.seen.filter((x) => x.headers['x-nilpress-bench'] === 'page.search')
    expect(searches.map((x) => x.path)).toEqual([
      '/search?q=Web',
      '/search?q=Web%20Web',
      '/search?q=Web',
      '/search?q=Web%20Web',
    ])
    for (const x of searches) {
      expect(x.headers['x-nilpress-bench-bypass']).toBeUndefined()
      expect(x.headers.authorization).toBeUndefined()
    }
    const p = projects.at(-1) as TempProject
    const report = JSON.parse(await p.read('bench.json'))
    expect(report.events.slice(0, 2)).toMatchObject([
      { cls: 'page.search', excluded: false, bypassed: false },
      { cls: 'page.search', excluded: false, bypassed: false },
    ])
    // Both are samples of the class's p90 and of the pooled statistic.
    const search = report.classes.find((c: { cls: string }) => c.cls === 'page.search')
    expect(search).toMatchObject({ count: 2, all: { n: 2, max: 6 } })
  })

  it('sends auth.salt to POST /auth/salt', async () => {
    const { site } = await suite(['--rounds', '1', '--yes'], { classes: 'auth.salt,api.read' })
    const salts = site.seen.filter((x) => x.headers['x-nilpress-bench'] === 'auth.salt')
    expect(salts.map((x) => `${x.method} ${x.path}`)).toEqual(
      Array(2).fill('POST /api/v1/auth/salt'),
    )
  })

  it('--login derives one key, logs in with it and changes the password with the key', async () => {
    const { r, site } = await suite(
      ['--rounds', '2', '--yes', '--login', '--email', 'a@example.com', '--password-stdin'],
      {
        classes: 'auth.login,auth.reauth',
        tail: cleanTail('auth.login', 'auth.reauth'),
        stdin: piped('a-very-secret-password\n'),
      },
    )
    expect(r.code).toBe(0)
    const auth = site.seen.filter((x) => /^\/api\/v1\/auth\/(salt|login|password)$/.test(x.path))
    const bodies = (path: string) =>
      auth.filter((x) => x.path === path).map((x) => JSON.parse(x.body) as Record<string, string>)
    const logins = bodies('/api/v1/auth/login')
    const changes = bodies('/api/v1/auth/password')
    expect(auth[0]?.path).toBe('/api/v1/auth/salt')
    expect(logins.length).toBeGreaterThan(0)
    expect(changes.length).toBeGreaterThan(0)
    expect(logins[0]).toEqual({ email: 'a@example.com', key: expect.stringMatching(/^[\w-]{43}$/) })
    expect(Object.keys(changes[0] ?? {}).sort()).toEqual(['currentKey', 'newKey', 'newSalt'])
    expect(changes[0]?.currentKey).toBe(logins[0]?.key)
    expect(r.stdout + JSON.stringify(auth.map((x) => x.body))).not.toContain(
      'a-very-secret-password',
    )
    // After a change a login uses the key of the new salt.
    const firstChange = auth.findIndex((x) => x.path === '/api/v1/auth/password')
    const later = auth
      .slice(firstChange)
      .filter((x) => x.path === '/api/v1/auth/login')
      .map((x) => (JSON.parse(x.body) as { key: string }).key)
    expect(later.length).toBeGreaterThan(0)
    for (const key of later) expect(key).toBe(changes[0]?.newKey)
  })

  it('deletes what it created', async () => {
    const { site } = await suite(['--rounds', '1', '--yes'])
    const deleted = site.seen.filter((x) => x.method === 'DELETE').map((x) => x.path)
    expect(deleted).toContain('/api/v1/collections/services/bench-entry')
    expect(deleted).toContain('/api/v1/media/media-1?force=1')
    expect(deleted).toContain('/api/v1/media/media-2?force=1')
    const completed = site.seen.filter((x) => x.method === 'POST' && x.path.endsWith('/complete'))
    expect(completed).toHaveLength(2)
    // No multipart upload anywhere.
    expect(site.seen.filter((x) => x.path === '/api/v1/media')).toEqual([])
  })

  it('uploads media with tickets and completes the uploads media.put leaves open', async () => {
    const { site } = await suite(['--rounds', '1', '--yes'], {
      classes: 'media.ticket,media.put,media.complete',
      tail: cleanTail('media.ticket', 'media.put', 'media.complete'),
    })
    const marked = (cls: string) => site.seen.filter((x) => x.headers['x-nilpress-bench'] === cls)
    expect(marked('media.ticket').map((x) => `${x.method} ${x.path}`)).toEqual(
      Array(2).fill('POST /api/v1/media/uploads'),
    )
    const puts = marked('media.put')
    expect(puts).toHaveLength(2)
    for (const put of puts) {
      expect(put.method).toBe('PUT')
      expect(put.path).toMatch(/^\/api\/v1\/media\/uploads\/upload-\d+\/nilpress-bench\.pdf$/)
      expect(put.headers['x-nilpress-ticket']).toMatch(/^ticket-\d+$/)
      expect(put.headers['content-length']).toBe(String(5 * 1024 * 1024))
      expect(put.headers.authorization).toBeUndefined()
    }
    expect(marked('media.complete').map((x) => x.path)).toEqual([
      expect.stringMatching(/\/complete$/),
      expect.stringMatching(/\/complete$/),
    ])
    // The two uploads media.put sent files to are completed after the round, then deleted
    // with every other item the suite made (two bench items, two media.complete items).
    const putIds = puts.map((x) => x.path.split('/')[5])
    const completes = site.seen.filter((x) => x.method === 'POST' && x.path.endsWith('/complete'))
    for (const id of putIds) {
      expect(completes.some((x) => x.path === `/api/v1/media/uploads/${id}/complete`)).toBe(true)
    }
    const deleted = site.seen.filter((x) => x.method === 'DELETE').map((x) => x.path)
    for (let n = 1; n <= completes.length; n++) {
      expect(deleted).toContain(`/api/v1/media/media-${n}?force=1`)
    }
    expect(completes).toHaveLength(6)
  })
})
