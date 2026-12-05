import { type Context, Hono } from 'hono'
import { jsonBody } from '../api/body'
import { ApiError } from '../api/errors'
import { requirePermission } from '../api/permissions'
import type { NilpressAppEnv } from '../app'
import type { ResolvedConfig } from '../content/resolve'
import { decodePath, trailingSlashTarget } from './router'

export type RedirectCode = 301 | 302 | 410

export interface Redirect {
  from: string
  /** The target path or absolute https URL; `null` for a 410. */
  to: string | null
  code: RedirectCode
  createdAt: string
  /** `auto` for rows the path index writes, `manual` for the API (and rows without a source). */
  source: 'auto' | 'manual'
}

type Row = {
  from_path: string
  to_path: string | null
  code: number
  created_at: string | null
  source: string | null
}

const toRedirect = (r: Row): Redirect => ({
  from: r.from_path,
  to: r.to_path,
  code: r.code as RedirectCode,
  createdAt: r.created_at ?? '',
  source: r.source === 'auto' ? 'auto' : 'manual',
})

/** The redirect row of a request path: where it goes (`null` for a 410) and how. */
export interface RedirectLookup {
  to: string | null
  code: RedirectCode
}

/** The statement that reads the redirect row of request path `path` (for another batch). */
export function redirectLookupStatement(db: D1Database, path: string): D1PreparedStatement {
  return db
    .prepare('SELECT to_path, code FROM np_redirects WHERE from_path = ?')
    .bind(path.normalize('NFC'))
}

/** The redirect of the rows `redirectLookupStatement` read, or `null` when there is none. */
export function redirectOf(rows: Record<string, unknown>[]): RedirectLookup | null {
  const row = rows[0]
  if (row === undefined) return null
  return { to: (row.to_path as string | null) ?? null, code: Number(row.code) as RedirectCode }
}

/** Redirects and 410s for URLs that no longer match a route (`np_redirects`). */
export class RedirectStore {
  private readonly db: D1Database
  private readonly now: () => string

  constructor(db: D1Database, now: () => string) {
    this.db = db
    this.now = now
  }

  async lookup(path: string): Promise<RedirectLookup | null> {
    const { results } = await redirectLookupStatement(this.db, path).all<Row>()
    return redirectOf(results)
  }

  async list(): Promise<Redirect[]> {
    const { results } = await this.db
      .prepare('SELECT * FROM np_redirects ORDER BY from_path')
      .all<Row>()
    return results.map(toRedirect)
  }

  /** Create or replace the redirect from `from`. Callers validate the values. */
  async put(from: string, to: string | null, code: RedirectCode): Promise<Redirect> {
    const row = await this.db
      .prepare(
        'INSERT INTO np_redirects (from_path, to_path, code, created_at, source) ' +
          "VALUES (?, ?, ?, ?, 'manual') ON CONFLICT (from_path) DO UPDATE SET " +
          'to_path = excluded.to_path, code = excluded.code, created_at = excluded.created_at, ' +
          "source = 'manual' RETURNING *",
      )
      .bind(from.normalize('NFC'), to, code, this.now())
      .first<Row>()
    return toRedirect(row as Row)
  }

  /** Whether a redirect from `from` existed. */
  async delete(from: string): Promise<boolean> {
    const res = await this.db
      .prepare('DELETE FROM np_redirects WHERE from_path = ?')
      .bind(from.normalize('NFC'))
      .run()
    return res.meta.changes > 0
  }
}

/** A site path: a single leading `/` (not `//` or `/\`), no whitespace or backslash. */
const PATH_RE = /^\/(?![/\\])[^\s\\]*$/
const HTTPS_RE = /^https:\/\/[^\s\\/]+(?:\/[^\s\\]*)?$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_RE = /[\u0000-\u001f\u007f]/
/** The base a site path is resolved against to normalize it; its host is never used. */
const BASE = 'https://x.invalid'

const isPath = (v: unknown): v is string => typeof v === 'string' && PATH_RE.test(v)

const badRequest = (message: string) => new ApiError('bad_request', message)

/** `pathname` in the site's trailing-slash form (`/` and dotted last segments are exempt). */
function conform(mode: 'never' | 'always', pathname: string): string {
  return trailingSlashTarget(mode, pathname) ?? pathname
}

/**
 * The key a request for `from` is looked up by: `from` as the URL parser normalizes it, in
 * the site's trailing-slash form (the public pipeline redirects any other form first), then
 * decoded once except for reserved characters, as the pipeline decodes request paths.
 */
function redirectKey(mode: 'never' | 'always', from: string): string {
  return decodePath(conform(mode, new URL(from, BASE).pathname))
}

/** A valid `from`: a site path without a query, a fragment or control characters. */
function parseFrom(mode: 'never' | 'always', from: string): string {
  if (!isPath(from) || CONTROL_RE.test(from)) {
    throw badRequest('"from" must be a path starting with a single "/"')
  }
  if (from.includes('?') || from.includes('#')) {
    throw badRequest('"from" cannot have a query or a fragment: requests are matched by path')
  }
  return redirectKey(mode, from)
}

/**
 * A valid `to`, as stored: a site path percent-encoded and in the site's trailing-slash form,
 * with its query kept, or an absolute https URL percent-encoded (`URL.href`). A fragment is
 * refused rather than silently dropped. A `to` that leads back to `key` is refused, whatever
 * its query: lookups ignore the query, so it would loop.
 */
function parseTo(config: ResolvedConfig, key: string, to: unknown): string {
  const mode = config.site.trailingSlash
  if (typeof to !== 'string' || !(isPath(to) || HTTPS_RE.test(to)) || CONTROL_RE.test(to)) {
    throw badRequest('"to" must be a path starting with a single "/" or an https URL')
  }
  if (to.includes('#')) throw badRequest('"to" cannot have a fragment')
  let url: URL
  try {
    url = new URL(to, BASE)
  } catch {
    throw badRequest('"to" must be a path starting with a single "/" or an https URL')
  }
  const loop = badRequest('A redirect cannot point to itself')
  if (isPath(to)) {
    const pathname = conform(mode, url.pathname)
    // Dot segments can leave `//host`, which a browser reads as another host.
    if (pathname.startsWith('//')) throw badRequest('"to" must not resolve to "//"')
    if (decodePath(pathname) === key) throw loop
    return pathname + url.search
  }
  if (url.protocol !== 'https:') throw badRequest('"to" must be an https URL')
  if (url.origin === config.site.origin && redirectKey(mode, url.pathname) === key) throw loop
  return url.href
}

function parseRedirect(
  config: ResolvedConfig,
  rawFrom: string,
  body: Record<string, unknown>,
): { from: string; to: string | null; code: RedirectCode } {
  const from = parseFrom(config.site.trailingSlash, rawFrom)
  const { code } = body
  if (code !== 301 && code !== 302 && code !== 410) {
    throw badRequest('"code" must be 301, 302 or 410')
  }
  if (code === 410) {
    if (body.to !== undefined && body.to !== null) throw badRequest('A 410 has no "to"')
    return { from, to: null, code }
  }
  return { from, to: parseTo(config, from, body.to), code }
}

/**
 * The manual redirects API (`/redirects`). Mount under `/api/v1`; needs `settings.manage`.
 * `from` is stored as requests are looked up (see `parseFrom`) and `to` percent-encoded, both
 * in the site's trailing-slash form, so a stored redirect can always fire and never loops
 * back to its own path.
 */
export function redirectRoutes(opts: {
  config: ResolvedConfig
  now: () => string
}): Hono<NilpressAppEnv> {
  const { config } = opts
  const routes = new Hono<NilpressAppEnv>()

  /** The redirect store, for a caller holding `settings.manage`. */
  const store = (c: Context<NilpressAppEnv>): RedirectStore => {
    const principal = c.get('principal')
    requirePermission(principal, 'settings.manage')
    return new RedirectStore(c.env.DB, opts.now)
  }

  /** The caller's user id; `store` has already refused anonymous callers. */
  const actorOf = (c: Context<NilpressAppEnv>): string | null => {
    const principal = c.get('principal')
    return principal.kind === 'anonymous' ? null : principal.id
  }

  routes.get('/redirects', async (c) => c.json(await store(c).list()))

  // `:from` is one URL-encoded segment; Hono decodes it once.
  routes.put('/redirects/:from', async (c) => {
    const redirects = store(c)
    const { from, to, code } = parseRedirect(config, c.req.param('from'), await jsonBody(c))
    const redirect = await redirects.put(from, to, code)
    c.get('emit')({
      type: 'redirect.changed',
      from: redirect.from,
      actor: actorOf(c),
      action: 'put',
    })
    return c.json(redirect)
  })

  // Deletes the row stored for `from` (its normalized key), else a row stored as given.
  routes.delete('/redirects/:from', async (c) => {
    const redirects = store(c)
    const from = c.req.param('from')
    const keys = [from]
    if (isPath(from) && !CONTROL_RE.test(from) && !/[?#]/.test(from)) {
      keys.unshift(redirectKey(config.site.trailingSlash, from))
    }
    let deleted = false
    for (const key of new Set(keys)) {
      if (await redirects.delete(key)) {
        deleted = true
        c.get('emit')({
          type: 'redirect.changed',
          from: key,
          actor: actorOf(c),
          action: 'delete',
        })
        break
      }
    }
    if (!deleted) throw new ApiError('not_found', 'Redirect not found')
    return c.body(null, 204)
  })

  return routes
}
