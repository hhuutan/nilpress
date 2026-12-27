import { Hono } from 'hono'
import { optionalJsonBody } from '../api/body'
import { ApiError } from '../api/errors'
import { requirePermission } from '../api/permissions'
import type { NilpressAppEnv, NilpressEnv } from '../app'
import type { ResolvedConfig } from '../content/resolve'
import { indexedSlugField, PathIndex } from '../site/paths'
import { allCacheTag, type PurgeClient, PurgeService } from '../site/purge'
import type { RouteDef } from '../site/router'

type Batch = { processed: number; cursor: string | null }

const badRequest = (message: string) => new ApiError('bad_request', message)

/**
 * One maintenance call over `eligible` (collection names, in order), from a body
 * `{ collection?, cursor? }`. The cursor is `<collection>:<id>` (an empty id starts the
 * collection). Without `collection`, a finished collection hands over to the next eligible one;
 * the last one, or the given one, ends with `cursor: null`.
 */
async function walk(
  body: Record<string, unknown>,
  eligible: string[],
  run: (collection: string, cursor: string | null) => Promise<Batch>,
): Promise<Batch> {
  const { collection, cursor } = body
  if (collection !== undefined && typeof collection !== 'string') {
    throw badRequest('collection must be a string')
  }
  if (collection !== undefined && !eligible.includes(collection)) {
    throw badRequest(`"${collection}" is not a collection this operation applies to`)
  }
  if (cursor !== undefined && cursor !== null && typeof cursor !== 'string') {
    throw badRequest('cursor must be a string or null')
  }
  let target: string | undefined = collection ?? eligible[0]
  let after: string | null = null
  if (typeof cursor === 'string') {
    const colon = cursor.indexOf(':')
    target = colon < 0 ? undefined : cursor.slice(0, colon)
    if (
      target === undefined ||
      !eligible.includes(target) ||
      (collection !== undefined && target !== collection)
    ) {
      throw badRequest('Malformed cursor')
    }
    after = cursor.slice(colon + 1) || null
  }
  if (target === undefined) return { processed: 0, cursor: null }
  const r = await run(target, after)
  if (r.cursor !== null) return { processed: r.processed, cursor: `${target}:${r.cursor}` }
  const next = collection === undefined ? eligible[eligible.indexOf(target) + 1] : undefined
  return { processed: r.processed, cursor: next === undefined ? null : `${next}:` }
}

/**
 * The maintenance API, mounted under `/api/v1`; every route needs `settings.manage`:
 * - `POST /system/reindex`: rebuild the FTS rows of collections with searchable fields;
 * - `POST /system/paths/reconcile`: re-sync the path index (and its redirects) of collections
 *   with an item route, e.g. after a route changed;
 * - `POST /system/counters/recount`: count the entries of collections into their counters again;
 * - `POST /system/cache/purge`: purge every cached page (`<host>:all`).
 *
 * The first three take `{ collection?, cursor? }` and answer `{ processed, cursor }`: call again
 * with the cursor until it is `null`.
 */
export function maintenanceRoutes(
  config: ResolvedConfig,
  opts: {
    routes: RouteDef[]
    now: () => string
    purgeClientFor: (env: NilpressEnv) => PurgeClient | null
  },
): Hono<NilpressAppEnv> {
  const all = [...config.collections.values()].map((c) => c.name).sort()
  const searchable = all.filter((name) => config.collections.get(name)?.tables.fts !== null)
  const routed = all.filter((name) => indexedSlugField(config, opts.routes, name) !== null)
  const counted = all.filter((name) => config.collections.get(name)?.singleton === false)

  const app = new Hono<NilpressAppEnv>()
  app.post('/system/reindex', async (c) => {
    requirePermission(c.get('principal'), 'settings.manage')
    const repo = c.get('repo')
    const body = await optionalJsonBody(c)
    return c.json(
      await walk(body, searchable, (col, cursor) =>
        repo.reindexBatch(col, cursor, {
          limit: config.limits.maintenanceBatch,
          maxBytes: config.limits.maintenanceBytes,
        }),
      ),
    )
  })
  app.post('/system/paths/reconcile', async (c) => {
    requirePermission(c.get('principal'), 'settings.manage')
    const index = new PathIndex(c.env.DB, config, opts.routes, opts.now)
    const body = await optionalJsonBody(c)
    return c.json(
      await walk(body, routed, (col, cursor) =>
        index.reconcileBatch(col, cursor, { limit: config.limits.maintenanceBatch }),
      ),
    )
  })
  app.post('/system/counters/recount', async (c) => {
    requirePermission(c.get('principal'), 'settings.manage')
    const repo = c.get('repo')
    const body = await optionalJsonBody(c)
    return c.json(
      await walk(body, counted, (col, cursor) =>
        repo.recountBatch(col, cursor, { limit: config.limits.maintenanceBatch }),
      ),
    )
  })
  app.post('/system/cache/purge', async (c) => {
    requirePermission(c.get('principal'), 'settings.manage')
    const client = opts.purgeClientFor(c.env)
    const service = new PurgeService(c.env.DB, client, opts.now, c.get('aux'), {
      allTag: allCacheTag(config),
    })
    // False in short-TTL mode (pages expire within 60 s) and when the request is queued.
    const purged = await service.purge([allCacheTag(config)])
    return c.json({
      mode: client === null ? 'short-ttl' : 'purge',
      purged,
      queued: await service.queued(),
    })
  })
  return app
}
