import { randomBytes } from 'node:crypto'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { EndpointClassId, ResolvedCollection } from '@nilpress/core'
import {
  analyzeTail,
  BENCH_BYPASS_HEADER,
  BENCH_HEADER,
  BENCH_ID_HEADER,
  benchFetch,
  type ClassReport,
  contractViolations,
  deriveLoginKeys,
  FREE_D1_DAILY,
  loginPassword,
  REQUEST_CLASS_IDS,
  type RequestClassId,
  type RowStats,
  type Stats,
  type SuiteReport,
} from './bench.ts'
import type { Io } from './cli.ts'
import { loadProject, type Project } from './config.ts'
import { ProjectError, UsageError } from './errors.ts'
import { sendableOrigin } from './origin.ts'
import { confirm } from './prompt.ts'
import { type StreamingWrangler, spawnWrangler, streamWrangler } from './wrangler.ts'

// This module and bench.ts import each other: nothing at this module's top level may use what
// bench.ts exports (bench.ts is evaluated after this module).

export interface FreeSuiteOptions {
  /** The site, e.g. `https://staging.example.com`. */
  origin: string
  /** An API token with `settings.manage` and the measured collection's rights. */
  token: string
  rounds: number
  /** `deploy`: every round deploys a new version first, so it starts on fresh isolates. */
  fresh: 'deploy' | 'none'
  /** The request classes to measure, in rotation order. */
  classes: EndpointClassId[]
  /** The collection of the bench entry and of the page and API reads. */
  collection: string
  /** The path of the `page.item` request (default: the first published entry of the collection). */
  item?: string
  /**
   * The path of the `crawl.sitemap` request (default: the first chunk of the collection's
   * sitemap in the default locale). Checked once before the run: the report's `lighter` names it
   * when it holds fewer than `limits.sitemapChunk` URLs.
   */
  sitemap?: string
  /**
   * The term `page.search` searches (default: the first word of the title of the collection's
   * first published entry). Checked once before the run: the report's `lighter` names it when it
   * finds fewer entries in the collection than `limits.searchResults`.
   */
  search?: string
  form?: string
  email?: string
  password?: string
  /** A file for the JSON report. */
  out?: string
  yes: boolean
  /** The site root, where wrangler runs. */
  cwd: string
}

/** The options `bench --suite free` adds to `bench` (parsed together with bench's own). */
export const FREE_SUITE_OPTIONS = {
  rounds: { type: 'string' },
  fresh: { type: 'string' },
  classes: { type: 'string' },
  collection: { type: 'string' },
  item: { type: 'string' },
  sitemap: { type: 'string' },
  search: { type: 'string' },
  form: { type: 'string' },
  out: { type: 'string' },
  yes: { type: 'boolean' },
} as const

/** Waits of one round, in ms (scaled by `NILPRESS_BENCH_WAIT_SCALE`, which tests set to 0). */
const WAIT = {
  /** After the purge, so the purge settles before the deploy. */
  afterPurge: 5_000,
  /** After the deploy, so the new version serves every request. */
  afterDeploy: 10_000,
  /** Between two requests: one at a time, so the tail does not sample them away. */
  betweenRequests: 1_000,
  /** After the tail starts, and before it stops (its events arrive a few seconds late). */
  tail: 10_000,
}
/**
 * The classes whose requests count against the form throttle (10 per 10 minutes per address and
 * form): ticket requests and submissions. form.put's ticket request counts (its PUT does not),
 * and so does a form.submit; the submission of a form.put upload, which carries its ticket, does
 * not.
 */
const FORM_CLASSES: ReadonlySet<string> = new Set(['form.ticket', 'form.put', 'form.submit'])

/** Counted form sends the suite allows itself per `FORM_WINDOW_MS`: the server's 10, less one. */
export const FORM_SENDS_PER_WINDOW = 9
/** The server's form throttle window (a fixed window of 10 minutes from its first send). */
export const FORM_WINDOW_MS = 600_000

/**
 * Paces the form sends of a run under the server's form throttle: at most
 * `FORM_SENDS_PER_WINDOW` counted sends in any trailing `FORM_WINDOW_MS`, shared by every form
 * class, so that no window of the server's holds more than the throttle lets through.
 *
 * `plan` reserves the sends a round may make, fewest sent so far first, so that no class starves
 * the others; `sent` re-stamps a reservation with the time the request is actually made (a
 * round's requests follow its plan by minutes, and a later stamp only ever frees room later).
 */
export class FormLimiter {
  private readonly now: () => number
  private readonly stamps: { at: number }[] = []
  private readonly pending = new Map<string, { at: number }[]>()
  private readonly planned = new Map<string, number>()
  private readonly focused = new Set<string>()

  // A field, not a parameter property: Node runs this source with type stripping only.
  constructor(now: () => number) {
    this.now = now
  }

  /**
   * How many sends each class of `order` makes this round (0 when the window is full). The
   * `focus` class, when it has not had its focus round, goes first and gets its pair if the room
   * allows; every other class gets one send, the one with the fewest sends so far first.
   */
  plan(order: readonly string[], focus: string | undefined): Map<string, number> {
    const now = this.now()
    for (let i = this.stamps.length - 1; i >= 0; i--) {
      if (now - (this.stamps[i] as { at: number }).at >= FORM_WINDOW_MS) this.stamps.splice(i, 1)
    }
    let room = FORM_SENDS_PER_WINDOW - this.stamps.length
    const count = (cls: string) => this.planned.get(cls) ?? 0
    const first = (cls: string) => (cls === focus && !this.focused.has(cls) ? 0 : 1)
    const ranked = order
      .map((cls, i) => ({ cls, i }))
      .sort((a, b) => first(a.cls) - first(b.cls) || count(a.cls) - count(b.cls) || a.i - b.i)
    const sends = new Map<string, number>(order.map((cls) => [cls, 0]))
    for (const { cls } of ranked) {
      const n = first(cls) === 0 && room >= 2 ? 2 : Math.min(1, room)
      if (n === 2) this.focused.add(cls)
      room -= n
      sends.set(cls, n)
      for (let i = 0; i < n; i++) {
        const stamp = { at: now }
        this.stamps.push(stamp)
        const queue = this.pending.get(cls) ?? []
        queue.push(stamp)
        this.pending.set(cls, queue)
      }
      this.planned.set(cls, count(cls) + n)
    }
    return sends
  }

  /** A counted request of `cls` is made now. */
  sent(cls: string): void {
    const stamp = this.pending.get(cls)?.shift()
    if (stamp !== undefined) stamp.at = this.now()
    else this.stamps.push({ at: this.now() })
  }
}
/**
 * The classes the edge cache serves on a repeat (pages, crawl documents, the anonymous API read):
 * their second request of a round carries the bench bypass, so that it is a render, not a hit.
 * Not page.hit (a hit is what it measures), nor page.notFound (never cached), nor page.search:
 * its second request repeats the term, another cache key with the same results (`SPECS`), so
 * both are renders a visitor could cause and both are judged.
 */
const CACHED_CLASSES: ReadonlySet<string> = new Set([
  'page.static',
  'page.item',
  'page.list',
  'crawl.sitemap',
  'crawl.feed',
  'api.read',
])
/** How long a stopped tail may take to exit before it gets SIGKILL (not scaled). */
const TAIL_STOP_MS = 10_000

const PDF_BYTES = 5 * 1024 * 1024
const IMAGE_BYTES = 64
/** The bench image's two variants, largest first (16 pixels is the narrowest allowed). */
const IMAGE_WIDTHS = [32, 16]
/** Cloudflare's dummy Turnstile token: the always-pass test secret accepts it. */
const TURNSTILE_TEST_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX'
const BENCH_EMAIL = 'bench@example.com'
/** Theme list routes show this many entries per page unless they set `perPage` (core's default). */
const DEFAULT_PER_PAGE = 20

/** A 64-byte WebP header (RIFF … WEBP VP8 ), enough for the type sniffer. */
function webpBytes(): Uint8Array {
  const bytes = new Uint8Array(IMAGE_BYTES)
  bytes.set(new TextEncoder().encode('RIFF'), 0)
  new DataView(bytes.buffer).setUint32(4, IMAGE_BYTES - 8, true)
  bytes.set(new TextEncoder().encode('WEBPVP8 '), 8)
  return bytes
}

/** A 5 MiB file that starts with a PDF header. */
function pdfBytes(): Uint8Array {
  const bytes = new Uint8Array(PDF_BYTES)
  bytes.set(new TextEncoder().encode('%PDF-1.4\n'), 0)
  bytes.set(new TextEncoder().encode('\n%%EOF\n'), PDF_BYTES - 7)
  return bytes
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const hex = (bytes: number) => randomBytes(bytes).toString('hex')
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

type Auth = 'none' | 'token' | 'session'

interface Req {
  method: string
  path: string
  auth: Auth
  json?: unknown
  body?: Uint8Array
  headers?: Record<string, string>
}

interface Reply {
  status: number
  cache: string | null
  /** The body parsed as JSON, or null. */
  body: unknown
  /** The body as text. */
  text: string
  setCookies: string[]
}

/** How the suite requests one endpoint class. */
interface ClassSpec {
  /**
   * Why this site has nothing to measure for the class (no request is sent), or null. Only for
   * what the site's config or content leaves out; a failure of the suite is a violation.
   */
  unavailable?: (s: Suite) => string | null
  /**
   * Unmarked work before the round's deploy, once per request of the class: what the request
   * needs (a ticket, a cached page). `null` when the site does not serve it.
   */
  prepare?: (s: Suite) => Promise<unknown>
  request: (s: Suite, prepared: unknown) => Req
  /** Reads the reply of a request the site served. */
  after?: (s: Suite, reply: Reply) => void
}

interface Ticket {
  id: string
  ticket: string
  files: { name: string }[]
}

/** A form upload's ticket and the URL of its one file. */
type FormUpload = { ticket: string; url: string }

/** Magic bytes of each type an attachments field may accept, for the type sniffer. */
const MAGIC: Record<string, number[]> = {
  'image/jpeg': [0xff, 0xd8, 0xff, 0xe0],
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  'image/webp': [...new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ')],
  'image/gif': [...new TextEncoder().encode('GIF89a')],
  'application/pdf': [...new TextEncoder().encode('%PDF-1.4\n')],
  'image/avif': [0, 0, 0, 16, ...new TextEncoder().encode('ftypavif')],
  'image/heic': [0, 0, 0, 16, ...new TextEncoder().encode('ftypheic')],
  'image/heif': [0, 0, 0, 16, ...new TextEncoder().encode('ftypmif1')],
}

function ticketOf(body: unknown): Ticket | null {
  const t = body as Partial<Ticket> | null
  if (typeof t?.id !== 'string' || typeof t.ticket !== 'string' || !Array.isArray(t.files))
    return null
  return t as Ticket
}

const idOf = (body: unknown) => {
  const id = (body as { id?: unknown } | null)?.id
  return typeof id === 'string' ? id : null
}

/** Every request class the suite can send. */
const SPECS: Record<RequestClassId, ClassSpec> = {
  'page.hit': {
    unavailable: (s) =>
      s.paths.list === null ? `the collection ${s.opts.collection} has no list route` : null,
    // Cached before the deploy: the cache outlives it (no rebuild, the same cache keys).
    prepare: (s) =>
      s.prepareCall('page.hit', { method: 'GET', path: s.paths.list as string, auth: 'none' }),
    request: (s) => ({ method: 'GET', path: s.paths.list as string, auth: 'none' }),
  },
  'page.static': {
    unavailable: (s) => s.noTheme(),
    request: () => ({ method: 'GET', path: '/', auth: 'none' }),
  },
  'page.item': {
    unavailable: (s) =>
      s.noTheme() ??
      (s.paths.sitemap === null ? `the collection ${s.opts.collection} has no item route` : null),
    request: (s) => ({ method: 'GET', path: s.paths.item as string, auth: 'none' }),
  },
  'page.list': {
    unavailable: (s) =>
      s.paths.list === null
        ? `the collection ${s.opts.collection} has no list route`
        : s.listPages === 1
          ? `the ${s.opts.collection} list has one page: page.list reads page 2, which needs more than ${s.perPage} published entries`
          : null,
    // Page 2: page 1 is page.hit's cached page.
    request: (s) => ({ method: 'GET', path: `${s.paths.list}?page=2`, auth: 'none' }),
  },
  'page.search': {
    unavailable: (s) => (s.paths.search === null ? 'the theme has no search route' : null),
    // A term that matches entries, and every second send the term twice: each token is a prefix
    // term every result must match, so the repeat finds the same results, and the search route
    // keeps `q` in its cache key, so it is a render of its own (each round purges the cache).
    request: (s) => {
      const term = s.searchSends++ % 2 === 0 ? s.searchTerm : `${s.searchTerm} ${s.searchTerm}`
      return {
        method: 'GET',
        path: `${s.paths.search}?q=${encodeURIComponent(term)}`,
        auth: 'none',
      }
    },
  },
  'page.notFound': {
    unavailable: (s) => s.noTheme(),
    request: () => ({ method: 'GET', path: `/nilpress-bench-missing-${hex(4)}`, auth: 'none' }),
  },
  'crawl.sitemap': {
    unavailable: (s) =>
      s.paths.sitemap === null ? `the collection ${s.opts.collection} has no item route` : null,
    request: (s) => ({ method: 'GET', path: s.paths.sitemap as string, auth: 'none' }),
  },
  'crawl.feed': {
    unavailable: (s) => (s.paths.feed === null ? 'the theme has no feed' : null),
    request: (s) => ({ method: 'GET', path: s.paths.feed as string, auth: 'none' }),
  },
  'media.serve': {
    unavailable: (s) =>
      s.mediaDomain === null ? null : `media is served from ${s.mediaDomain}, not by the Worker`,
    request: (s) => ({ method: 'GET', path: s.mediaPath as string, auth: 'none' }),
  },
  'api.read': {
    request: (s) => ({
      method: 'GET',
      path: `/api/v1/collections/${s.opts.collection}?limit=10`,
      auth: 'none',
    }),
  },
  'admin.read': {
    request: (s) => ({
      method: 'GET',
      path: `/api/v1/collections/${s.opts.collection}?limit=20&version=draft`,
      auth: 'token',
    }),
  },
  'admin.dashboard': {
    request: () => ({ method: 'GET', path: '/api/v1/admin/dashboard', auth: 'token' }),
  },
  'admin.save': {
    request: (s) => s.saveEntry(),
  },
  'admin.publish': {
    // A draft to publish.
    prepare: (s) => s.prepareCall('admin.publish', s.saveEntry()),
    request: (s) => ({
      method: 'POST',
      path: `/api/v1/collections/${s.opts.collection}/${s.entryId}/publish`,
      auth: 'token',
      json: { locales: 'all' },
    }),
  },
  'auth.salt': {
    request: (s) => ({
      method: 'POST',
      path: '/api/v1/auth/salt',
      auth: 'none',
      json: { email: s.opts.email ?? BENCH_EMAIL },
    }),
  },
  'auth.login': {
    unavailable: (s) => (s.opts.password === undefined ? 'needs --login' : null),
    request: (s) => s.login(),
    after: (s, reply) => s.keepSession(reply),
  },
  'auth.reauth': {
    unavailable: (s) => (s.opts.password === undefined ? 'needs --login' : null),
    // A session to re-authenticate in.
    prepare: async (s) => {
      if (s.cookie === '') {
        const reply = await s.call(s.login())
        s.keepSession(reply)
        if (s.cookie === '')
          s.warn(`auth.reauth: the login for its session answered ${reply.status}.`)
      }
      return s.cookie === '' ? null : true
    },
    // The password change to the same password, with a salt and key derived once.
    request: (s) => s.changePassword(),
    after: (s, reply) => s.keepChange(reply),
  },
  'media.ticket': { request: () => imageTicket() },
  'media.put': {
    // Each upload is completed at the end of its round, and the item deleted with the others.
    prepare: async (s) => {
      const reply = await s.call(pdfTicket())
      const t = reply.status === 201 ? ticketOf(reply.body) : null
      if (t !== null) s.openUploads.push(t)
      return t
    },
    request: (_s, prepared) => {
      const t = prepared as Ticket
      return putFile(`/api/v1/media/uploads/${t.id}/${t.files[0]?.name}`, t.ticket, pdfBytes())
    },
  },
  'media.complete': {
    prepare: async (s) => {
      const reply = await s.call(imageTicket())
      const t = reply.status === 201 ? ticketOf(reply.body) : null
      if (t === null) return null
      for (const f of t.files) {
        await s.call(putFile(`/api/v1/media/uploads/${t.id}/${f.name}`, t.ticket, webpBytes()))
      }
      return t
    },
    request: (_s, prepared) => completeUpload(prepared as Ticket),
    after: (s, reply) => s.keepMedia(reply.body),
  },
  'form.submit': {
    unavailable: (s) => (s.opts.form === undefined ? 'needs --form' : null),
    request: (s) => ({
      method: 'POST',
      path: `/forms/${s.opts.form}`,
      auth: 'none',
      headers: { accept: 'application/json' },
      json: s.submission(),
    }),
    after: (s, reply) => {
      const id = idOf(reply.body)
      if (id !== null) s.submissions.push(id)
    },
  },
  'form.ticket': {
    unavailable: (s) => s.attachmentProblem(),
    request: (s) => s.formTicket(),
  },
  'form.put': {
    // Each upload is sent as a submission at the end of its round, and deleted with the others.
    unavailable: (s) => s.attachmentProblem(),
    prepare: async (s) => {
      const reply = await s.call(s.formTicket())
      if (reply.status === 429) s.throttledPrepare.add('form.put')
      const body = reply.body as {
        ticket?: unknown
        submissionId?: unknown
        files?: { url?: unknown }[]
      } | null
      const url = body?.files?.[0]?.url
      if (
        reply.status !== 201 ||
        typeof body?.ticket !== 'string' ||
        typeof body.submissionId !== 'string' ||
        typeof url !== 'string'
      ) {
        return null
      }
      const upload = { ticket: body.ticket, url }
      s.openFormUploads.push(upload)
      return upload
    },
    request: (s, prepared) => {
      const p = prepared as FormUpload
      return putFile(p.url, p.ticket, s.attachmentBytes())
    },
  },
  'export.page': {
    unavailable: (s) => (s.opts.form === undefined ? 'needs --form' : null),
    request: (s) => ({
      method: 'GET',
      path: `/api/v1/forms/${s.opts.form}/export.csv`,
      auth: 'token',
    }),
  },
  'system.batch': {
    request: (s) => ({
      method: 'POST',
      path: '/api/v1/system/reindex',
      auth: 'token',
      json: { collection: s.opts.collection },
    }),
  },
}

function imageTicket(): Req {
  return {
    method: 'POST',
    path: '/api/v1/media/uploads',
    auth: 'token',
    json: {
      kind: 'image',
      width: IMAGE_WIDTHS[0],
      height: IMAGE_WIDTHS[0],
      filename: 'nilpress-bench.webp',
      variants: IMAGE_WIDTHS.map((width) => ({ width, size: IMAGE_BYTES })),
    },
  }
}

function pdfTicket(): Req {
  return {
    method: 'POST',
    path: '/api/v1/media/uploads',
    auth: 'token',
    json: {
      kind: 'file',
      filename: 'nilpress-bench.pdf',
      size: PDF_BYTES,
      type: 'application/pdf',
    },
  }
}

/** The end of an upload, with the token that started it. */
function completeUpload(t: Ticket): Req {
  return {
    method: 'POST',
    path: `/api/v1/media/uploads/${t.id}/complete`,
    auth: 'token',
    json: { ticket: t.ticket },
  }
}

/** A ticketed upload: authorised by the ticket alone. */
function putFile(path: string, ticket: string, body: Uint8Array): Req {
  return { method: 'PUT', path, auth: 'none', headers: { 'x-nilpress-ticket': ticket }, body }
}

/** The default locale's path of a route, with the site's trailing slash. */
function routePath(
  project: Project,
  path: string | Record<string, string> | undefined,
): string | null {
  if (path === undefined) return null
  const { config } = project
  const raw = typeof path === 'string' ? path : path[config.locales.default]
  if (raw === undefined) return null
  if (raw === '/' || config.site.trailingSlash !== 'always' || raw.endsWith('/')) return raw
  return `${raw}/`
}

/**
 * The CLI's copy of `FREE_LIST_MAX_PAGE` (`@nilpress/core`): the highest numbered page a theme
 * list shows on Workers Free. The CLI never imports core at run time; a test keeps the copy in
 * step.
 */
export const FREE_LIST_MAX_PAGE = 11

/**
 * The numbered pages a list of `total` entries shows at `perPage` a page: at least 1, and on
 * Workers Free at most `FREE_LIST_MAX_PAGE` (a page past it answers 404).
 */
export function listPageCount(total: number, perPage: number, platform: 'free' | 'paid'): number {
  const pages = Math.max(1, Math.ceil(total / perPage))
  return platform === 'free' ? Math.min(pages, FREE_LIST_MAX_PAGE) : pages
}

/** One run of the suite: its fixtures, its requests and what it saw. */
class Suite {
  readonly paths: {
    item: string | null
    list: string | null
    search: string | null
    feed: string | null
    sitemap: string | null
  }
  entryId: string | null = null
  /** Media the suite created, deleted at the end. */
  readonly mediaIds: string[] = []
  /** Uploads whose files the round sends without completing them (media.put). */
  readonly openUploads: Ticket[] = []
  /** Form uploads whose file the round sends without submitting them (form.put). */
  readonly openFormUploads: FormUpload[] = []
  /** The path of the bench image on the site origin, for media.serve. */
  mediaPath: string | null = null
  /** The origin that serves media when it is not the site's (a media domain). */
  mediaDomain: string | null = null
  /**
   * How many numbered pages the collection's list has, within the Free page cap (null when the
   * site did not count).
   */
  listPages: number | null = null
  /** Entries per page of the collection's list route. */
  readonly perPage: number
  readonly submissions: string[] = []
  /** The `--login` session. */
  cookie = ''
  /** The key `--login` sends (derived from the password and the stored salt). */
  loginKey = ''
  /** A second credential for the same password, sent by every password change. */
  private next: { salt: string; key: string } | null = null
  /** Form classes whose preparation the form throttle refused in the current round. */
  readonly throttledPrepare = new Set<RequestClassId>()
  /** Paces every counted form send of the run under the server's throttle. */
  private readonly limiter = new FormLimiter(() => Date.now())
  /** The term `page.search` searches (`--search`, else a word of the first entry's title). */
  searchTerm: string
  /** The page.search requests made so far: every second one repeats the term. */
  searchSends = 0
  /** Requests left out of the stats (their `x-nilpress-bench-id`). */
  readonly excluded = new Set<string>()
  /**
   * Requests sent past the edge cache (`bypassed`): they pay for the suite's token, which no
   * visitor sends, so they count in their class's `repeat` only.
   */
  readonly bypassed = new Set<string>()
  /** Classes the site has nothing to measure for, or whose endpoint does not exist yet. */
  readonly skipped = new Map<string, string>()
  /**
   * Classes the suite could not measure on a site that should serve them (a 404, a failed
   * fixture): each is a violation of the run.
   */
  readonly failed = new Map<string, string>()
  readonly startupMs: number[] = []
  private readonly warnings = new Map<string, number>()
  /** What the run measures lighter than the worst case (`SuiteReport.lighter`). */
  readonly lighter: string[] = []
  private readonly collection: ResolvedCollection
  private readonly scale: number
  private saves = 0
  private sent = 0

  readonly opts: FreeSuiteOptions
  private readonly io: Io
  private readonly project: Project

  // Fields, not parameter properties: Node runs this source with type stripping only.
  constructor(opts: FreeSuiteOptions, io: Io, project: Project) {
    this.opts = opts
    this.io = io
    this.project = project
    const { config } = project
    this.collection = config.collections.get(opts.collection) as ResolvedCollection
    const theme = config.theme
    const search = theme?.routes.search
    this.paths = {
      item: null,
      list: theme === undefined ? null : routePath(project, this.collection.routes.list),
      search: search === undefined ? null : routePath(project, search.path),
      feed: theme?.feed === undefined ? null : (theme.feed.path ?? '/feed.xml'),
      sitemap:
        theme === undefined || this.collection.routes.item === undefined
          ? null
          : (opts.sitemap ?? `/sitemap-${opts.collection}-${config.locales.default}-1.xml`),
    }
    this.perPage = theme?.routes[`${opts.collection}:list`]?.perPage ?? DEFAULT_PER_PAGE
    this.searchTerm = opts.search ?? opts.collection
    const scale = Number(io.env.NILPRESS_BENCH_WAIT_SCALE ?? '1')
    this.scale = Number.isFinite(scale) && scale >= 0 ? scale : 1
  }

  wait(ms: number): Promise<void> {
    return sleep(ms * this.scale)
  }

  warn(message: string): void {
    this.warnings.set(message, (this.warnings.get(message) ?? 0) + 1)
  }

  warningLines(): string[] {
    return [...this.warnings].map(([m, n]) => (n === 1 ? m : `${m} (${n} times)`))
  }

  /** Sends one request; `mark` makes it a measured request of a class. */
  async call(req: Req, mark?: { cls: string; id: string }): Promise<Reply> {
    const url = new URL(req.path, this.opts.origin)
    if (url.origin !== this.opts.origin) {
      throw new ProjectError(
        `${req.path} resolves to ${url.origin}, not ${this.opts.origin}: bench sends nothing there.`,
      )
    }
    const headers: Record<string, string> = { ...req.headers }
    if (req.auth === 'token') headers.authorization = `Bearer ${this.opts.token}`
    if (req.auth === 'session') headers.cookie = this.cookie
    if (req.method !== 'GET') headers.origin = this.opts.origin
    let body: BodyInit | null = (req.body as BodyInit | undefined) ?? null
    if (req.json !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(req.json)
    }
    if (mark !== undefined) {
      headers[BENCH_HEADER] = mark.cls
      headers[BENCH_ID_HEADER] = mark.id
    }
    let res: Response
    try {
      res = await benchFetch(url, { method: req.method, headers, body })
    } catch (err) {
      if (err instanceof ProjectError) throw err
      throw new ProjectError(`${req.method} ${url.pathname} failed: ${(err as Error).message}`)
    }
    const text = await res.text()
    let parsed: unknown = null
    try {
      parsed = JSON.parse(text)
    } catch {}
    return {
      status: res.status,
      cache: res.headers.get('x-nilpress-cache'),
      body: parsed,
      text,
      setCookies: res.headers.getSetCookie(),
    }
  }

  /** The reason page classes have nothing to measure on an API-only site, or null. */
  noTheme(): string | null {
    return this.project.config.theme === undefined ? 'the site has no theme (API only)' : null
  }

  /** An unmarked request that prepares one of `cls`: true, or null (with a warning) on an error. */
  async prepareCall(cls: string, req: Req): Promise<true | null> {
    const reply = await this.call(req)
    if (reply.status < 400) return true
    this.warn(`${cls}: preparing, ${req.method} ${req.path} answered ${reply.status}.`)
    return null
  }

  /** Discovery and fixtures, before the tail starts: none of it is measured. */
  async setup(): Promise<void> {
    const c = this.opts.collection
    const { password } = this.opts
    if (
      password !== undefined &&
      (this.opts.classes.includes('auth.login') || this.opts.classes.includes('auth.reauth'))
    ) {
      await this.deriveCredentials(password)
    }
    if (this.collection.routes.item !== undefined) {
      const list = await this.call({
        method: 'GET',
        path: `/api/v1/collections/${c}?limit=1`,
        auth: 'token',
      })
      const page = list.body as { items?: unknown[]; total?: unknown } | null
      if (list.status === 200 && typeof page?.total === 'number') {
        this.listPages = listPageCount(page.total, this.perPage, this.project.config.platform)
      }
      const id = idOf(page?.items?.[0])
      if (this.opts.search === undefined) {
        const titleField = this.collection.titleField
        const fields = (page?.items?.[0] as { fields?: Record<string, unknown> } | undefined)
          ?.fields
        const title = titleField === null ? undefined : fields?.[titleField]
        const word = typeof title === 'string' ? title.trim().split(/\s+/)[0] : undefined
        if (word !== undefined && word !== '') this.searchTerm = word
        else if (this.opts.classes.includes('page.search')) {
          this.warn(
            `page.search: the first published ${c} entry has no title to search for: searching "${this.searchTerm}" (pass --search).`,
          )
        }
      }
      if (this.opts.item !== undefined) {
        this.paths.item = this.opts.item
      } else if (list.status === 200 && id !== null) {
        const urls = await this.call({
          method: 'GET',
          path: `/api/v1/collections/${c}/${id}/preview-url`,
          auth: 'token',
        })
        const live = (urls.body as { livePath?: unknown } | null)?.livePath
        if (urls.status === 200 && typeof live === 'string') this.paths.item = live
        else
          this.failed.set(
            'page.item',
            `page.item: the live path of ${c} entry ${id} answered ${urls.status} without one`,
          )
      } else {
        this.failed.set(
          'page.item',
          `page.item: GET /api/v1/collections/${c}?limit=1 answered ${list.status} with no published entry`,
        )
      }
    }
    if (
      this.opts.sitemap !== undefined &&
      this.paths.sitemap !== null &&
      this.opts.classes.includes('crawl.sitemap')
    ) {
      await this.checkSitemap(this.paths.sitemap)
    }
    if (this.paths.search !== null && this.opts.classes.includes('page.search')) {
      await this.checkSearch()
    }
    const created = await this.call({
      method: 'POST',
      path: `/api/v1/collections/${c}`,
      auth: 'token',
      json: this.entryInput(true),
    })
    this.entryId = created.status === 201 ? idOf(created.body) : null
    if (this.entryId === null) {
      for (const cls of ['admin.save', 'admin.publish']) {
        this.failed.set(cls, `${cls}: creating the bench entry in ${c} answered ${created.status}`)
      }
    }
    const image = await this.upload('image')
    const served = (image as { variants?: { url?: unknown }[] } | null)?.variants?.[0]?.url
    if (typeof served === 'string') {
      const url = new URL(served, this.opts.origin)
      if (url.origin === this.opts.origin) this.mediaPath = url.pathname
      else this.mediaDomain = url.origin
    } else {
      this.failed.set(
        'media.serve',
        'media.serve: the bench image could not be uploaded, or has no variant URL',
      )
    }
    await this.upload('file')
  }

  /**
   * Fetches the `--sitemap` chunk once, unmarked, and records it as `lighter` when it holds fewer
   * URLs than a full chunk (`limits.sitemapChunk`): crawl.sitemap then measures less than the
   * worst case.
   */
  private async checkSitemap(path: string): Promise<void> {
    const reply = await this.call({ method: 'GET', path, auth: 'none' })
    if (reply.status >= 400) {
      this.warn(`crawl.sitemap: checking, GET ${path} answered ${reply.status}.`)
      return
    }
    const urls = reply.text.match(/<url>/g)?.length ?? 0
    const chunk = this.project.config.limits.sitemapChunk
    if (urls < chunk) {
      this.lighter.push(
        `crawl.sitemap: ${path} holds ${plural(urls, 'URL')}, fewer than sitemapChunk (${chunk}): it measures less than a full chunk.`,
      )
    }
  }

  /**
   * Searches the collection for the search term once through the API, unmarked, and records it
   * as `lighter` when it finds fewer entries than the search page shows (`limits.searchResults`):
   * page.search then renders less than a full page of results.
   */
  private async checkSearch(): Promise<void> {
    const max = this.project.config.limits.searchResults
    const path = `/api/v1/collections/${this.opts.collection}?q=${encodeURIComponent(this.searchTerm)}&limit=${max}&count=false`
    const reply = await this.call({ method: 'GET', path, auth: 'token' })
    if (reply.status >= 400) {
      this.warn(`page.search: checking, GET ${path} answered ${reply.status}.`)
      return
    }
    const hits = (reply.body as { items?: unknown[] } | null)?.items?.length ?? 0
    if (hits < max) {
      this.lighter.push(
        `page.search: "${this.searchTerm}" matches ${hits} ${hits === 1 ? 'entry' : 'entries'} of ${this.opts.collection}, fewer than searchResults (${max}): it renders less than a full page of results (pass --search).`,
      )
    }
  }

  /** Uploads a bench image or file: a ticket, a PUT per file, then complete. */
  private async upload(kind: 'image' | 'file'): Promise<unknown> {
    const bytes = () => (kind === 'image' ? webpBytes() : pdfBytes())
    let reply = await this.call(kind === 'image' ? imageTicket() : pdfTicket())
    const t = reply.status === 201 ? ticketOf(reply.body) : null
    if (t !== null) {
      for (const f of t.files) {
        await this.call(putFile(`/api/v1/media/uploads/${t.id}/${f.name}`, t.ticket, bytes()))
      }
      reply = await this.call(completeUpload(t))
    }
    if (reply.status !== 201 || !this.keepMedia(reply.body)) {
      this.warn(`Uploading the bench ${kind} answered ${reply.status}.`)
      return null
    }
    return reply.body
  }

  /**
   * Completes the uploads whose files a round sent (media.put), so that their items are
   * deleted with the rest; done once the round's requests are sent, well within the tickets'
   * 15 minutes.
   */
  private async completeOpenUploads(): Promise<void> {
    for (const t of this.openUploads.splice(0)) {
      let status: number | string
      try {
        const reply = await this.call(completeUpload(t))
        if (reply.status === 201 && this.keepMedia(reply.body)) continue
        status = reply.status
      } catch (err) {
        status = (err as Error).message
      }
      this.warn(
        `Completing the media.put upload ${t.id} answered ${status}: its objects stay until they expire and are swept.`,
      )
    }
  }

  /**
   * Sends the form uploads whose file a round stored (form.put) as submissions, so that they
   * are deleted with the rest (their files with them). An upload that cannot be submitted
   * stays until its ticket expires and the cron's sweep removes it. The tickets of form.ticket
   * have no files: they are left to that sweep (one row each, no objects).
   */
  private async submitOpenFormUploads(): Promise<void> {
    for (const u of this.openFormUploads.splice(0)) {
      let status: number | string
      try {
        const reply = await this.call({
          method: 'POST',
          path: `/forms/${this.opts.form}`,
          auth: 'none',
          headers: { accept: 'application/json' },
          json: { ...this.submission(), _attachments: u.ticket },
        })
        const id = reply.status === 201 ? idOf(reply.body) : null
        if (id !== null) {
          this.submissions.push(id)
          continue
        }
        status = reply.status
      } catch (err) {
        status = (err as Error).message
      }
      this.warn(
        `Submitting the form.put upload ${u.url} answered ${status}: its file stays until the ticket expires and is swept.`,
      )
    }
  }

  /** Keeps a created media id for the clean-up; false when the body has none. */
  keepMedia(body: unknown): boolean {
    const id = idOf(body)
    if (id !== null) this.mediaIds.push(id)
    return id !== null
  }

  keepSession(reply: Reply): void {
    if (reply.status !== 200) return
    const cookie = reply.setCookies.map((c) => c.split(';')[0]).join('; ')
    if (cookie !== '') this.cookie = cookie
  }

  login(): Req {
    return {
      method: 'POST',
      path: '/api/v1/auth/login',
      auth: 'none',
      json: { email: this.opts.email, key: this.loginKey },
    }
  }

  /** `auth.reauth`: the same password under a new salt (derived once; see `deriveCredentials`). */
  changePassword(): Req {
    return {
      method: 'POST',
      path: '/api/v1/auth/password',
      auth: 'session',
      json: {
        currentKey: this.loginKey,
        newSalt: this.next?.salt,
        newKey: this.next?.key,
      },
    }
  }

  /** After a change the stored salt is the new one, so its key is the one that logs in. */
  keepChange(reply: Reply): void {
    if (reply.status === 204 && this.next !== null) this.loginKey = this.next.key
  }

  /**
   * Derives what `--login` sends, once: the key for the salt the site stores and a second
   * credential for the same password, used by every password change (PBKDF2 at 600,000
   * iterations costs a few hundred ms in Node, too much to repeat per request).
   */
  private async deriveCredentials(password: string): Promise<void> {
    const reply = await this.call({
      method: 'POST',
      path: '/api/v1/auth/salt',
      auth: 'none',
      json: { email: this.opts.email },
    })
    const salt = (reply.body as { salt?: unknown } | null)?.salt
    if (reply.status !== 200 || typeof salt !== 'string') {
      throw new ProjectError(`POST /api/v1/auth/salt answered ${reply.status}.`)
    }
    const derived = await deriveLoginKeys(this.project.core, password, salt)
    this.loginKey = derived.key
    this.next = derived.next
  }

  /**
   * The bench entry's data: every text and textarea field says "Nilpress bench", and on creation
   * the slug field gets a unique slug. Localized fields go into the default locale.
   */
  entryInput(create: boolean): {
    data: Record<string, unknown>
    locales: Record<string, Record<string, unknown>>
  } {
    const col = this.collection
    const locale = this.project.config.locales.default
    const data: Record<string, unknown> = {}
    const own: Record<string, unknown> = {}
    this.saves++
    for (const [name, field] of Object.entries(col.fields)) {
      let value: unknown
      if (field.kind === 'text' || field.kind === 'textarea') value = `Nilpress bench ${this.saves}`
      else if (create && name === col.slugField) value = `nilpress-bench-${hex(4)}`
      else continue
      if (col.localizedFields.includes(name)) own[name] = value
      else data[name] = value
    }
    return { data, locales: Object.keys(own).length === 0 ? {} : { [locale]: own } }
  }

  saveEntry(): Req {
    return {
      method: 'PATCH',
      path: `/api/v1/collections/${this.opts.collection}/${this.entryId}`,
      auth: 'token',
      json: this.entryInput(false),
    }
  }

  /** A JSON submission of `--form`: its text fields filled, with the Turnstile test token. */
  submission(): Record<string, unknown> {
    const form = this.project.config.forms.get(this.opts.form as string)
    const out: Record<string, unknown> = { 'cf-turnstile-response': TURNSTILE_TEST_TOKEN }
    for (const [name, field] of Object.entries(form?.fields ?? {})) {
      if (field.kind === 'text' && field.format === 'phone') out[name] = '+84 90 123 4567'
      else if (field.kind === 'text' || field.kind === 'textarea') out[name] = 'Example Co. bench'
    }
    return out
  }

  /** The first attachments field of `--form` and its limits, or null. */
  private attachmentSpec(): { name: string; maxBytes: number; type: string } | null {
    const form = this.project.config.forms.get(this.opts.form ?? '')
    for (const [name, f] of Object.entries(form?.fields ?? {})) {
      if (f.kind !== 'attachments') continue
      const type = f.accept.find((t) => MAGIC[t] !== undefined) ?? 'image/jpeg'
      return { name, maxBytes: f.maxBytes, type }
    }
    return null
  }

  private attachmentField(): string | null {
    return this.attachmentSpec()?.name ?? null
  }

  /** The bench attachment: a file of the field's first accepted type, as large as it takes (at most 5 MiB). */
  private attachmentSize(): number {
    return Math.min(this.attachmentSpec()?.maxBytes ?? PDF_BYTES, PDF_BYTES)
  }

  attachmentBytes(): Uint8Array {
    const bytes = new Uint8Array(this.attachmentSize())
    bytes.set(MAGIC[this.attachmentSpec()?.type ?? 'image/jpeg'] ?? [])
    return bytes
  }

  attachmentProblem(): string | null {
    if (this.opts.form === undefined) return 'needs --form'
    return this.attachmentField() === null
      ? `the form ${this.opts.form} has no attachments field`
      : null
  }

  formTicket(): Req {
    return {
      method: 'POST',
      path: `/forms/${this.opts.form}/uploads`,
      auth: 'none',
      json: {
        files: [
          {
            field: this.attachmentField(),
            filename: 'nilpress-bench',
            size: this.attachmentSize(),
          },
        ],
        turnstileToken: TURNSTILE_TEST_TOKEN,
      },
    }
  }

  /** The classes still measured, rotated so that round `r`'s focus comes first. */
  private order(round: number): RequestClassId[] {
    const all = this.opts.classes as RequestClassId[]
    const start = round % all.length
    return [...all.slice(start), ...all.slice(0, start)].filter(
      (c) => !this.skipped.has(c) && !this.failed.has(c),
    )
  }

  /**
   * How many times each class is sent in round `round`, focus class first: twice, except the
   * form classes, which stay under the form throttle (10 per 10 minutes from one address): the
   * `FormLimiter` gives each one send per round while the window has room, and the focus pair on
   * its focus round. A send it defers is not made, and is no warning.
   */
  private plan(round: number): Map<RequestClassId, number> {
    const all = this.opts.classes as RequestClassId[]
    const focus = all[round % all.length]
    const order = this.order(round)
    const forms = this.limiter.plan(
      order.filter((cls) => FORM_CLASSES.has(cls)),
      focus,
    )
    const plan = new Map<RequestClassId, number>()
    for (const cls of order) plan.set(cls, FORM_CLASSES.has(cls) ? (forms.get(cls) as number) : 2)
    return plan
  }

  /**
   * One round: purge the whole cache, prepare, deploy a new version, wait, then send each class
   * twice (see `plan`), the focus class first. A cached class's second request renders past the
   * edge cache (`bypassed`).
   */
  async round(round: number): Promise<void> {
    const purge = await this.call({
      method: 'POST',
      path: '/api/v1/system/cache/purge',
      auth: 'token',
      json: {},
    })
    if (purge.status !== 200) {
      throw new ProjectError(
        `The cache purge answered ${purge.status}${purge.status === 401 || purge.status === 403 ? ' (the token needs settings.manage)' : ''}.`,
      )
    }
    await this.wait(WAIT.afterPurge)
    const prepared = new Map<RequestClassId, unknown[]>()
    const plan = this.plan(round)
    for (const [cls, n] of plan) {
      const prepare = SPECS[cls].prepare
      if (prepare === undefined || n === 0) continue
      const values: unknown[] = []
      for (let i = 0; i < n; i++) {
        // form.put's ticket request is the send the server's throttle counts.
        if (cls === 'form.put') this.limiter.sent(cls)
        values.push(await prepare(this))
      }
      if (!values.some((v) => v === null)) prepared.set(cls, values)
      else if (this.throttledPrepare.delete(cls)) {
        plan.set(cls, 0)
        this.warn(
          `${cls}: the form throttle (10 per 10 minutes per address) refused a ticket while preparing: skipped this round, not a measurement.`,
        )
      } else this.failed.set(cls, `${cls}: preparing its request failed (see the warnings)`)
    }
    if (this.opts.fresh === 'deploy') {
      this.startupMs.push(...(await this.deploy()))
      await this.wait(WAIT.afterDeploy)
    }
    for (const [cls, n] of plan) {
      for (let i = 0; i < n && !this.skipped.has(cls) && !this.failed.has(cls); i++) {
        await this.send(cls, prepared.get(cls)?.[i], i > 0 && CACHED_CLASSES.has(cls))
        await this.wait(WAIT.betweenRequests)
      }
    }
    await this.completeOpenUploads()
    await this.submitOpenFormUploads()
  }

  /** `wrangler deploy` of the built site (no rebuild), as a new version: its startup time. */
  private async deploy(): Promise<number[]> {
    const r = await spawnWrangler(['deploy', '--var', `NILPRESS_BENCH_NONCE:${hex(8)}`], {
      cwd: this.opts.cwd,
      env: wranglerEnv(this.io),
    })
    if (r.code !== 0) {
      throw new ProjectError(
        `wrangler deploy failed (exit code ${r.code}):\n${(r.stderr || r.stdout).trim()}`,
      )
    }
    const startup = /Worker Startup Time: (\d+) ms/.exec(`${r.stdout}\n${r.stderr}`)
    if (startup === null) {
      this.warn('wrangler deploy printed no Worker Startup Time.')
      return []
    }
    return [Number(startup[1])]
  }

  private async send(cls: RequestClassId, prepared: unknown, bypass: boolean): Promise<void> {
    const spec = SPECS[cls]
    const id = `${++this.sent}`
    if (FORM_CLASSES.has(cls) && cls !== 'form.put') this.limiter.sent(cls)
    const req = bypass ? bypassed(spec.request(this, prepared)) : spec.request(this, prepared)
    if (bypass) this.bypassed.add(id)
    const reply = await this.call(req, { cls, id })
    const what = `${req.method} ${req.path.split('?')[0]}`
    if (reply.status === 429 && FORM_CLASSES.has(cls)) {
      this.excluded.add(id)
      this.warn(
        `${cls}: ${what} answered 429, the form throttle (10 per 10 minutes per address): left out, not a measurement.`,
      )
      return
    }
    if (reply.status >= 400 && !(cls === 'page.notFound' && reply.status === 404)) {
      // An error answer (a 404 for an endpoint the site lacks, a 403, a 500) is not what the
      // class measures: the class fails, and is not sent again.
      this.excluded.add(id)
      this.failed.set(cls, `${cls}: ${what} answered ${reply.status}`)
      return
    }
    if (cls === 'page.hit' && reply.cache !== 'HIT') {
      this.excluded.add(id)
      this.warn(
        `page.hit: ${what} was not a cache hit (x-nilpress-cache: ${reply.cache ?? 'none'}): left out.`,
      )
    } else if (cls !== 'page.hit' && reply.cache === 'HIT') {
      this.excluded.add(id)
      this.warn(`${cls}: ${what} came from the cache (x-nilpress-cache: HIT): left out.`)
    }
    spec.after?.(this, reply)
  }

  /** Deletes what the suite created and signs out; failures are warnings. */
  async cleanup(): Promise<void> {
    // A run that stopped in a round leaves its media.put and form.put uploads open.
    await this.completeOpenUploads()
    await this.submitOpenFormUploads()
    const c = this.opts.collection
    const deletes: Req[] = [
      ...(this.entryId === null
        ? []
        : [
            {
              method: 'DELETE',
              path: `/api/v1/collections/${c}/${this.entryId}`,
              auth: 'token' as const,
            },
          ]),
      ...this.mediaIds.map((id) => ({
        method: 'DELETE',
        path: `/api/v1/media/${id}?force=1`,
        auth: 'token' as const,
      })),
      ...this.submissions.map((id) => ({
        method: 'DELETE',
        path: `/api/v1/forms/${this.opts.form}/submissions/${id}`,
        auth: 'token' as const,
      })),
      ...(this.cookie === ''
        ? []
        : [{ method: 'POST', path: '/api/v1/auth/logout', auth: 'session' as const }]),
    ]
    for (const req of deletes) {
      try {
        const reply = await this.call(req)
        if (reply.status >= 400)
          this.warn(`Clean-up: ${req.method} ${req.path} answered ${reply.status}.`)
      } catch (err) {
        this.warn(`Clean-up: ${req.method} ${req.path} failed: ${(err as Error).message}`)
      }
    }
  }
}

/**
 * `req` rendered past the edge cache: the bench bypass, with the suite's token (it holds
 * `settings.manage`, which the bypass needs). The site still serves it as anonymous.
 */
function bypassed(req: Req): Req {
  return { ...req, auth: 'token', headers: { ...req.headers, [BENCH_BYPASS_HEADER]: '1' } }
}

/** Every wrangler call of the suite: the caller's environment without telemetry. */
const wranglerEnv = (io: Io): NodeJS.ProcessEnv => ({ ...io.env, WRANGLER_SEND_METRICS: 'false' })

/** Stops the tail the suite started (that process only) and waits for it to exit. */
async function stopTail(tail: StreamingWrangler): Promise<void> {
  tail.kill('SIGTERM')
  const stopped = await Promise.race([
    tail.exit.then(() => true),
    sleep(TAIL_STOP_MS).then(() => false),
  ])
  if (!stopped) {
    tail.kill('SIGKILL')
    await tail.exit
  }
}

/** Asks before deploying and purging, unless `--yes`. */
async function confirmRun(opts: FreeSuiteOptions, io: Io): Promise<void> {
  if (opts.yes) return
  const deploys =
    opts.fresh === 'deploy'
      ? `deploys the Worker in ${opts.cwd} ${opts.rounds} times (wrangler deploy, no rebuild) and `
      : ''
  const what = `bench --suite free ${deploys}purges the whole cache of ${opts.origin} before each of its ${opts.rounds} rounds.`
  if (!io.stdin.isTTY) {
    throw new ProjectError(`${what} Pass --yes to run it without a terminal.`)
  }
  if (!(await confirm(`${what} Run it?`, io))) throw new ProjectError('Nothing was run.')
}

/**
 * Runs the Free-plan suite on a deployed site and returns its report. Owner-run against a
 * staging site: it deploys (with `fresh: 'deploy'`), purges the cache, creates and deletes
 * fixtures, and records the account's `wrangler tail` while it runs.
 */
export async function runFreeSuite(
  opts: FreeSuiteOptions,
  io: Io,
  loaded?: Project,
): Promise<SuiteReport> {
  await confirmRun(opts, io)
  const project = loaded ?? (await loadProject(opts.cwd))
  const suite = new Suite(opts, io, project)
  const dir = await mkdtemp(join(tmpdir(), 'nilpress-bench-'))
  const tailFile = join(dir, 'tail.json')
  let tail: StreamingWrangler | null = null
  let tailEnded: number | null = null
  try {
    io.stdout.write(
      `Free-plan suite on ${opts.origin}: ${plural(opts.rounds, 'round')} of ${plural(opts.classes.length, 'class', 'classes')}.\n`,
    )
    await suite.setup()
    for (const [cls, spec] of Object.entries(SPECS)) {
      if (!opts.classes.includes(cls as EndpointClassId)) continue
      const reason = spec.unavailable?.(suite) ?? null
      if (reason === null) continue
      // Nothing to measure: whatever setup could not do for the class does not matter.
      suite.skipped.set(cls, reason)
      suite.failed.delete(cls)
    }
    const out = await open(tailFile, 'w')
    try {
      tail = streamWrangler(['tail', '--format', 'json'], {
        cwd: opts.cwd,
        env: wranglerEnv(io),
        stdout: out.fd,
      })
    } finally {
      await out.close()
    }
    void tail.exit.then((code) => {
      tailEnded = code
    })
    await suite.wait(WAIT.tail)
    for (let r = 0; r < opts.rounds; r++) {
      io.stdout.write(`Round ${r + 1}/${opts.rounds}\n`)
      await suite.round(r)
    }
    await suite.wait(WAIT.tail)
    if (tailEnded !== null)
      suite.warn(`wrangler tail stopped early (exit code ${tailEnded}): events are missing.`)
  } finally {
    if (tail !== null) await stopTail(tail)
    await suite.cleanup()
  }
  const recorded = await readFile(tailFile, 'utf8').catch(() => '')
  await rm(dir, { recursive: true, force: true })
  const report = suiteReport(
    analyzeTail(recorded, {
      exclude: suite.excluded,
      bypassed: suite.bypassed,
      warn: (m) => suite.warn(m),
    }),
    suite,
  )
  if (recorded.trim() === '') suite.warn('wrangler tail recorded nothing.')
  io.stdout.write(formatSuite(report, suite))
  if (opts.out !== undefined) {
    const file = resolve(opts.cwd, opts.out)
    const json = {
      ...report,
      date: new Date().toISOString(),
      host: new URL(opts.origin).host,
      rounds: opts.rounds,
      cliVersion: project.core.VERSION,
      skipped: Object.fromEntries(suite.skipped),
    }
    await writeFile(file, `${JSON.stringify(json, null, 2)}\n`)
    io.stdout.write(`Report written to ${opts.out}.\n`)
  }
  return report
}

/** The tail's report without the skipped classes, with every measured class, and the startups. */
function suiteReport(tailed: SuiteReport, suite: Suite): SuiteReport {
  const classes = tailed.classes.filter((c) => !suite.skipped.has(c.cls))
  for (const cls of suite.opts.classes) {
    // A failed class is a violation of its own: no need for "no fresh-isolate sample" too.
    if (suite.skipped.has(cls) || suite.failed.has(cls) || classes.some((c) => c.cls === cls)) {
      continue
    }
    classes.push({
      cls,
      count: 0,
      cold: null,
      warm: null,
      first: null,
      repeat: null,
      all: null,
      exceeded: 0,
      killed: 0,
      rowsRead: null,
    })
  }
  classes.sort((a, b) => a.cls.localeCompare(b.cls))
  const report: SuiteReport = {
    classes,
    pooled: tailed.pooled,
    pooledOver7: tailed.pooledOver7,
    events: tailed.events,
    rows: tailed.rows,
    isolates: tailed.isolates,
    unjudgedBypassed: tailed.unjudgedBypassed,
    startupMs: [...suite.startupMs],
    workerVersions: tailed.workerVersions,
    nilpressVersion: tailed.nilpressVersion,
    lighter: [...suite.lighter],
    violations: [],
  }
  const failed = suite.opts.classes.flatMap((cls) => {
    const why = suite.failed.get(cls)
    return why === undefined ? [] : [why]
  })
  // A failed class's left-out requests still count in its kills (analyzeTail), but it needs no
  // "no fresh-isolate sample" on top of its own violation.
  const unsampled = (v: string) =>
    [...suite.failed.keys()].some((cls) => v === `${cls}: no fresh-isolate sample`)
  report.violations = [...failed, ...contractViolations(report).filter((v) => !unsampled(v))]
  return report
}

const triple = (s: Stats) => (s === null ? '-' : `${s.p50}/${s.p99}/${s.max}`)
const p90 = (s: Stats) => (s === null ? '-' : String(s.p90))
const pair = (s: RowStats) => (s === null ? '-' : `${s.p50}/${s.max}`)
const count = (n: number) => n.toLocaleString('en-US')
/** `12,345 read, 0.25% of the daily 5,000,000`. */
const ofQuota = (n: number, verb: string, quota: number) =>
  `${count(n)} ${verb}, ${((100 * n) / quota).toFixed(2)}% of the daily ${count(quota)}`

function formatSuite(r: SuiteReport, suite: Suite): string {
  const width = Math.max(24, ...r.classes.map((c) => c.cls.length + 2))
  const row = (cols: string[]) =>
    `  ${(cols[0] as string).padEnd(width)}${(cols[1] as string).padStart(4)}${(cols[2] as string).padStart(6)}  ${(cols[3] as string).padEnd(16)}${(cols[4] as string).padEnd(16)}${(cols[5] as string).padEnd(16)}${(cols[6] as string).padStart(8)}${(cols[7] as string).padStart(8)}  ${cols[8] as string}`
  const pooled = r.pooled
  const lines = [
    'CPU time per class in ms: p90 of all its samples (the bypassed repeats of a cached class',
    'aside), and p50/p99/max of its cold (the first marked request on an isolate), first (the',
    'first run of the class on an isolate) and warm samples; the D1 rows an invocation read, p50/max:',
    row(['class', 'n', 'p90', 'cold', 'first', 'warm', 'exceeded', 'killed', 'rows read']),
    ...r.classes.map((c: ClassReport) =>
      row([
        c.cls,
        String(c.count),
        p90(c.all),
        triple(c.cold),
        triple(c.first),
        triple(c.warm),
        String(c.exceeded),
        String(c.killed),
        pair(c.rowsRead),
      ]),
    ),
    pooled === null
      ? 'Pooled request samples: none.'
      : `Pooled request samples (${count(pooled.n)}): p50/p90/p99/max ${pooled.p50}/${pooled.p90}/${pooled.p99}/${pooled.max} ms.`,
    `Bypassed sends on an isolate new to their class, in no stat: ${count(r.unjudgedBypassed)}.`,
    `D1 rows of this run (${plural(r.rows.invocations, 'invocation')}): ` +
      `${ofQuota(r.rows.read, 'read', FREE_D1_DAILY.rowsRead)}; ` +
      `${ofQuota(r.rows.written, 'written', FREE_D1_DAILY.rowsWritten)}.`,
  ]
  const over = r.isolates.filter((i) => i.overageMs > 0)
  if (over.length > 0) {
    lines.push('Isolates with overage (CPU over 10 ms, summed):')
    for (const i of over)
      lines.push(`  ${i.isolate}  ${plural(i.events, 'event')}  ${i.overageMs.toFixed(1)} ms`)
  }
  lines.push(
    suite.opts.fresh === 'deploy'
      ? `Startup: ${r.startupMs.length === 0 ? 'not printed by wrangler' : r.startupMs.map((s) => `${s} ms`).join(', ')}`
      : 'Startup: not measured (--fresh none)',
  )
  if (suite.skipped.size > 0) {
    lines.push('Skipped:')
    for (const [cls, reason] of suite.skipped) lines.push(`  ${cls}: skipped (${reason})`)
  }
  if (r.lighter.length > 0) {
    lines.push('Lighter than the worst case (a gate of this run is incomplete):')
    for (const l of r.lighter) lines.push(`  ${l}`)
  }
  const warnings = suite.warningLines()
  if (warnings.length > 0) {
    lines.push('Warnings:')
    for (const w of warnings) lines.push(`  ${w}`)
  }
  if (r.violations.length > 0) {
    lines.push('Violations:')
    for (const v of r.violations) lines.push(`  ${v}`)
  }
  lines.push(
    r.violations.length === 0
      ? 'Result: PASS (no violations of the Free-plan contract)'
      : `Result: FAIL (${r.violations.length} ${r.violations.length === 1 ? 'violation' : 'violations'} of the Free-plan contract)`,
  )
  return `${lines.join('\n')}\n`
}

/** The parsed options of `nilpress bench` that the suite reads. */
interface SuiteValues {
  remote?: boolean
  url?: string
  path?: string
  runs?: string
  login?: boolean
  email?: string
  'password-stdin'?: boolean
  'tail-file'?: string
  rounds?: string
  fresh?: string
  classes?: string
  collection?: string
  item?: string
  sitemap?: string
  search?: string
  form?: string
  out?: string
  yes?: boolean
}

/** The classes measured by default: all, except those that need `--form` or `--login`. */
function defaultClasses(form: boolean, login: boolean): RequestClassId[] {
  return REQUEST_CLASS_IDS.filter((c) => {
    if (!form && (c.startsWith('form.') || c === 'export.page')) return false
    if (!login && (c === 'auth.login' || c === 'auth.reauth')) return false
    return true
  })
}

function parseClasses(raw: string, form: boolean, login: boolean): RequestClassId[] {
  const known: readonly string[] = REQUEST_CLASS_IDS
  const out: RequestClassId[] = []
  for (const name of raw
    .split(',')
    .map((c) => c.trim())
    .filter((c) => c !== '')) {
    if (name === 'cron.tick') {
      throw new UsageError(
        '--classes: cron.tick is not requested; the scheduled runs seen while the suite runs are measured.',
      )
    }
    if (!known.includes(name)) {
      throw new UsageError(
        `--classes: unknown class ${name}. The classes are: ${known.join(', ')}.`,
      )
    }
    const cls = name as RequestClassId
    if (!form && (cls.startsWith('form.') || cls === 'export.page'))
      throw new UsageError(`--classes: ${cls} needs --form.`)
    if (!login && (cls === 'auth.login' || cls === 'auth.reauth'))
      throw new UsageError(`--classes: ${cls} needs --login.`)
    if (!out.includes(cls)) out.push(cls)
  }
  if (out.length === 0) throw new UsageError('--classes needs at least one class.')
  return out
}

/** `nilpress bench --suite free …`: checks the options, runs the suite, exits 1 on a violation. */
export async function freeSuiteCommand(v: SuiteValues, io: Io): Promise<number> {
  if (v.remote !== true || v.url === undefined) {
    throw new UsageError(
      'bench --suite free measures a deployed staging site: pass --remote and --url <origin>.',
    )
  }
  for (const name of ['path', 'runs', 'tail-file'] as const) {
    if (v[name] !== undefined) throw new UsageError(`--${name} is not an option of --suite free.`)
  }
  const origin = sendableOrigin(v.url, 'flag')
  const fresh = v.fresh ?? 'deploy'
  if (fresh !== 'deploy' && fresh !== 'none')
    throw new UsageError(`--fresh takes deploy or none; got ${fresh}.`)
  const login = v.login === true
  if (login && v.email === undefined) throw new UsageError('--login needs --email.')
  const token = io.env.NILPRESS_TOKEN
  if (!token) {
    throw new ProjectError(
      'NILPRESS_TOKEN is not set: the suite needs an API token with settings.manage and the rights of the measured collection.',
    )
  }
  const project = await loadProject(io.cwd)
  const { config } = project
  const collection =
    v.collection ??
    [...config.collections.values()].find((c) => !c.singleton && c.routes.item !== undefined)?.name
  const col = collection === undefined ? undefined : config.collections.get(collection)
  if (collection === undefined || col === undefined || col.singleton) {
    throw new UsageError(
      collection === undefined
        ? 'No collection has an item route: pass --collection <name>.'
        : `--collection: ${collection} is not a collection of this site.`,
    )
  }
  if (v.item !== undefined && !/^\/(?!\/)\S*$/.test(v.item)) {
    throw new UsageError(`--item: ${v.item} is not a site path (it starts with a single /).`)
  }
  if (v.sitemap !== undefined && !/^\/(?!\/)\S*$/.test(v.sitemap)) {
    throw new UsageError(`--sitemap: ${v.sitemap} is not a site path (it starts with a single /).`)
  }
  if (v.form !== undefined && !config.forms.has(v.form)) {
    throw new UsageError(`--form: ${v.form} is not a form of this site.`)
  }
  if (v.search !== undefined && (v.search.trim() === '' || v.search.length > 100)) {
    throw new UsageError('--search: pass a search term of 1 to 100 characters.')
  }
  const form = v.form !== undefined
  const classes =
    v.classes === undefined ? defaultClasses(form, login) : parseClasses(v.classes, form, login)
  const rounds = v.rounds === undefined ? classes.length : Number(v.rounds)
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 1000) {
    throw new UsageError(`--rounds must be a whole number from 1 to 1000; got ${v.rounds}.`)
  }
  const password = login ? await loginPassword(v['password-stdin'] === true, io) : undefined
  const report = await runFreeSuite(
    {
      origin,
      token,
      rounds,
      fresh,
      classes,
      collection,
      ...(v.item === undefined ? {} : { item: v.item }),
      ...(v.sitemap === undefined ? {} : { sitemap: v.sitemap }),
      ...(v.search === undefined ? {} : { search: v.search }),
      ...(form ? { form: v.form } : {}),
      ...(v.email === undefined ? {} : { email: v.email }),
      ...(password === undefined ? {} : { password }),
      ...(v.out === undefined ? {} : { out: v.out }),
      yes: v.yes === true,
      cwd: io.cwd,
    },
    io,
    project,
  )
  return report.violations.length === 0 ? 0 : 1
}
