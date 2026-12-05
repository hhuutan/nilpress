import { Hono } from 'hono'
import { requirePermission } from '../api/permissions'
import type { NilpressAppEnv, NilpressEnv } from '../app'
import type { ResolvedConfig } from '../content/resolve'
import type { ContentEvent } from '../content/types'
import { DeferredWrites } from '../util/deferred-writes'

/**
 * The outcome of one purge request. `retryable` failures are queued and sent again later;
 * `rateLimited` marks the zone's refusal for an empty token bucket (HTTP 429 with error code
 * 1134), which carries no `Retry-After`.
 */
export type PurgeResult =
  | { ok: true }
  | { ok: false; retryable: boolean; status: number; rateLimited?: true }

/** Purges edge-cached pages by cache tag. */
export type PurgeClient = { purgeTags(tags: string[]): Promise<PurgeResult> }

/** A row of `np_purge_queue`. */
export type QueueRow = { tag: string; enqueued_at: string; attempts: number | null }

/** The purge queue as the cron reads it: its length and the rows the next flush sends. */
export type QueueRead = { count: number; rows: QueueRow[] }

/** What `flushPurgeQueue` is told. */
export type FlushOptions = {
  /** The queue, when the caller has just read it (`queueReadStatements`). */
  queue?: QueueRead
  /** Statements for the queue's database, written in the batch that takes the sent tags off. */
  extra?: D1PreparedStatement[]
}

/** Cloudflare's limit on the tags of one purge request. */
export const MAX_TAGS_PER_REQUEST = 100
/** The zone's tag purges come from a bucket of 25 that refills at one token per 12 s. */
export const PURGE_REFILL_MS = 12_000
/** A random 0-6 s on top of the refill, so purges refused together are not retried together. */
export const PURGE_JITTER_MS = 6_000
/**
 * Above this many queued tags, the queue collapses into one `<host>:all` row as tags are
 * queued, so it never holds more rows than this.
 */
export const COLLAPSE_ABOVE = 500
/** The error code of a purge refused for an empty token bucket. */
const BUCKET_EMPTY_CODE = 1134
const CF_API = 'https://api.cloudflare.com/client/v4'
/** Zone names tried for a host: the host itself and up to two parents. */
const MAX_ZONE_LOOKUPS = 3

/** The hostname of `site.url`, which every cache tag starts with. */
export const siteHostname = (config: ResolvedConfig) => new URL(config.site.origin).hostname

/** The tag every cached page and API read carries: purging it empties the site's cache. */
export const allCacheTag = (config: ResolvedConfig) => `${siteHostname(config)}:all`

/**
 * The cache tags a content event invalidates: `<host>:s:<name>` for a singleton (so the `site`
 * singleton gives `<host>:s:site`, which every page carries), and `<host>:c:<collection>` plus
 * `<host>:e:<collection>:<id>` for a collection entry.
 */
export function tagsForEvent(config: ResolvedConfig, e: ContentEvent): string[] {
  const host = siteHostname(config)
  if (config.collections.get(e.collection)?.singleton === true) {
    return [`${host}:s:${e.collection}`]
  }
  return [`${host}:c:${e.collection}`, `${host}:e:${e.collection}:${e.id}`]
}

/**
 * Whether an event changes what the public site shows: publishing, unpublishing or deleting,
 * and saving in a collection without drafts (where a save is live at once).
 */
export function changesLiveContent(config: ResolvedConfig, e: ContentEvent): boolean {
  if (e.type === 'entry.afterSave') return config.collections.get(e.collection)?.drafts === false
  return (
    e.type === 'entry.afterPublish' ||
    e.type === 'entry.afterUnpublish' ||
    e.type === 'entry.afterDelete'
  )
}

const retryable = (status: number) => status === 429 || status >= 500

/** Whether a body's `errors` hold the code of an empty token bucket. */
function bucketEmpty(body: unknown): boolean {
  const errors = (body as { errors?: unknown } | null)?.errors
  return (
    Array.isArray(errors) &&
    errors.some((e) => (e as { code?: unknown } | null)?.code === BUCKET_EMPTY_CODE)
  )
}

/**
 * The result of a non-2xx response, or of a 2xx whose body does not say `success: true`. A 429
 * whose `errors` hold code 1134 is `rateLimited`; any other 429 or 5xx is only retryable.
 */
async function resultOf(res: Response): Promise<PurgeResult & { body?: unknown }> {
  if (!res.ok) {
    const failure = { ok: false, retryable: retryable(res.status), status: res.status } as const
    if (res.status !== 429) return failure
    const body = await res.json().catch(() => null)
    return bucketEmpty(body) ? { ...failure, rateLimited: true } : failure
  }
  const body = await res.json().catch(() => null)
  if ((body as { success?: unknown } | null)?.success === true) return { ok: true, body }
  return { ok: false, retryable: false, status: res.status }
}

/** The zone names to try for `host`, most specific first: never a single label, at most 3. */
function zoneNames(host: string): string[] {
  const labels = host.split('.')
  const names: string[] = []
  for (let i = 0; labels.length - i >= 2 && names.length < MAX_ZONE_LOOKUPS; i++) {
    names.push(labels.slice(i).join('.'))
  }
  return names
}

/**
 * A purge client for the Cloudflare API. Without `zoneId`, the zone is looked up by name on
 * the first purge (walking up from `zoneName`, the site host) and kept for the life of the
 * client; a failed lookup is tried again on the next purge.
 */
export function cloudflarePurgeClient(opts: {
  token: string
  zoneId?: string
  zoneName: string
  fetch?: typeof fetch
}): PurgeClient {
  const doFetch = opts.fetch ?? ((input, init) => fetch(input, init))
  const headers = { Authorization: `Bearer ${opts.token}`, 'Content-Type': 'application/json' }
  let zoneId: string | undefined = opts.zoneId

  async function lookupZone(): Promise<{ id: string } | Exclude<PurgeResult, { ok: true }>> {
    let status = 0
    for (const name of zoneNames(opts.zoneName)) {
      const url = `${CF_API}/zones?name=${encodeURIComponent(name)}`
      const res = await doFetch(url, { headers })
      const result = await resultOf(res)
      status = res.status
      if (!result.ok) {
        if (result.retryable) return result
        continue
      }
      const zones = (result.body as { result?: unknown }).result
      const zone = Array.isArray(zones)
        ? (zones as { id?: unknown; name?: unknown }[]).find((z) => z.name === name)
        : undefined
      if (typeof zone?.id === 'string') return { id: zone.id }
    }
    console.error(`No Cloudflare zone found for ${opts.zoneName}; cache purges are dropped`)
    return { ok: false, retryable: false, status }
  }

  return {
    async purgeTags(tags) {
      try {
        if (zoneId === undefined) {
          const zone = await lookupZone()
          if (!('id' in zone)) return zone
          zoneId = zone.id
        }
        const res = await doFetch(`${CF_API}/zones/${zoneId}/purge_cache`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ tags }),
        })
        const result = await resultOf(res)
        return result.ok ? { ok: true } : result
      } catch {
        // A network error: worth another try.
        return { ok: false, retryable: true, status: 0 }
      }
    },
  }
}

/**
 * Picks the purge client of a request's bindings: `override` when given (including `null`),
 * else a Cloudflare client when `NILPRESS_PURGE_TOKEN` is set and the site host is not on
 * `workers.dev`, else `null` (short-TTL mode). The Cloudflare client, and so its zone lookup,
 * is reused while the token and zone id stay the same.
 */
export function purgeClientResolver(
  config: ResolvedConfig,
  override?: PurgeClient | null,
): (env: NilpressEnv) => PurgeClient | null {
  const host = siteHostname(config)
  let cached: { key: string; client: PurgeClient } | undefined
  return (env) => {
    if (override !== undefined) return override
    const token = env.NILPRESS_PURGE_TOKEN
    if (!token || host.endsWith('.workers.dev')) return null
    const key = JSON.stringify([token, env.CF_ZONE_ID ?? null])
    if (cached?.key !== key) {
      const zoneId = env.CF_ZONE_ID
      const client = cloudflarePurgeClient({
        token,
        zoneName: host,
        ...(zoneId ? { zoneId } : {}),
      })
      cached = { key, client }
    }
    return cached.client
  }
}

/** The last purge request that failed for good: when, its HTTP status, the tags it dropped. */
export type PurgeFailure = { at: string; status: number; dropped: number }

/** The zone's purge pacing (`np_purge_state`, in `DB`), as a purge reads it before it sends. */
export type PurgeState = {
  /** No purge request before this time, set by the last refusal; `null` when none was refused. */
  nextAt: string | null
  /** Tags wait in the queue: new ones join them, for the cron flush. */
  backlog: boolean
  /** A permanent failure is recorded (`np_purge_failure`), for the next success to clear. */
  failed: boolean
}

/**
 * The statement that reads the purge state: always one row. A write that changes live content
 * reads it in its own read batch, so the purge after the response needs no read of its own.
 */
export function purgeStateStatement(db: D1Database): D1PreparedStatement {
  return db.prepare(
    "SELECT (SELECT next_at FROM np_purge_state WHERE id = 'zone') AS next_at, " +
      "(SELECT backlog FROM np_purge_state WHERE id = 'zone') AS backlog, " +
      "EXISTS (SELECT 1 FROM np_purge_failure WHERE id = 'last') AS failed",
  )
}

/** The purge state of the row `purgeStateStatement` read (none: no refusal, no backlog). */
export function purgeStateOf(row: Record<string, unknown> | null | undefined): PurgeState {
  return {
    nextAt: typeof row?.next_at === 'string' ? row.next_at : null,
    backlog: row?.backlog === 1,
    failed: row?.failed === 1,
  }
}

/** Reads the purge state: one D1 call. */
export async function readPurgeState(db: D1Database): Promise<PurgeState> {
  return purgeStateOf(await purgeStateStatement(db).first())
}

/**
 * The statements that read the queue for a flush: its length, counted up to `COLLAPSE_ABOVE + 1`
 * (a longer queue is only reported as longer, so a read never grows with the backlog), and the
 * rows the flush sends (the oldest 100). Read their results with `queueReadOf`.
 */
export function queueReadStatements(queue: D1Database): [D1PreparedStatement, D1PreparedStatement] {
  return [
    queue
      .prepare('SELECT COUNT(*) AS n FROM (SELECT 1 FROM np_purge_queue LIMIT ?)')
      .bind(COLLAPSE_ABOVE + 1),
    queue
      .prepare(
        'SELECT tag, enqueued_at, attempts FROM np_purge_queue ORDER BY enqueued_at, tag LIMIT ?',
      )
      .bind(MAX_TAGS_PER_REQUEST),
  ]
}

/** The queue of the results of `queueReadStatements`. */
export function queueReadOf(count: D1Result | undefined, rows: D1Result | undefined): QueueRead {
  return {
    count: Number((count?.results[0] as { n?: unknown } | undefined)?.n ?? 0),
    rows: (rows?.results ?? []) as QueueRow[],
  }
}

/** What a `PurgeService` is given beyond its databases, client and clock. */
export type PurgeServiceOptions = {
  /** A number in [0, 1) for the jitter of a backoff; `Math.random` by default. */
  random?: () => number
  /**
   * The site's `<host>:all` tag (`allCacheTag`). With it, queueing tags that takes the queue
   * past `COLLAPSE_ABOVE` rows replaces them all with this one tag, in SQL. Every service that
   * queues tags in production is given it.
   */
  allTag?: string
}

/**
 * Purges cache tags through a client, paced to the zone's tag-purge token bucket (25 tokens,
 * one more every 12 s). A purge sends one request of at most 100 tags; tags it cannot send now
 * wait in `np_purge_queue`, and the cron's `flushPurgeQueue` sends them, one request a tick.
 * After a refusal (or any failure worth retrying: 429, 5xx, network) no request goes out for
 * 12 s plus a jitter of up to 6 s (`np_purge_state.next_at`), on any path; tags of any other
 * failure are logged and dropped. Without a client (short-TTL mode), pages expire on their own
 * and `purge` does nothing.
 */
export class PurgeService {
  private readonly db: D1Database
  private readonly queue: D1Database
  private readonly client: PurgeClient | null
  private readonly now: () => string
  private readonly random: () => number
  private readonly allTag: string | undefined

  /**
   * `db` holds the purge state (`np_purge_state`) and the last permanent failure
   * (`np_purge_failure`); `queue` holds the purge queue (`np_purge_queue`, in `DB_AUX` with
   * `auxDatabase`), by default `db` too.
   */
  constructor(
    db: D1Database,
    client: PurgeClient | null,
    now: () => string,
    queue: D1Database = db,
    opts: PurgeServiceOptions = {},
  ) {
    this.db = db
    this.queue = queue
    this.client = client
    this.now = now
    this.random = opts.random ?? Math.random
    this.allTag = opts.allTag
  }

  /**
   * Purge `tags`. With no backlog and no backoff running, one request goes out with the first
   * 100 tags and the rest are queued. A refusal (or another retryable failure) queues every tag
   * and starts a backoff; a permanent failure drops the sent tags and is recorded; a success
   * clears a recorded failure. With a backlog or a backoff running, the tags are only queued,
   * so they coalesce for the next flush. Returns whether a request succeeded (always false
   * without a client).
   *
   * `state` is the purge state the caller read (else it is read here: one D1 call). With
   * `defer` (the purge that follows a request), every write joins `defer`: at most one batch
   * per database once it is flushed, and none after a plain success. Without it the writes are
   * sent before `purge` returns.
   */
  async purge(
    tags: string[],
    opts: { defer?: DeferredWrites; state?: PurgeState } = {},
  ): Promise<boolean> {
    const client = this.client
    const unique = [...new Set(tags)]
    if (client === null || unique.length === 0) return false
    const state = opts.state ?? (await readPurgeState(this.db))
    const defer = opts.defer ?? new DeferredWrites()
    const sent = await this.send(client, unique, state, defer)
    if (opts.defer === undefined) await defer.flush({ main: this.db, aux: this.queue })
    return sent
  }

  /**
   * Send one request from the queue, the cron's flush: the oldest 100 tags (a collapsed queue
   * holds one `<host>:all` row). It does not check the backoff: the cron does, before it picks
   * the flush.
   *
   * Success (or a permanent failure) takes the sent rows off the queue (only rows unchanged
   * since they were read: a request may have queued a tag again meanwhile, and its change may
   * have been committed after this request went out) and records the backlog left; a refusal
   * keeps the rows as they are and starts a backoff. `remaining` is the queue length read
   * before the send, less the rows sent. That length is counted only up to `COLLAPSE_ABOVE + 1`
   * (`queueReadStatements`), so `remaining` is capped at `COLLAPSE_ABOVE + 1` (less the rows
   * sent), whatever the queue's real length. Without a client (short-TTL mode) pages expire on
   * their own, so the queue is emptied.
   *
   * `queue` is the queue the caller has just read (else it is read here). `extra` are
   * statements for the queue's database that ride in the batch that takes the sent tags off (or
   * in the one that empties the queue); `recorded` says they were written.
   */
  async flushPurgeQueue(
    opts: FlushOptions = {},
  ): Promise<{ sent: number; remaining: number; recorded?: true }> {
    const extra = opts.extra ?? []
    const recorded = extra.length > 0 ? { recorded: true as const } : {}
    if (this.client === null) {
      const clear = this.queue.prepare('DELETE FROM np_purge_queue')
      if (extra.length === 0) await clear.run()
      else await this.queue.batch([clear, ...extra])
      return { sent: 0, remaining: 0, ...recorded }
    }
    const queue = opts.queue ?? (await this.readQueue())
    const rows = queue.rows.slice(0, MAX_TAGS_PER_REQUEST)
    if (rows.length === 0) return { sent: 0, remaining: queue.count }
    const result = await this.request(
      this.client,
      rows.map((r) => r.tag),
    )
    if (!result.ok && result.retryable) {
      await this.backoffStatement().run()
      return { sent: 0, remaining: queue.count }
    }
    if (!result.ok) {
      console.error(`Cache purge failed with status ${result.status}; dropped ${rows.length} tags`)
    }
    const remaining = Math.max(0, queue.count - rows.length)
    await this.write(
      [
        this.stateStatement(remaining > 0),
        this.outcomeStatement(result.ok ? null : { status: result.status, dropped: rows.length }),
      ],
      [this.dequeueStatement(rows), ...extra],
    )
    return { sent: result.ok ? rows.length : 0, remaining, ...recorded }
  }

  /**
   * The exact number of tags waiting in the queue. It reads the whole queue, so it runs only on
   * the status endpoints, which no endpoint class measures.
   */
  async queued(): Promise<number> {
    const row = await this.queue
      .prepare('SELECT COUNT(*) AS n FROM np_purge_queue')
      .first<{ n: number }>()
    return row?.n ?? 0
  }

  /**
   * The permanent failure (dropped tags) of the last purge request, kept until a request
   * succeeds; `null` when there is none. `dropped` counts every tag dropped since then.
   */
  async lastFailure(): Promise<PurgeFailure | null> {
    return this.db
      .prepare("SELECT at, status, dropped FROM np_purge_failure WHERE id = 'last'")
      .first<PurgeFailure>()
  }

  /** `purge` once its state is known: its writes join `defer`. */
  private async send(
    client: PurgeClient,
    tags: string[],
    state: PurgeState,
    defer: DeferredWrites,
  ): Promise<boolean> {
    if (state.backlog || (state.nextAt !== null && state.nextAt > this.now())) {
      // Tags are waiting, or the bucket is empty: these join the queue for the next flush.
      for (const stmt of this.enqueueStatements(tags)) defer.add('aux', stmt)
      if (!state.backlog) defer.add('main', this.stateStatement(true))
      return false
    }
    const sending = tags.slice(0, MAX_TAGS_PER_REQUEST)
    const rest = tags.slice(MAX_TAGS_PER_REQUEST)
    const result = await this.request(client, sending)
    if (!result.ok && result.retryable) {
      for (const stmt of this.enqueueStatements(tags)) defer.add('aux', stmt)
      defer.add('main', this.backoffStatement())
      return false
    }
    if (rest.length > 0) {
      for (const stmt of this.enqueueStatements(rest)) defer.add('aux', stmt)
      defer.add('main', this.stateStatement(true))
    }
    if (!result.ok) {
      console.error(
        `Cache purge failed with status ${result.status}; dropped ${sending.length} tags`,
      )
      defer.add('main', this.outcomeStatement({ status: result.status, dropped: sending.length }))
    } else if (state.failed) defer.add('main', this.outcomeStatement(null))
    return result.ok
  }

  private async readQueue(): Promise<QueueRead> {
    const [count, rows] = await this.queue.batch(queueReadStatements(this.queue))
    return queueReadOf(count, rows)
  }

  /** Writes `main` (statements for `db`) and `queue` (for the queue's database): one batch each. */
  private async write(main: D1PreparedStatement[], queue: D1PreparedStatement[]): Promise<void> {
    if (this.queue === this.db) {
      await this.db.batch([...queue, ...main])
      return
    }
    if (queue.length > 0) await this.queue.batch(queue)
    await this.db.batch(main)
  }

  /** One purge request; a client that throws counts as a retryable failure. */
  private async request(client: PurgeClient, tags: string[]): Promise<PurgeResult> {
    try {
      return await client.purgeTags(tags)
    } catch (err) {
      console.error('Cache purge request threw; the tags are queued for a retry', err)
      return { ok: false, retryable: true, status: 0 }
    }
  }

  /** Records whether tags wait in the queue; `nextAt` also starts a backoff. */
  private stateStatement(backlog: boolean, nextAt: string | null = null): D1PreparedStatement {
    return this.db
      .prepare(
        "INSERT INTO np_purge_state (id, next_at, backlog) VALUES ('zone', ?, ?) " +
          'ON CONFLICT (id) DO UPDATE SET ' +
          'next_at = COALESCE(excluded.next_at, np_purge_state.next_at), backlog = excluded.backlog',
      )
      .bind(nextAt, backlog ? 1 : 0)
  }

  /** A backoff after a refusal: no request for 12 s plus 0-6 s of jitter; tags are queued. */
  private backoffStatement(): D1PreparedStatement {
    const delay = PURGE_REFILL_MS + Math.round(this.random() * PURGE_JITTER_MS)
    return this.stateStatement(true, new Date(Date.parse(this.now()) + delay).toISOString())
  }

  private outcomeStatement(
    failure: { status: number; dropped: number } | null,
  ): D1PreparedStatement {
    if (failure === null) return this.db.prepare("DELETE FROM np_purge_failure WHERE id = 'last'")
    return this.db
      .prepare(
        "INSERT INTO np_purge_failure (id, at, status, dropped) VALUES ('last', ?, ?, ?) " +
          'ON CONFLICT (id) DO UPDATE SET at = excluded.at, status = excluded.status, ' +
          'dropped = np_purge_failure.dropped + excluded.dropped',
      )
      .bind(this.now(), failure.status, failure.dropped)
  }

  /**
   * The statement that deletes the rows of a snapshot (at most 100) that are unchanged. A row
   * a request queued or queued again while the send was in flight (new, or with other attempts
   * or time) stays: that request's change may have been committed after this send went out.
   * Each snapshot row looks its tag up by primary key (`CROSS JOIN` keeps the snapshot outside),
   * so the delete reads about two rows per sent tag, not the queue once per tag.
   */
  private dequeueStatement(rows: QueueRow[]): D1PreparedStatement {
    return this.queue
      .prepare(
        'DELETE FROM np_purge_queue WHERE rowid IN (SELECT q.rowid FROM json_each(?) AS s ' +
          "CROSS JOIN np_purge_queue q ON q.tag = s.value ->> '$.tag' " +
          "WHERE s.value ->> '$.enqueued_at' = q.enqueued_at " +
          "AND s.value ->> '$.attempts' IS q.attempts)",
      )
      .bind(JSON.stringify(rows))
  }

  /**
   * Queue `tags`, counting another attempt for tags already queued (which keep their time).
   * With `allTag`, when the queue then holds more than `COLLAPSE_ABOVE` rows, `allTag` is
   * queued (or counts another attempt) and every other row is deleted, all in SQL: the queue
   * stays bounded and a flush never reads more than 100 rows. A flush in flight is safe: its
   * snapshot rows are gone (its dequeue deletes nothing) and the `allTag` row is new or has
   * other attempts, so it stays.
   */
  private enqueueStatements(tags: string[]): D1PreparedStatement[] {
    const at = this.now()
    const insert = this.queue
      .prepare(
        'INSERT INTO np_purge_queue (tag, enqueued_at, attempts) ' +
          'SELECT value, ?, 1 FROM json_each(?) WHERE true ' +
          'ON CONFLICT (tag) DO UPDATE SET attempts = COALESCE(attempts, 0) + 1',
      )
      .bind(at, JSON.stringify(tags))
    if (this.allTag === undefined) return [insert]
    const over = 'EXISTS (SELECT 1 FROM np_purge_queue LIMIT 1 OFFSET ?)'
    return [
      insert,
      this.queue
        .prepare(
          'INSERT INTO np_purge_queue (tag, enqueued_at, attempts) ' +
            `SELECT ?, ?, 1 WHERE ${over} ` +
            'ON CONFLICT (tag) DO UPDATE SET attempts = COALESCE(attempts, 0) + 1',
        )
        .bind(this.allTag, at, COLLAPSE_ABOVE),
      this.queue
        .prepare(`DELETE FROM np_purge_queue WHERE tag <> ? AND ${over}`)
        .bind(this.allTag, COLLAPSE_ABOVE),
    ]
  }
}

/**
 * The cache status API (`GET /system/cache`): the purge mode, the queued tag count and the last
 * permanent purge failure (`null` once a purge succeeds). Mount under `/api/v1`; needs
 * `settings.manage`.
 */
export function cacheStatusRoutes(opts: {
  clientFor: (env: NilpressEnv) => PurgeClient | null
  now: () => string
}): Hono<NilpressAppEnv> {
  const routes = new Hono<NilpressAppEnv>()
  routes.get('/system/cache', async (c) => {
    const principal = c.get('principal')
    requirePermission(principal, 'settings.manage')
    const client = opts.clientFor(c.env)
    const service = new PurgeService(c.env.DB, client, opts.now, c.get('aux'))
    const [queued, lastFailure] = await Promise.all([service.queued(), service.lastFailure()])
    return c.json({ mode: client === null ? 'short-ttl' : 'purge', queued, lastFailure })
  })
  return routes
}
