import { type CreateAppOptions, createWarmUpApp, type NilpressEnv, resolveOnce } from '../app'
import { sha256Hex } from '../auth/encoding'
import { makeVerifier } from '../auth/password'
import { SESSION_COOKIE } from '../auth/sessions'
import type { NilpressConfigInput } from '../content/define'
import type { ResolvedConfig } from '../content/resolve'
import { attachmentFields, ticketFiles } from '../forms/attachments'
import type { ResolvedForm } from '../forms/define'
import { forgetTurnstileKeysCheck, turnstileKeysChecked } from '../forms/intake'
import { signTicket, TICKET_TTL_MS } from '../media/tickets'
import { feedSettings } from '../site/feed'
import { forgetRelationsCutWarning, relationsCutWarned } from '../site/loader'
import { cloudflarePurgeClient, siteHostname } from '../site/purge'
import { buildRouteTable, type RouteDef, urlFor } from '../site/router'
import { collectionSitemapPath, itemCollections } from '../site/sitemap'
import { themeRouteData } from '../site/theme'
import { setWarmUpIds } from '../util/id'
import { BENCH_HEADER, type EndpointClassId, setBenchWarmUpWindow } from './contract'
import { JOBS, type JobName } from './jobs'
import { createWarmUpScheduledHandler } from './scheduled'
import {
  WARM_EARLIER,
  WARM_EMAIL,
  WARM_ENTRIES,
  WARM_FORM_UPLOAD,
  WARM_KEY,
  WARM_NOW,
  WARM_SALT,
  WARM_SECRET_HEX,
  WARM_TOKEN,
  WARM_TOKEN_SECRET,
  WARM_UPLOAD,
  WARM_USER,
  WARM_VARIANT_BYTES,
  WarmWorld,
  warmBucket,
  warmCache,
  warmDatabase,
  warmFetch,
  warmFile,
  warmSlug,
} from './warm-up-world'

/**
 * The startup warm-up (`performance.warmUp`, on by default): `createWorker` sends a request of
 * each endpoint class the site serves, and a scheduled event per cron job, at module scope,
 * once per pass, through an app and a scheduled handler of their own whose bindings are
 * in-memory stand-ins (`warm-up-world.ts`). V8 compiles a function on its first call, and
 * optimises it only after more, so a fresh isolate would otherwise pay that in the first
 * requests of each kind; Workers charge module initialisation to startup instead, not to any
 * request. Each request carries the bench marker header of its class (`BENCH_HEADER`), so the
 * marker's own code is warmed too.
 *
 * Global scope forbids random values, timers and I/O, and a response body made from a string
 * or bytes. While the warm-up runs (its "window"), the app's ids and random bytes come from a
 * counter, its clock is fixed, its cache purges go to a stand-in of the Cloudflare API,
 * `Response` sends string and byte bodies as streams, the bench marker counts nothing, and the
 * console is silenced: what the stand-ins make a request log is not worth a log line. Promise
 * continuations run during startup, so the window closes before the first request. A request
 * that has not settled after `WARM_UP_STEP_TURNS` turns is left behind, and the
 * Worker's first invocation closes the window too. No plugin code runs (`createWarmUpApp`,
 * `createWarmUpScheduledHandler`), in its requests or its cron's hook deliveries: a hook would
 * act on made-up events, and its own per-isolate state is out of reach. Nothing is
 * kept: the warm app, its bindings and their data are dropped, and the per-isolate state its
 * requests touch is put back (the Turnstile key check, the relations-cut warning).
 */

export { DEFAULT_WARM_UP_PASSES } from './contract'

/**
 * The turns a request of the warm-up may take before it is left behind, each one a WebCrypto
 * round trip (`withinTurns`). Turns, not milliseconds: global scope has no timers, and
 * `Date.now()` is 0 there.
 */
export const WARM_UP_STEP_TURNS = 1_000

/** The class a step of the warm-up stands for: an endpoint class, or a cron job's. */
export type WarmUpClass = EndpointClassId | `cron.tick:${JobName}`

/**
 * One warmed request or scheduled event (`method: 'SCHEDULED'`, `path`: its cron): the class it
 * stands for, its pass (from 1), its status and edge cache state (`x-nilpress-cache`), or its
 * error, or `timedOut` when it was left behind unsettled (`WARM_UP_STEP_TURNS`). A scheduled
 * event has no status: its `error` says when it did not run its job, or logged an error.
 */
export interface WarmUpStep {
  cls: WarmUpClass
  method: string
  path: string
  pass: number
  status: number | null
  cache?: string
  error?: string
  timedOut?: true
}

/**
 * What a warm-up did, for tests: how many passes it was to make, each request, how many
 * console calls it silenced, the errors and warnings among them (their first argument: what
 * went wrong quietly), and the error that stopped it, if one did.
 */
export interface WarmUpReport {
  passes: number
  steps: WarmUpStep[]
  silenced: number
  logged: string[]
  error?: string
}

const encoder = new TextEncoder()

/** `body` as a stream when it is a string or bytes: global scope refuses those bodies. */
function streamed(body: BodyInit | null | undefined): BodyInit | null | undefined {
  let bytes: Uint8Array
  if (typeof body === 'string') bytes = encoder.encode(body)
  else if (body instanceof ArrayBuffer) bytes = new Uint8Array(body)
  else if (ArrayBuffer.isView(body)) {
    bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  } else return body
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

/**
 * The `Response` of the window: `Response`, with a string or byte body sent as a stream. Made on
 * first use, not at import: in Node, the first read of `globalThis.Response` loads its fetch
 * implementation, some 20 ms that a Worker that never warms up should not pay.
 */
let warmResponse: typeof Response | undefined
function warmResponseClass(): typeof Response {
  if (warmResponse !== undefined) return warmResponse
  const Base = globalThis.Response
  class WarmResponse extends Base {
    constructor(body?: BodyInit | null, init?: ResponseInit) {
      super(streamed(body), init)
    }

    static override json(data: unknown, init?: ResponseInit): Response {
      const headers = new Headers(init?.headers)
      if (!headers.has('content-type')) headers.set('content-type', 'application/json')
      return new WarmResponse(JSON.stringify(data), { ...init, headers })
    }
  }
  warmResponse = WarmResponse
  return warmResponse
}

const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const

/**
 * Sets `target[key]` to `value`; the function returned puts the property back as it was (its
 * own descriptor, or none), so that what a reader of it gets is exactly what it got before.
 */
function replace(target: object, key: string, value: unknown): () => void {
  const own = Object.getOwnPropertyDescriptor(target, key)
  Object.defineProperty(target, key, { value, writable: true, configurable: true })
  return () => {
    if (own === undefined) Reflect.deleteProperty(target, key)
    else Object.defineProperty(target, key, own)
  }
}

/**
 * The open window, or `null`: closing it puts back what it replaced. `close` never throws: it
 * puts back everything it can and returns what failed, if anything (`oneError`).
 */
let openWindow: {
  close(): Error | null
  silenced: () => number
  logged: string[]
} | null = null

/** Runs each of `steps`, even past one that throws: the errors, in order. */
function runAll(steps: (() => void)[]): Error[] {
  const errors: Error[] = []
  for (const step of steps) {
    try {
      step()
    } catch (err) {
      errors.push(err instanceof Error ? err : new Error(String(err)))
    }
  }
  return errors
}

/** `null` for no error, the error itself for one, an `AggregateError` of them for more. */
function oneError(errors: Error[]): Error | null {
  if (errors.length <= 1) return errors[0] ?? null
  return new AggregateError(errors, errors.map((e) => e.message).join('; '))
}

/**
 * Opens the window of a warm-up of `config` (see the module comment). It is all or nothing:
 * each override's undo is kept as soon as it is made, and the window is open only once every
 * one is in place. If one throws, the ones already made are undone before the error propagates.
 */
function open(config: ResolvedConfig): NonNullable<typeof openWindow> {
  // The isolate's own state the requests may change, to put back on closing: they check the
  // stand-in env's Turnstile keys, not the real ones, and a made-up page's relations must not
  // use up the isolate's one warning about them.
  const checked = turnstileKeysChecked(config)
  const relationsWarned = relationsCutWarned()
  let silenced = 0
  let n = 0
  const serial = () => String(++n).padStart(4, '0')
  const quiet = () => {
    silenced++
  }
  // The errors and warnings logged in the window, by their first argument: what went wrong
  // quietly, a cron job's failure included.
  const logged: string[] = []
  const quietProblem = (first: unknown) => {
    silenced++
    logged.push(first instanceof Error ? first.message : String(first))
  }
  const undo: (() => void)[] = [
    () => {
      if (!checked) forgetTurnstileKeysCheck(config)
    },
    () => {
      if (!relationsWarned) forgetRelationsCutWarning()
    },
  ]
  const install = (override: () => void, restore: () => void) => {
    override()
    undo.push(restore)
  }
  try {
    for (const name of CONSOLE_METHODS) {
      const problem = name === 'error' || name === 'warn'
      undo.push(replace(console, name, problem ? quietProblem : quiet))
    }
    undo.push(replace(globalThis, 'Response', warmResponseClass()))
    install(
      () =>
        setWarmUpIds({
          id: () => `warmupid${serial()}`,
          uuid: () => `00000000-0000-4000-8000-${serial().padStart(12, '0')}`,
          bytes: (size) => new Uint8Array(size).fill(++n & 0xff),
        }),
      () => setWarmUpIds(null),
    )
    install(
      () => setBenchWarmUpWindow(true),
      () => setBenchWarmUpWindow(false),
    )
  } catch (err) {
    const failed = runAll([...undo].reverse())
    throw failed.length === 0 ? err : new AggregateError([err, ...failed], String(err))
  }
  const window = {
    silenced: () => silenced,
    logged,
    close(): Error | null {
      if (openWindow !== window) return null
      openWindow = null
      return oneError(runAll([...undo].reverse()))
    },
  }
  openWindow = window
  return window
}

/** Counts `endWarmUp` calls: a warm-up started before the last one does not run on. */
let ended = 0

/**
 * Ends warm-ups: an open window closes, and a warm-up waiting for its turn never starts.
 * `createWorker` calls it at the start of every invocation, so that no warm-up outlasts startup
 * (one that never settled) or runs beside a real request (a Worker invoked at once, in tests).
 */
export function endWarmUp(): void {
  ended++
  openWindow?.close()
}

/** An execution context that keeps the `waitUntil` promises of a request, to settle them. */
function collectingContext() {
  const pending: Promise<unknown>[] = []
  return {
    ctx: {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise)
      },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext,
    async settle(): Promise<void> {
      while (pending.length > 0) await Promise.allSettled(pending.splice(0))
    },
  }
}

/**
 * A request of the warm-up: the class it stands for, method, path, and a JSON body or raw
 * bytes; `auth` signs it in as the owner, with a session cookie or an API token.
 */
interface WarmRequest {
  cls: EndpointClassId
  method: 'GET' | 'POST' | 'PATCH' | 'PUT'
  path: string
  body?: unknown
  bytes?: Uint8Array<ArrayBuffer>
  headers?: Record<string, string>
  auth?: 'session' | 'token'
}

/** A scheduled event of the warm-up: the job the world reports due, at time `at`. */
interface WarmTick {
  cls: `cron.tick:${JobName}`
  job: JobName
  at: string
}

const get = (cls: EndpointClassId, path: string, auth?: WarmRequest['auth']): WarmRequest => ({
  cls,
  method: 'GET',
  path,
  ...(auth === undefined ? {} : { auth }),
})

/** The most page and crawl document requests of a pass: item pages in other locales come last. */
const MAX_PAGE_REQUESTS = 48

const PAGE_CLASSES: Record<RouteDef['kind'], EndpointClassId> = {
  static: 'page.static',
  item: 'page.item',
  list: 'page.list',
  search: 'page.search',
}

/** The form upload of the warm-up's `form.put`, with its signed ticket. */
interface WarmFormUpload {
  form: ResolvedForm
  /** Its attachments field. */
  field: string
  ticket: string
  /** The path its file is PUT to, the size and type the ticket declares, and the body sent. */
  path: string
  size: number
  type: string
  bytes: Uint8Array<ArrayBuffer>
}

/**
 * The warm-up's requests for `config`, in an order that compiles shared code with the cheapest
 * requests first: pages and crawl documents, the public API and forms, the admin, and sign-in.
 * A class is sent once, as its first request compiles most of its code and each request more
 * makes startup longer, which the Free plan bounds; only code of its own earns a class a second
 * request: the item page in each other locale, each crawl document, and an admin read with a
 * session.
 */
function warmRequests(
  config: ResolvedConfig,
  table: RouteDef[],
  world: WarmWorld,
  tickets: { media: string; form: WarmFormUpload | null },
): WarmRequest[] {
  const requests: WarmRequest[] = []
  const { theme } = config
  const locale = config.locales.default
  if (theme !== undefined) {
    const crawl: WarmRequest[] = []
    const slash = config.site.trailingSlash === 'always' ? '/' : ''
    crawl.push(get('page.notFound', `/warm-up-not-found${slash}`))
    // The first static page a second time: an edge cache hit.
    const first = table.find((r) => r.kind === 'static')
    if (first !== undefined) crawl.push(get('page.hit', urlFor(table, config, first.key, locale)))
    crawl.push(
      get('crawl.sitemap', '/robots.txt'),
      get('crawl.sitemap', '/sitemap.xml'),
      get('crawl.sitemap', '/sitemap-pages.xml'),
    )
    const [sitemapped] = itemCollections(table)
    if (sitemapped !== undefined) {
      crawl.push(
        get('crawl.sitemap', collectionSitemapPath({ collection: sitemapped, locale, n: 1 })),
      )
    }
    const feed = feedSettings(theme, table)
    if (feed !== null) crawl.push(get('crawl.feed', feed.path))
    // The page of a route in a locale (an item route: its first entry's page).
    const page = (route: RouteDef, l: string) => {
      const path = urlFor(table, config, route.key, l, { slug: warmSlug(1) })
      return get(PAGE_CLASSES[route.kind], route.kind === 'search' ? `${path}?q=example` : path)
    }
    // The first route of each kind, in the default locale; then the first item route in each
    // other locale, whose locale fallback and alternates are code of their own, up to
    // `MAX_PAGE_REQUESTS` with the crawl documents.
    const kinds = new Set<RouteDef['kind']>()
    for (const route of table) {
      if (kinds.has(route.kind)) continue
      kinds.add(route.kind)
      requests.push(page(route, locale))
    }
    const item = table.find((r) => r.kind === 'item')
    if (item !== undefined) {
      const others = config.locales.available.filter((l) => l !== locale)
      const budget = Math.max(0, MAX_PAGE_REQUESTS - crawl.length - requests.length)
      for (const l of others.slice(0, budget)) requests.push(page(item, l))
    }
    requests.push(...crawl)
  }
  const collections = [...config.collections.values()].filter((c) => !c.singleton)
  // An anonymous read of the first public collection, through the API cache.
  const open = collections.find((c) => c.access.read === 'public')
  if (open !== undefined)
    requests.push(get('api.read', `/api/v1/collections/${open.name}?limit=10`))
  // The first form: a submission of its text fields; a form that takes attachments: a ticket
  // for them, and a file stored under the warm-up's own ticket.
  const [form] = config.forms.values()
  if (form !== undefined) {
    requests.push({
      cls: 'form.submit',
      method: 'POST',
      path: `/forms/${form.name}`,
      headers: { accept: 'application/json' },
      body: world.formValues(form),
    })
  }
  const upload = tickets.form
  if (upload !== null) {
    requests.push(
      {
        cls: 'form.ticket',
        method: 'POST',
        path: `/forms/${upload.form.name}/uploads`,
        body: { files: [{ field: upload.field, filename: 'example', size: upload.size }] },
      },
      {
        cls: 'form.put',
        method: 'PUT',
        path: upload.path,
        headers: oversized(upload.ticket, upload.size, upload.type),
        bytes: upload.bytes,
      },
    )
  }
  requests.push(...adminRequests(config, table, world, tickets.media, form))
  requests.push(
    { cls: 'auth.salt', method: 'POST', path: '/api/v1/auth/salt', body: { email: WARM_EMAIL } },
    {
      cls: 'auth.login',
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: WARM_EMAIL, key: WARM_KEY },
    },
    // The password changed to itself, in the session.
    {
      cls: 'auth.reauth',
      method: 'POST',
      path: '/api/v1/auth/password',
      auth: 'session',
      body: { currentKey: WARM_KEY, newSalt: WARM_SALT, newKey: WARM_KEY },
    },
  )
  return requests
}

/**
 * The admin's requests: one of each class signed in with an API token, as an integration (and
 * the bench suite) sends them, and an entry read signed in with a session, as the admin app
 * sends it, so that resolving a session is warmed too.
 */
function adminRequests(
  config: ResolvedConfig,
  table: RouteDef[],
  world: WarmWorld,
  ticket: string,
  form: ResolvedForm | undefined,
): WarmRequest[] {
  const requests: WarmRequest[] = []
  const locale = config.locales.default
  // The collection of the first item route, else the first collection.
  const collections = [...config.collections.values()].filter((c) => !c.singleton)
  const routed = table.find((r) => r.kind === 'item' && r.collection !== null)?.collection
  const col = collections.find((c) => c.name === routed) ?? collections[0]
  if (col !== undefined) {
    const entry = `/api/v1/collections/${col.name}/${WARM_ENTRIES[0]}`
    const shared = world.values(col, 1, col.sharedFields)
    const localized = world.values(col, 1, col.localizedFields)
    const relations = world.values(col, 1, Object.keys(col.tables.relations))
    requests.push(
      get('admin.read', `${entry}?version=draft`, 'session'),
      get('admin.read', `/api/v1/collections/${col.name}?limit=20&version=draft`, 'token'),
      get('admin.dashboard', '/api/v1/admin/dashboard', 'token'),
      {
        cls: 'admin.save',
        method: 'PATCH',
        path: entry,
        auth: 'token',
        body: {
          data: { ...shared, ...relations },
          locales: { [locale]: localized },
          expectedUpdatedAt: WARM_EARLIER,
        },
      },
    )
    requests.push({
      cls: 'admin.publish',
      method: 'POST',
      path: `${entry}/publish`,
      auth: 'token',
      body: { locales: 'all', expectedUpdatedAt: WARM_EARLIER },
    })
  }
  requests.push({
    cls: 'media.ticket',
    method: 'POST',
    path: '/api/v1/media/uploads',
    auth: 'token',
    body: {
      kind: 'image',
      width: 1600,
      height: 900,
      filename: 'example.webp',
      alt: { [locale]: 'Example' },
      variants: [800, 1600].map((width) => ({ width, size: WARM_VARIANT_BYTES })),
    },
  })
  // A file of the warm-up's upload, under its ticket (no one is signed in), one byte too long
  // (`oversized`).
  const file = warmFile('image/webp', WARM_VARIANT_BYTES + 1)
  if (file !== null) {
    requests.push({
      cls: 'media.put',
      method: 'PUT',
      path: `/api/v1/media/uploads/${WARM_UPLOAD}/w800.webp`,
      headers: oversized(ticket, WARM_VARIANT_BYTES, 'image/webp'),
      bytes: file,
    })
  }
  requests.push({
    cls: 'media.complete',
    method: 'POST',
    path: `/api/v1/media/uploads/${WARM_UPLOAD}/complete`,
    auth: 'token',
    body: { ticket },
  })
  if (form !== undefined) {
    requests.push(get('export.page', `/api/v1/forms/${form.name}/export.csv`, 'token'))
  }
  // The first page of a reindex of the first searchable collection.
  const searchable = collections.find((c) => c.tables.fts !== null)
  requests.push({
    cls: 'system.batch',
    method: 'POST',
    path: '/api/v1/system/reindex',
    auth: 'token',
    body: searchable === undefined ? {} : { collection: searchable.name },
  })
  return requests
}

/**
 * The headers of a ticketed upload (`media.put`, `form.put`) whose body is one byte longer than
 * the `size` it declares. The route refuses it (400) once it has checked the ticket and the
 * pending upload, read the body's head and accepted its type, before it writes anything: the
 * write streams through a `FixedLengthStream`, a stream of the runtime that moves only on its
 * event loop, which does not run during startup.
 */
const oversized = (ticket: string, size: number, type: string): Record<string, string> => ({
  'x-nilpress-ticket': ticket,
  'content-type': type,
  'content-length': String(size),
})

/**
 * The warm-up's scheduled events: one per cron job, the world reporting that job due. Expired
 * uploads are swept in turns (media, then form attachments, in alternate 15-minute slots), so
 * that job has an event in each turn.
 */
function warmTicks(): WarmTick[] {
  const nextSlot = new Date(Date.parse(WARM_NOW) + 15 * 60_000).toISOString()
  return JOBS.flatMap(({ name }): WarmTick[] => {
    const tick = { cls: `cron.tick:${name}` as const, job: name, at: WARM_NOW }
    return name === 'uploads.sweep' ? [tick, { ...tick, at: nextSlot }] : [tick]
  })
}

/** The site secret of the stand-in database, as bytes. */
function warmSecret(): Uint8Array {
  const secret = new Uint8Array(32)
  for (let i = 0; i < 32; i++) {
    secret[i] = Number.parseInt(WARM_SECRET_HEX.slice(i * 2, i * 2 + 2), 16)
  }
  return secret
}

/** The ticket that lets the warm-up store and complete its upload, signed with the stand-in secret. */
function uploadTicket(): Promise<string> {
  return signTicket(warmSecret(), {
    v: 1,
    scope: 'media',
    id: WARM_UPLOAD,
    actor: WARM_USER,
    exp: Date.parse(WARM_NOW) + TICKET_TTL_MS,
    files: [800, 1600].map((width) => ({
      name: `w${width}.webp`,
      size: WARM_VARIANT_BYTES,
      kind: 'image' as const,
    })),
  })
}

/**
 * The form upload of the warm-up: a file of 1 KB (at most the field's limit) for the first
 * attachments field of the first form that has one the warm-up can fill, of the first type it
 * accepts that the warm-up has bytes of, sent one byte too long (`oversized`); `null` when no
 * form takes one.
 */
async function formUpload(config: ResolvedConfig): Promise<WarmFormUpload | null> {
  for (const form of config.forms.values()) {
    const [field] = attachmentFields(form)
    if (field === undefined) continue
    const [name, def] = field
    const size = Math.min(1024, def.maxBytes)
    const type = def.accept.find((t) => warmFile(t, size + 1) !== null)
    const bytes = type === undefined ? null : warmFile(type, size + 1)
    // No file this form takes: the next form's upload stands for the class.
    if (type === undefined || bytes === null) continue
    const files = ticketFiles(form, [{ field: name, filename: 'example', size }])
    const ticket = await signTicket(warmSecret(), {
      v: 1,
      scope: `form:${form.name}`,
      id: WARM_FORM_UPLOAD,
      actor: null,
      exp: Date.parse(WARM_NOW) + TICKET_TTL_MS,
      files,
    })
    const n = Number.parseInt(files[0]?.name ?? '1', 10)
    const path = `/forms/${form.name}/uploads/${WARM_FORM_UPLOAD}/${n}`
    return { form, field: name, ticket, path, size, type, bytes }
  }
  return null
}

/** The step of request `req` in pass `pass`, before it answers. */
const stepOf = (req: WarmRequest, pass: number): WarmUpStep => ({
  cls: req.cls,
  method: req.method,
  path: req.path,
  pass,
  status: null,
})

/** The cron of the warm-up's scheduled events: Nilpress's single trigger. */
const WARM_CRON = '* * * * *'

/** The step of the scheduled event of `tick` in pass `pass`, before it runs. */
const tickStep = (tick: WarmTick, pass: number): WarmUpStep => ({
  cls: tick.cls,
  method: 'SCHEDULED',
  path: WARM_CRON,
  pass,
  status: null,
})

/**
 * Sends `req` through `app` in pass `pass`, marked as a request of its class, then settles its
 * `waitUntil` work.
 */
async function send(
  app: ReturnType<typeof createWarmUpApp>,
  env: NilpressEnv,
  origin: string,
  req: WarmRequest,
  pass: number,
): Promise<WarmUpStep> {
  const step = stepOf(req, pass)
  try {
    const headers = new Headers({ origin, ...req.headers, [BENCH_HEADER]: req.cls })
    if (req.auth === 'session') headers.set('cookie', `${SESSION_COOKIE}=warm-up-session`)
    if (req.auth === 'token') headers.set('authorization', `Bearer ${WARM_TOKEN}`)
    let bytes = req.bytes
    if (req.body !== undefined) {
      bytes = encoder.encode(JSON.stringify(req.body))
      headers.set('content-type', 'application/json')
    }
    let body: ReadableStream<Uint8Array> | null = null
    if (bytes !== undefined) {
      if (!headers.has('content-length')) headers.set('content-length', String(bytes.byteLength))
      body = streamed(bytes) as ReadableStream<Uint8Array>
    }
    const { ctx, settle } = collectingContext()
    // `duplex` is what Node needs to send a stream body; workerd ignores it.
    const init = { method: req.method, headers, body, duplex: 'half' } as RequestInit
    const res = await app.fetch(new Request(`${origin}${req.path}`, init), env, ctx)
    step.status = res.status
    const cache = res.headers.get('x-nilpress-cache')
    if (cache !== null) step.cache = cache
    await settle()
  } catch (err) {
    step.error = err instanceof Error ? err.message : String(err)
  }
  return step
}

/**
 * Sends the scheduled event of `tick` through `scheduled` in pass `pass`, the world reporting
 * its job due. The step's `error` says when the tick ran another job (or none) or logged an
 * error or a warning (`logged`, the window's).
 */
async function sendTick(
  scheduled: ExportedHandlerScheduledHandler<NilpressEnv>,
  env: NilpressEnv,
  world: WarmWorld,
  logged: string[],
  tick: WarmTick,
  pass: number,
): Promise<WarmUpStep> {
  const step = tickStep(tick, pass)
  const ran = world.ranJobs.length
  const before = logged.length
  try {
    world.dueJob = tick.job
    const { ctx, settle } = collectingContext()
    const controller = {
      scheduledTime: Date.parse(tick.at),
      cron: WARM_CRON,
      noRetry: () => {},
    } as ScheduledController
    await scheduled(controller, env, ctx)
    await settle()
    const jobs = world.ranJobs.slice(ran)
    const problem =
      logged[before] ?? (jobs.includes(tick.job) ? null : `ran ${jobs[0] ?? 'no job'}`)
    if (problem !== null) step.error = problem
  } catch (err) {
    step.error = err instanceof Error ? err.message : String(err)
  } finally {
    world.dueJob = null
  }
  return step
}

/** What each turn of `withinTurns` digests: nothing. */
const NO_BYTES = new Uint8Array(0)

/**
 * `work`'s value, or `null` if it has not settled within `turns` turns (it is then left to
 * itself). Global scope has no timers, so turns are counted, not milliseconds.
 */
async function withinTurns<T>(work: Promise<T>, turns: number): Promise<{ value: T } | null> {
  let settled = false
  const done = work.then((value) => {
    settled = true
    return { value }
  })
  const expired = (async () => {
    // Each turn waits on a WebCrypto call, the async source the requests themselves wait on,
    // so that a turn keeps their pace: workerd answers within microtasks (at global scope too,
    // as the ticket's HMAC shows), Node after a thread-pool round trip. A bare microtask turn
    // would run out in Node before any request's WebCrypto call came back.
    for (let turn = 0; turn < turns && !settled; turn++) {
      await crypto.subtle.digest('SHA-256', NO_BYTES)
    }
    return null
  })()
  return Promise.race([done, expired])
}

/**
 * The warm-up's Cache: each pass starts with an empty one, so that every pass sends the same
 * requests the same way as the first (the stand-in Cache matches what is put once).
 */
function perPassCache(): { cache: Cache; nextPass(): void } {
  let current = warmCache()
  const cache = {
    match: (...args: Parameters<Cache['match']>) => current.match(...args),
    put: (...args: Parameters<Cache['put']>) => current.put(...args),
    delete: (...args: Parameters<Cache['delete']>) => current.delete(...args),
  } as unknown as Cache
  return {
    cache,
    nextPass: () => {
      current = warmCache()
    },
  }
}

/** Warm-ups run one after the other (a test may create several Workers at once). */
let queue: Promise<unknown> = Promise.resolve()

/**
 * Warms the hot code paths of the site of `input` (see the module comment): `opts` gives the
 * asset manifest and cache version of the real app; nothing else of it is used. Never rejects.
 */
export function warmUp(input: NilpressConfigInput, opts: CreateAppOptions): Promise<WarmUpReport> {
  const started = ended
  const run = queue.then(() => warmUpNow(input, opts, started))
  queue = run
  return run
}

/** The warm-up of `warmUp`, unless `endWarmUp` was called since it was asked for (`started`). */
async function warmUpNow(
  input: NilpressConfigInput,
  opts: CreateAppOptions,
  started: number,
): Promise<WarmUpReport> {
  const report: WarmUpReport = { passes: 0, steps: [], silenced: 0, logged: [] }
  let config: ResolvedConfig
  let tickets: { media: string; form: WarmFormUpload | null }
  let secrets: { verifier: string; tokenHash: string }
  try {
    config = resolveOnce(input)
    report.passes = config.performance.warmUp ? config.performance.passes : 0
    // The WebCrypto work comes first: the tickets, the owner's stored password and the hash of
    // the API token. WebCrypto answers at once in workerd, so there the whole warm-up still runs
    // during startup; Node answers on a thread pool, so there it runs after the module's import,
    // outside `nilpress build`'s startup proxy (which, for that same reason, could never see
    // its requests).
    const [media, form, verifier, tokenHash] = await Promise.all([
      uploadTicket(),
      formUpload(config),
      makeVerifier(WARM_KEY, WARM_SALT),
      sha256Hex(WARM_TOKEN_SECRET),
    ])
    tickets = { media, form }
    secrets = { verifier, tokenHash }
  } catch (err) {
    return { ...report, error: err instanceof Error ? err.message : String(err) }
  }
  if (started !== ended) return report
  let window: NonNullable<typeof openWindow> | null = null
  try {
    window = open(config)
    // Cache purges go to the Cloudflare API's stand-in: the real client's code, no request.
    const purgeClient = cloudflarePurgeClient({
      token: 'warm-up',
      zoneId: 'warm-up',
      zoneName: siteHostname(config),
      fetch: warmFetch,
    })
    const passCache = perPassCache()
    // Plugins would see made-up events: their hooks and routes stay out of it.
    const app = createWarmUpApp(input, {
      ...(opts.assetManifest === undefined ? {} : { assetManifest: opts.assetManifest }),
      ...(opts.cacheVersion === undefined ? {} : { cacheVersion: opts.cacheVersion }),
      cache: passCache.cache,
      purgeClient,
      now: () => WARM_NOW,
    })
    // Each event's time is its tick's: the media and the form turns of the uploads sweep.
    let tickAt = WARM_NOW
    // Its hook deliveries call no plugin either (`createWarmUpScheduledHandler`).
    const scheduled = createWarmUpScheduledHandler(input, { now: () => tickAt, purgeClient })
    const table =
      config.theme === undefined ? [] : buildRouteTable(config, themeRouteData(config.theme))
    const itemPath = (collection: string, locale: string, slug: string) => {
      const route = table.find((r) => r.kind === 'item' && r.collection === collection)
      return route === undefined ? null : urlFor(table, config, route.key, locale, { slug })
    }
    const world = new WarmWorld(config, itemPath, secrets)
    const env: NilpressEnv = {
      DB: warmDatabase(world),
      ...(config.auxDatabase ? { DB_AUX: warmDatabase(world) } : {}),
      MEDIA: warmBucket(),
      FORM_FILES: warmBucket(),
    }
    const requests = warmRequests(config, table, world, tickets)
    const ticks = warmTicks()
    passes: for (let pass = 1; pass <= report.passes; pass++) {
      if (pass > 1) passCache.nextPass()
      for (const req of requests) {
        // The Worker's first invocation closed the window: stop where it is.
        if (openWindow !== window) break passes
        const sent = await withinTurns(
          send(app, env, config.site.origin, req, pass),
          WARM_UP_STEP_TURNS,
        )
        report.steps.push(sent?.value ?? { ...stepOf(req, pass), timedOut: true })
      }
      for (const tick of ticks) {
        if (openWindow !== window) break passes
        tickAt = tick.at
        const sent = await withinTurns(
          sendTick(scheduled, env, world, window.logged, tick, pass),
          WARM_UP_STEP_TURNS,
        )
        report.steps.push(sent?.value ?? { ...tickStep(tick, pass), timedOut: true })
      }
    }
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err)
  } finally {
    if (window !== null) {
      report.silenced = window.silenced()
      report.logged = [...window.logged]
      const failed = window.close()
      if (failed !== null) report.error ??= `closing the window: ${failed.message}`
    }
  }
  return report
}
