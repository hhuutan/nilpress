import { type Context, Hono } from 'hono'
import { adminReadRoutes } from './admin/read-api'
import { adminSchemaRoutes } from './admin/schema-api'
import { adminShellRoutes } from './admin/shell'
import { adminRoutes } from './api/admin-routes'
import { authRoutes, sessionStarter } from './api/auth-routes'
import { contentRoutes } from './api/content-routes'
import { csrfGuard } from './api/csrf'
import { ApiError, errorResponse } from './api/errors'
import { passkeyRoutes } from './api/passkey-routes'
import { isAnonymousRoute, isTicketRoute } from './api/ticket-routes'
import { auditRowFor, auditStatement } from './audit/audit'
import { auditRoutes } from './audit/routes'
import { ANONYMOUS, can, type Principal } from './auth/principal'
import { type AuthProvider, validateAuthProviders } from './auth/provider'
import { createPrincipalResolver } from './auth/resolver'
import { verifyTurnstile } from './auth/turnstile'
import type { NilpressConfigInput } from './content/define'
import { ContentRepo } from './content/repo'
import { ConfigError, type ResolvedConfig, resolveConfig } from './content/resolve'
import { countingFetch, HookBus, refusedFetch } from './events/bus'
import { flushRequestEvents } from './events/flush'
import type { DomainEvent, HookContext } from './events/types'
import {
  formIntake,
  formResponseHeaders,
  formUploadPut,
  formUploadTicket,
  warnAttachmentsWithoutTurnstile,
  warnTurnstileKeys,
} from './forms/intake'
import { formRoutes } from './forms/routes'
import { mediaRoutes, serveMedia } from './media/routes'
import { usageStatements } from './media/usage'
import { isCacheVersion } from './site/cache'
import { PathIndex } from './site/paths'
import { type Precomputed, precompute } from './site/precompute'
import { publicHandler } from './site/public'
import {
  cacheStatusRoutes,
  type PurgeClient,
  type PurgeState,
  purgeClientResolver,
  purgeStateOf,
  purgeStateStatement,
} from './site/purge'
import { redirectRoutes } from './site/redirects'
import { buildRouteTable } from './site/router'
import { checkThemeRoutes, themeRouteData } from './site/theme'
import { BENCH_BYPASS_HEADER, BENCH_HEADER, logBenchRequest, logRows } from './system/contract'
import { type D1Rows, meterEnv } from './system/d1-rows'
import { type Databases, databasesFor } from './system/databases'
import { maintenanceRoutes } from './system/maintenance'
import {
  afterResponse,
  afterResponseSettled,
  trackAfterResponse,
  waitUntilOf,
} from './util/after-response'
import { DeferredWrites } from './util/deferred-writes'

/** The Worker bindings Nilpress needs. */
export type NilpressEnv = {
  DB: D1Database
  /**
   * The database of the anonymous, high-churn tables, with `auxDatabase: true` (form
   * submissions, login attempts, passkey challenges, the purge queue).
   */
  DB_AUX?: D1Database
  TURNSTILE_SECRET_KEY?: string
  /** The Turnstile site key themes render forms with (`ctx.form`); set with the secret. */
  TURNSTILE_SITE_KEY?: string
  /**
   * Cloudflare API token for cache purges. Without it, pages are cached for 60 seconds. Named
   * apart from wrangler's own token variables, so exporting it in a shell never changes which
   * account wrangler uses.
   */
  NILPRESS_PURGE_TOKEN?: string
  /** The Cloudflare zone of the site, for cache purges; with it the token needs only Cache Purge. */
  CF_ZONE_ID?: string
  /**
   * Optional secret that keys the stored password verifiers (an HMAC of the client-derived
   * key), so a copy of the database alone cannot be used to check password guesses. Set it
   * before launch: verifiers written without it (by the CLI, or before it was set) are rewritten
   * at the next sign-in, and a peppered one cannot be checked once it is removed.
   */
  NILPRESS_PASSWORD_PEPPER?: string
  /** The R2 bucket of the media library (objects under `media/`). */
  MEDIA?: R2Bucket
  /**
   * The private R2 bucket of form attachments (objects under `forms/`). Never give it a
   * domain: its files are served only through the admin API.
   */
  FORM_FILES?: R2Bucket
  /**
   * The static assets of the build, the admin app under `/admin/`. Without it, admin deep
   * links answer 404.
   */
  ASSETS?: Fetcher
}

/** The Hono environment of a Nilpress app: bindings plus per-request variables. */
export type NilpressAppEnv = {
  Bindings: NilpressEnv
  Variables: {
    /** The resolved configuration of this app. */
    config: ResolvedConfig
    principal: Principal
    repo: ContentRepo
    /**
     * The database of the anonymous, high-churn tables (`isAuxTable`): `DB_AUX` with
     * `auxDatabase`, else `DB`.
     */
    aux: D1Database
    /**
     * How the principal was authenticated; `'none'` for anonymous or an injected resolver, and
     * `'ticket'` on a route an upload ticket authorises (`isTicketRoute`: no principal is
     * resolved there, the route checks its ticket). The public form routes
     * (`isAnonymousRoute`) resolve no principal either, and stay `'none'`.
     */
    authMethod: 'token' | 'session' | 'ticket' | 'none'
    /** The plaintext session token when `authMethod` is `'session'`, else null. */
    sessionToken: string | null
    /**
     * Whether this request is a cache-bypassed render of the bench suite
     * (`BENCH_BYPASS_HEADER`): pages, crawl documents and anonymous API reads skip the edge
     * cache, and the principal is anonymous.
     */
    benchBypass: boolean
    /**
     * The session user's stored password (null without one), read with the session so that a
     * re-authentication costs no extra D1 call; undefined unless `authMethod` is `'session'`.
     */
    sessionPasswordHash?: string | null
    /**
     * Queue an event, delivered to plugin hooks after the response. Its audit row is written
     * after the response too, unless `audited` says the route wrote it in its own batch.
     */
    emit: (e: DomainEvent, opts?: { audited?: boolean }) => void
    /** Add cache tags to the purge that follows the response. */
    purge: (tags: string[]) => void
    /**
     * Writes that wait until after the response (one batch per database), such as a session's
     * sliding refresh and the audit rows of non-content events.
     */
    defer: DeferredWrites
  }
}

export interface CreateAppOptions {
  /**
   * Who is making the request. Defaults to API tokens and session cookies. An injected
   * resolver leaves `authMethod` at `'none'`, so the CSRF guard still applies.
   */
  resolvePrincipal?: (c: Context<NilpressAppEnv>) => Promise<Principal>
  /** The clock used for timestamps. Defaults to the current time. */
  now?: () => string
  /** Checks a Turnstile token on login and form posts. Defaults to Cloudflare's siteverify API. */
  verifyTurnstile?: typeof verifyTurnstile
  /** Extra sign-in methods, mounted under `/api/v1/auth/<name>`. */
  authProviders?: AuthProvider[]
  /** The edge cache of public pages and anonymous API reads. Defaults to `caches.default`. */
  cache?: Cache
  /**
   * Appended to every public cache key as `nv=<cacheVersion>` (`[A-Za-z0-9._-]`, 1 to 64
   * characters). Change it to make every earlier cached response a miss.
   */
  cacheVersion?: string
  /**
   * The asset manifest `nilpress build` writes (`<theme name>/<path>` → hashed key under
   * `/assets/`), read by `ctx.asset`.
   */
  assetManifest?: Record<string, string>
  /**
   * Purges edge-cached pages after content changes; `null` turns purging off (short-TTL
   * mode). Defaults to the Cloudflare API when `NILPRESS_PURGE_TOKEN` is set and the site host
   * is not on `workers.dev`, else `null`.
   */
  purgeClient?: PurgeClient | null
  /**
   * Development mode (default `false`): a theme read that may scan its collection is warned
   * about in the console (docs/themes.md, "What a read costs"). `nilpress dev` sets it.
   */
  dev?: boolean
}

/**
 * What only the startup warm-up (`system/warm-up.ts`) passes to `createWarmUpApp` and
 * `createWarmUpScheduledHandler`, never part of the public `CreateAppOptions`: its data is made
 * up, so `plugins: false` runs no plugin code. No hook is called or queued for delivery (nor
 * delivered by the cron's `deliveries` job), no plugin route is mounted, and `HookContext.fetch`
 * refuses every request (`refusedFetch`). The config's plugins still add their collections and
 * forms.
 */
export interface InternalAppOptions {
  plugins: boolean
}

/** Resolved configs, keyed by the input object, so each config is resolved once per isolate. */
const resolved = new WeakMap<NilpressConfigInput, ResolvedConfig>()

/**
 * The resolved config of `input`, resolved on first use and shared by every app (and scheduled
 * handler) built from it.
 */
export function resolveOnce(input: NilpressConfigInput): ResolvedConfig {
  let config = resolved.get(input)
  if (config === undefined) {
    config = resolveConfig(input)
    resolved.set(input, config)
  }
  return config
}

/**
 * Whether a request is a cache-bypassed render of the bench suite: a `GET` or `HEAD` with the
 * bench header, `BENCH_BYPASS_HEADER: 1` and an API token holding `settings.manage`. The token
 * is the principal the request resolved already: a request without both headers costs no more
 * than the header reads.
 */
function isBenchBypass(c: Context<NilpressAppEnv>): boolean {
  if (c.req.header(BENCH_BYPASS_HEADER) !== '1' || c.req.header(BENCH_HEADER) === undefined) {
    return false
  }
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return false
  return c.get('authMethod') === 'token' && can(c.get('principal'), 'settings.manage')
}

/** Writes a plugin log line to the console. */
function consoleLog(msg: string, extra?: Record<string, unknown>): void {
  if (extra === undefined) console.log(msg)
  else console.log(msg, extra)
}

/**
 * The Nilpress HTTP app. An invalid config throws a `ConfigError` here rather than on the
 * first request.
 *
 * The router is compiled before this returns (so its CPU is charged to startup, not to the first
 * request). Hono then refuses new routes: `app.get`, `app.post`, `app.route` and the like throw
 * "Can not add a route since the matcher is already built". Routes come from the config and its
 * plugins (`routes` under `/api/v1/plugins/<name>`, and `publicRoutes`), never from the
 * returned app. `createWorker` builds its app this way and does not expose it.
 */
export function createApp(
  input: NilpressConfigInput,
  opts: CreateAppOptions = {},
): Hono<NilpressAppEnv> & { precomputed: Readonly<Precomputed> } {
  return buildApp(input, opts, { plugins: true })
}

/**
 * The app of the startup warm-up: `createApp` without any plugin code (`InternalAppOptions`),
 * and never in development mode: its pages must neither log a warning nor use it up.
 */
export function createWarmUpApp(
  input: NilpressConfigInput,
  opts: CreateAppOptions,
): Hono<NilpressAppEnv> & { precomputed: Readonly<Precomputed> } {
  return buildApp(input, { ...opts, dev: false }, { plugins: false })
}

function buildApp(
  input: NilpressConfigInput,
  opts: CreateAppOptions,
  internal: InternalAppOptions,
): Hono<NilpressAppEnv> & { precomputed: Readonly<Precomputed> } {
  const config = resolveOnce(input)
  if (opts.cacheVersion !== undefined && !isCacheVersion(opts.cacheVersion)) {
    throw new ConfigError(['cacheVersion must match ^[A-Za-z0-9._-]{1,64}$'])
  }
  const providers = opts.authProviders ?? []
  validateAuthProviders(providers)
  const clock = opts.now ?? (() => new Date().toISOString())
  const resolvePrincipal = opts.resolvePrincipal ?? createPrincipalResolver(config, clock)
  const theme = config.theme
  if (theme !== undefined) checkThemeRoutes(config, theme)
  const routes = buildRouteTable(config, theme === undefined ? [] : themeRouteData(theme))
  const precomputed = precompute(config, routes, theme)
  const purgeClientFor = purgeClientResolver(config, opts.purgeClient)
  const plugins = internal.plugins ? config.plugins : []
  const bus = new HookBus(plugins)
  const checkTurnstile = opts.verifyTurnstile ?? verifyTurnstile
  warnAttachmentsWithoutTurnstile(config)

  const app = new Hono<NilpressAppEnv>()
  // First of all: a request of `nilpress bench --suite free` logs its class, this isolate's id
  // and how many marked requests the isolate has served, for the suite to read in the tail;
  // then, once its after-response work has settled, the D1 rows it read and wrote.
  app.use(async (c, next) => {
    const cls = c.req.header(BENCH_HEADER)
    if (cls === undefined) return next()
    logBenchRequest(cls)
    const rows: D1Rows = { rowsRead: 0, rowsWritten: 0 }
    c.env = meterEnv(c.env, rows)
    trackAfterResponse(c)
    try {
      await next()
    } finally {
      await afterResponseSettled(c, () => logRows(rows))
    }
  })
  if (!config.site.indexable) {
    // Outermost after the bench marker (which never answers), so that every response gets it:
    // pages, crawl documents, redirects, errors, the API and plugin routes alike.
    app.use(async (c, next) => {
      await next()
      try {
        c.res.headers.set('X-Robots-Tag', 'noindex')
      } catch {
        // Immutable headers (a fetched response): setting `c.res` copies it into a new one.
        c.res = new Response(c.res.body, c.res)
        c.res.headers.set('X-Robots-Tag', 'noindex')
      }
    })
  }
  app.use(async (c, next) => {
    // Before anything else: a config with auxDatabase fails every request without DB_AUX.
    let dbs: Databases
    try {
      dbs = databasesFor(config, c.env)
    } catch (err) {
      // The 500 goes to the client only: log it so the Worker's logs show it too.
      console.error(
        `Nilpress: ${(err as Error).message}: ${c.req.method} ${new URL(c.req.url).pathname} answered 500. Add the DB_AUX D1 binding to wrangler.jsonc (nilpress doctor checks it).`,
      )
      throw err
    }
    const aux = dbs.aux
    c.set('aux', aux)
    c.set('config', config)
    warnTurnstileKeys(config, c.env)
    const defer = new DeferredWrites()
    c.set('defer', defer)
    c.set('authMethod', 'none')
    c.set('sessionToken', null)
    if (isTicketRoute(c.req.method, c.req.path)) {
      c.set('authMethod', 'ticket')
      c.set('principal', ANONYMOUS)
    } else if (isAnonymousRoute(c.req.method, c.req.path)) {
      c.set('principal', ANONYMOUS)
    } else {
      c.set('principal', await resolvePrincipal(c))
    }
    c.set('benchBypass', isBenchBypass(c))
    if (c.get('benchBypass')) {
      // Rendered as anonymous: live content, no preview, the public Cache-Control.
      c.set('principal', ANONYMOUS)
      c.set('authMethod', 'none')
    }
    const events: DomainEvent[] = []
    const audited = new Set<DomainEvent>()
    const purgeTags = new Set<string>()
    const emit = (e: DomainEvent, opts?: { audited?: boolean }) => {
      events.push(e)
      if (opts?.audited === true) audited.add(e)
    }
    c.set('emit', emit)
    c.set('purge', (tags) => {
      for (const tag of tags) purgeTags.add(tag)
    })
    const url = new URL(c.req.url)
    const hookContext: HookContext = {
      env: c.env as HookContext['env'],
      config,
      request: { host: url.host, url: url.href },
      waitUntil: waitUntilOf(c),
      // One counter for the whole request: every hook shares it.
      fetch: countingFetch(internal.plugins ? (...args) => fetch(...args) : refusedFetch),
      log: consoleLog,
    }
    const absolute = (paths: string[]) => paths.map((path) => config.site.origin + path)
    const purgeClient = purgeClientFor(c.env)
    // Read with the write that changes live content, for the purge after the response.
    let purgeState: PurgeState | undefined
    const liveRead =
      purgeClient === null
        ? {}
        : {
            liveRead: {
              statement: () => purgeStateStatement(c.env.DB),
              rows: (rows: Record<string, unknown>[]) => {
                purgeState = purgeStateOf(rows[0])
              },
            },
          }
    c.set(
      'repo',
      new ContentRepo(c.env.DB, config, {
        now: clock,
        emit,
        paths: new PathIndex(c.env.DB, config, routes, clock),
        pathsChanged: (collection, id, changes) =>
          emit({
            type: 'site.pathsChanged',
            collection,
            id,
            added: absolute(changes.added),
            updated: absolute(changes.updated),
            removed: absolute(changes.removed),
          }),
        beforeSave: (e) => bus.beforeSave(e, hookContext),
        ...liveRead,
        // The audit row, then the media usage rows, commit or fail with each write.
        extraStatements: (w) => {
          const row = auditRowFor(w.event, clock())
          return [
            ...(row === null ? [] : [auditStatement(c.env.DB, row)]),
            ...usageStatements(c.env.DB, config, w.event, w.live, w.draft),
          ]
        },
      }),
    )
    await next()
    // One task after the response: the purge, then the deferred writes (the audit rows of
    // the events included), then the plugin hooks.
    if (events.length > 0 || purgeTags.size > 0 || defer.size > 0) {
      const deps = {
        db: c.env.DB,
        aux,
        dbs,
        config,
        now: clock,
        purgeClient,
        ...(purgeState === undefined ? {} : { purgeState }),
        bus,
        hookContext,
        purgeTags: [...purgeTags],
        defer,
        audited,
      }
      await afterResponse(c, flushRequestEvents(deps, events))
    }
  })
  // Before the CSRF guard, so that its 403 carries them too.
  app.use('/forms/*', formResponseHeaders)
  app.use(csrfGuard(config))
  app.use('/api/*', async (c, next) => {
    await next()
    c.res.headers.set('X-Robots-Tag', 'noindex')
    c.res.headers.set('X-Content-Type-Options', 'nosniff')
    // Admin reads are private; the anonymous API cache sets its own header on HIT and MISS.
    if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'private, no-store')
  })
  app.route('/api/v1/auth', authRoutes(config, { now: clock, verifyTurnstile: checkTurnstile }))
  for (const provider of providers) {
    const startSession = sessionStarter(config, clock, provider.name)
    const sub = new Hono<NilpressAppEnv>()
    provider.routes(sub, { startSession })
    app.route(`/api/v1/auth/${provider.name}`, sub)
  }
  app.route('/api/v1/auth/passkeys', passkeyRoutes(config, { now: clock }))
  for (const plugin of plugins) {
    if (plugin.routes === undefined) continue
    const sub = new Hono<NilpressAppEnv>()
    plugin.routes(sub)
    app.route(`/api/v1/plugins/${plugin.name}`, sub)
  }
  app.route('/api/v1', adminRoutes(config, { now: clock }))
  app.route('/api/v1', adminReadRoutes(config))
  app.route('/api/v1', adminSchemaRoutes(config, { now: clock, routes, purgeClientFor }))
  app.route('/api/v1', auditRoutes())
  app.route('/api/v1', redirectRoutes({ config, now: clock }))
  app.route('/api/v1', cacheStatusRoutes({ clientFor: purgeClientFor, now: clock }))
  app.route('/api/v1', maintenanceRoutes(config, { routes, now: clock, purgeClientFor }))
  app.route('/api/v1', mediaRoutes(config, { now: clock }))
  app.route('/api/v1/forms/:name', formRoutes(config, { now: clock }))
  app.route(
    '/api/v1',
    contentRoutes(
      config,
      { cache: opts.cache, cacheVersion: opts.cacheVersion, purgeClientFor },
      routes,
    ),
  )
  app.post(
    '/forms/:name',
    formIntake(config, { now: clock, verifyTurnstile: checkTurnstile, table: routes }),
  )
  app.post(
    '/forms/:name/uploads',
    formUploadTicket(config, { now: clock, verifyTurnstile: checkTurnstile }),
  )
  app.put('/forms/:name/uploads/:submissionId/:n', formUploadPut(config, { now: clock }))
  // Media objects, when no media domain serves the bucket. Before plugin routes and pages.
  app.get('/media/:id/:file', serveMedia(config, { cache: opts.cache, purgeClientFor }))
  // The admin app's deep links, with or without a theme. Before plugin routes and pages.
  app.route('/', adminShellRoutes(config, precomputed))
  for (const plugin of plugins) {
    for (const route of plugin.publicRoutes ?? []) app.get(route.path, route.handler)
  }
  // Without a theme the app is API-only. Hono answers HEAD with the GET handler, minus the body.
  if (theme !== undefined) {
    app.get(
      '*',
      publicHandler(config, theme, {
        table: routes,
        precomputed,
        now: clock,
        cache: opts.cache,
        cacheVersion: opts.cacheVersion,
        assetManifest: opts.assetManifest,
        purgeClientFor,
        dev: opts.dev,
      }),
    )
  }
  app.notFound(() => errorResponse(new ApiError('not_found', 'Not found')))
  app.onError((err) => errorResponse(err))
  // Compile Hono's RegExpRouter now: the CPU is charged to startup, not to the first request.
  for (const method of ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE']) {
    app.router.match(method, '/')
  }
  return Object.assign(app, { precomputed })
}
