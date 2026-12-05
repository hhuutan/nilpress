import { auditRowFor, auditStatement } from '../audit/audit'
import type { ResolvedConfig } from '../content/resolve'
import type { ContentEvent } from '../content/types'
import {
  allCacheTag,
  changesLiveContent,
  type PurgeClient,
  PurgeService,
  type PurgeState,
  tagsForEvent,
} from '../site/purge'
import type { Databases } from '../system/databases'
import type { DeferredWrites } from '../util/deferred-writes'
import { newUuid } from '../util/id'
import type { HookBus } from './bus'
import type { DomainEvent, HookContext } from './types'

/** What the flush of one request needs. */
export interface FlushDeps {
  db: D1Database
  /** The database of the purge queue (`DB_AUX` with `auxDatabase`, else `db`). */
  aux?: D1Database
  config: ResolvedConfig
  now: () => string
  purgeClient: PurgeClient | null
  /** The purge state the request read with its write; without it the purge reads it. */
  purgeState?: PurgeState
  bus: HookBus
  hookContext: HookContext
  /** Cache tags the request added through `c.get('purge')`. */
  purgeTags?: string[]
  /** The request's deferred writes, flushed by this flush before the hooks run. */
  defer: DeferredWrites
  /** The databases `defer` writes to. */
  dbs: Databases
  /** Events whose audit row the request already wrote in its own batch. */
  audited?: ReadonlySet<DomainEvent>
}

/** The statement that queues one event for the cron's `deliveries` job. */
export function enqueueDeliveryStatement(
  aux: D1Database,
  event: DomainEvent,
  at: string,
): D1PreparedStatement {
  return aux
    .prepare('INSERT INTO np_deliveries (id, event, enqueued_at, attempts) VALUES (?, ?, ?, 0)')
    .bind(newUuid(), JSON.stringify(event), at)
}

const isContentEvent = (e: DomainEvent): e is ContentEvent => e.type.startsWith('entry.')

/**
 * The work that follows one request, run once after the response, in order:
 * 1. purge the cache tags of all content events and of `purgeTags`, in one purge: one request
 *    while no backlog or backoff holds it, else the tags are queued (its writes join `defer`);
 * 2. add the audit rows of the other events to `defer` (content events, and those in
 *    `audited`, were audited in their own write batch);
 * 3. flush `defer` (the session refresh, the audit rows, the purge queue): at most one batch
 *    per database, committed before any third-party code runs, so a slow or killed hook
 *    cannot lose them;
 * 4. deliver every event to the plugin hooks: on the paid platform right here; on the free one
 *    nothing runs in the request: each event with a subscribed hook is queued in
 *    `np_deliveries` (in `defer`, so step 3 commits it) and the cron's `deliveries` job runs
 *    its hooks.
 * The path index needs no step here: each write that changes live content updates it in its
 * own batch, and its `site.pathsChanged` event is among `events`. Each step's errors are
 * logged, never thrown.
 */
export async function flushRequestEvents(deps: FlushDeps, events: DomainEvent[]): Promise<void> {
  const { config } = deps
  const tags = new Set(deps.purgeTags)
  for (const e of events) {
    if (!isContentEvent(e) || !changesLiveContent(config, e)) continue
    for (const tag of tagsForEvent(config, e)) tags.add(tag)
  }

  if (tags.size > 0) {
    try {
      const service = new PurgeService(deps.db, deps.purgeClient, deps.now, deps.aux, {
        allTag: allCacheTag(config),
      })
      await service.purge([...tags], {
        defer: deps.defer,
        ...(deps.purgeState === undefined ? {} : { state: deps.purgeState }),
      })
    } catch (err) {
      console.error('Cache purge failed', err)
    }
  }

  for (const e of events) {
    if (isContentEvent(e) || deps.audited?.has(e) === true) continue
    const row = auditRowFor(e, deps.now())
    if (row !== null) deps.defer.add('main', auditStatement(deps.db, row))
  }

  const queued = config.platform === 'free'
  if (queued) {
    for (const e of events) {
      if (deps.bus.subscribes(e))
        deps.defer.add('aux', enqueueDeliveryStatement(deps.dbs.aux, e, deps.now()))
    }
  }

  await deps.defer.flush(deps.dbs)
  if (!queued && events.length > 0) await deps.bus.dispatch(events, deps.hookContext)
}
