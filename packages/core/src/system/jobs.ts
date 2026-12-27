import type { NilpressEnv } from '../app'
import { pruneAuditLog } from '../audit/audit'
import { cleanupExpired } from '../auth/bootstrap'
import { counterTablesOf, recountStep, startRecountStatements } from '../content/counters'
import type { ResolvedConfig } from '../content/resolve'
import { countingFetch, HookBus } from '../events/bus'
import type { DomainEvent, HookContext } from '../events/types'
import { sweepExpiredFormUploads } from '../forms/attachments'
import { MediaStore } from '../media/store'
import type { Plugin } from '../plugins/define'
import {
  type PurgeClient,
  PurgeService,
  type QueueRow,
  queueReadOf,
  queueReadStatements,
  readPurgeState,
} from '../site/purge'
import type { Databases } from './databases'

/** The jobs the cron runs, one per tick. */
export type JobName =
  | 'purge.flush'
  | 'deliveries'
  | 'auth.cleanup'
  | 'audit.prune'
  | 'uploads.sweep'
  | 'counters.recount'

/** What the cron has read before it picks a job: `np_jobs`, and the backlogs. */
export type TickState = {
  jobs: Map<JobName, { lastRunAt: string | null; more: boolean }>
  /** Queued purge tags, counted up to `COLLAPSE_ABOVE + 1` (`queueReadStatements`). */
  purgeBacklog: number
  /** The queued rows a flush would send (`queueReadStatements`). */
  purgeQueue: QueueRow[]
  /**
   * When the purge may be tried again after a refusal (`np_purge_state`, in `DB`); `null` when
   * it may be tried now. Read only once the flush is picked (`confirmPick`).
   */
  purgeNextAt: string | null
  /** Queued hook deliveries (`np_deliveries`), counted up to `deliveriesPerTick + 1`. */
  deliveries: number
}

/**
 * The statement that writes a job's `np_jobs` row (in `aux`). `probe` adds conditions that mark
 * the job `more` in SQL, evaluated in the batch right after the job's last delete: that delete
 * filled its batch (`changes()`), or rows of a table are still due.
 */
export type RecordJob = (more: boolean, probe?: MoreProbe) => D1PreparedStatement
export type MoreProbe = { changesAtLeast: number; existsSql: string; existsParams: unknown[] }

export type JobDeps = {
  config: ResolvedConfig
  env: NilpressEnv
  dbs: Databases
  /** The tick's time, an ISO timestamp. */
  at: string
  clock: () => string
  purgeClient: PurgeClient | null
  state: TickState
  record: RecordJob
  /** The plugins whose hooks the `deliveries` job calls: none in the startup warm-up. */
  plugins: Plugin[]
  /** What `HookContext.fetch` sends with: `fetch`, or `refusedFetch` in the startup warm-up. */
  fetch: typeof fetch
}

/**
 * `more` says the job left work for the next tick. `recorded` says the job wrote its own
 * `np_jobs` row in its last batch (`deps.record`); otherwise the tick writes it.
 */
export type JobResult = { more: boolean; recorded?: boolean }

export type Job = {
  name: JobName
  due(s: TickState, at: Date): boolean
  run(deps: JobDeps): Promise<JobResult>
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const WEEK_MS = 7 * 24 * HOUR_MS
/**
 * An upload is swept only this long after it expired: a PUT still streaming at its expiry, or a
 * completion that read its row just before, never races the sweep.
 */
export const UPLOAD_GRACE_MS = 15 * MINUTE_MS
/** Expired media uploads removed per tick: one R2 delete whatever the number. */
const MEDIA_SWEEP_BATCH = 20
/** Expired form uploads removed per tick: each one needs its own R2 listing. */
const FORM_SWEEP_BATCH = 1

const sinceLast = (s: TickState, name: JobName, at: Date, every: number) => {
  const last = s.jobs.get(name)?.lastRunAt ?? null
  return last === null || at.getTime() - Date.parse(last) >= every
}

/**
 * For `purge.flush`, `np_jobs.more` means "stalled": the last run made no progress (a retryable
 * failure, or it threw). A stalled flush loses its top priority, so it cannot starve the other
 * jobs, and runs again when nothing else is due. It is about progress, not about timing.
 */
const purgeStalled = (s: TickState) => s.jobs.get('purge.flush')?.more === true

const purgeFlush: Job = {
  name: 'purge.flush',
  due: (s, at) =>
    s.purgeBacklog > 0 && (s.purgeNextAt === null || s.purgeNextAt <= at.toISOString()),
  // One request a tick, of the rows the tick has read.
  async run({ dbs, clock, purgeClient, state, record }) {
    const service = new PurgeService(dbs.main, purgeClient, clock, dbs.aux)
    const r = await service.flushPurgeQueue({
      queue: { count: state.purgeBacklog, rows: state.purgeQueue },
      extra: [record(false)],
    })
    // The row went with the batch that took sent tags off the queue: progress. Else stalled.
    return { more: r.recorded !== true, recorded: r.recorded === true }
  },
}

/** A queued hook event is dropped after this many failed deliveries. */
const MAX_DELIVERY_ATTEMPTS = 5

/**
 * Hook deliveries (free platform): the oldest `limits.deliveriesPerTick` queued events, one
 * after the other (so a hook sees its events in order), each to every subscribed hook through
 * `HookBus.deliver`. Delivered rows are deleted in one batch. An event whose hook failed keeps
 * its row with `attempts` plus one (so its other hooks run again with it) and is dropped, with
 * an error line, at 5 attempts.
 */
const deliveries: Job = {
  name: 'deliveries',
  due: (s) => s.deliveries > 0,
  async run({ config, env, dbs, state, record, plugins, fetch: send }) {
    const aux = dbs.aux
    const limit = config.limits.deliveriesPerTick
    const { results } = await aux
      .prepare('SELECT id, event, attempts FROM np_deliveries ORDER BY enqueued_at, rowid LIMIT ?')
      .bind(limit)
      .all<{ id: string; event: string; attempts: number }>()
    const bus = new HookBus(plugins)
    const background: Promise<unknown>[] = []
    const origin = new URL(config.site.origin)
    const ctx: HookContext = {
      env: env as HookContext['env'],
      config,
      request: { host: origin.host, url: origin.href },
      waitUntil: (p) => {
        background.push(p)
      },
      // One counter for the whole tick: every hook of every event shares it.
      fetch: countingFetch(send),
      log: (msg, extra) => (extra === undefined ? console.log(msg) : console.log(msg, extra)),
    }
    const done: string[] = []
    const stmts: D1PreparedStatement[] = []
    for (const row of results) {
      let failures: { plugin: string; type: string }[]
      try {
        // The event is parsed for this call alone: its last hook may have it uncopied.
        failures = await bus.deliver(JSON.parse(row.event) as DomainEvent, ctx, { owned: true })
      } catch (err) {
        console.error('Nilpress: hook delivery failed', err)
        failures = [{ plugin: '?', type: '?' }]
      }
      if (failures.length === 0) {
        done.push(row.id)
      } else if (row.attempts + 1 >= MAX_DELIVERY_ATTEMPTS) {
        for (const f of failures) {
          console.error('Nilpress: hook delivery dropped after 5 attempts', {
            plugin: f.plugin,
            type: f.type,
          })
        }
        done.push(row.id)
      } else {
        stmts.push(
          aux.prepare('UPDATE np_deliveries SET attempts = attempts + 1 WHERE id = ?').bind(row.id),
        )
      }
    }
    await Promise.allSettled(background)
    if (done.length > 0) {
      stmts.unshift(
        aux
          .prepare(`DELETE FROM np_deliveries WHERE id IN (${done.map(() => '?').join(', ')})`)
          .bind(...done),
      )
    }
    const more = state.deliveries - done.length > 0
    await aux.batch([...stmts, record(more)])
    return { more, recorded: true }
  },
}

const authCleanup: Job = {
  name: 'auth.cleanup',
  due: (s, at) => sinceLast(s, 'auth.cleanup', at, HOUR_MS),
  async run({ config, dbs, at, record }) {
    const limit = config.limits.cleanupBatch
    const r = await cleanupExpired(dbs, at, limit, (sessionsFull) =>
      record(sessionsFull, {
        changesAtLeast: limit,
        existsSql: 'SELECT 1 FROM np_webauthn_challenges WHERE expires_at < ?',
        existsParams: [at],
      }),
    )
    return { more: r.more, recorded: r.recorded === true }
  },
}

const auditPrune: Job = {
  name: 'audit.prune',
  due(s, at) {
    const today3 = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), 3)
    if (at.getTime() < today3) return false
    const last = s.jobs.get('audit.prune')?.lastRunAt ?? null
    return last === null || Date.parse(last) < today3
  },
  async run({ config, dbs, at }) {
    const r = await pruneAuditLog(
      dbs.main,
      at,
      config.audit.retentionDays,
      config.limits.auditPruneBatch,
    )
    return { more: r.more }
  },
}

/**
 * Expired uploads, media and form attachments, in turns: each 15-minute slot sweeps one kind
 * (media in even slots, forms in odd ones), so a tick makes one R2 listing or delete. A run
 * that left rows continues in the same slot, so a backlog of one kind drains before the other
 * kind's turn.
 */
const uploadsSweep: Job = {
  name: 'uploads.sweep',
  due: (s, at) => sinceLast(s, 'uploads.sweep', at, 15 * MINUTE_MS),
  async run({ env, dbs, config, at, clock, record }) {
    const cutoff = new Date(Date.parse(at) - UPLOAD_GRACE_MS).toISOString()
    const media = Math.floor(Date.parse(at) / (15 * MINUTE_MS)) % 2 === 0
    if (media) {
      if (env.MEDIA === undefined) return { more: false }
      const store = new MediaStore(dbs.main, env.MEDIA, config, clock)
      const r = await store.sweepExpired(cutoff, MEDIA_SWEEP_BATCH)
      return { more: r.more }
    }
    if (env.FORM_FILES === undefined) return { more: false }
    const r = await sweepExpiredFormUploads(
      dbs.aux,
      env.FORM_FILES,
      cutoff,
      FORM_SWEEP_BATCH,
      record,
    )
    return { more: r.more, recorded: r.recorded === true }
  },
}

/**
 * The entries one tick of `counters.recount` counts, on every platform. Not
 * `limits.maintenanceBatch`: that sizes a request (`system.batch`, at most 1,000 rows), and at 5
 * entries a tick a run over 10,000 entries would take 33 hours.
 *
 * Review note (2026-12-26, local D1): a tick with a full batch of the dearest entries, each live
 * and with a draft in two locales, reads 2,950 rows with the swap at the end, under half of
 * `cron.tick`'s cap of 6,000 (100 entries read 3,270), in 4 D1 calls, the class's cap. Measured
 * again by `rows-budget.test.ts`.
 */
export const RECOUNT_BATCH = 90

/**
 * Counts every collection's entries into its counters again, a week after the last run, to put
 * right what a write outside the site left wrong. A run starts the recount of every collection
 * and takes one `recountStep` of `RECOUNT_BATCH` entries a tick, collection by
 * collection in name order; a recount another caller started (`nilpress counters recount`) is
 * finished with the rest. A run in progress is `more`: a step that fails is tried again on a
 * later tick, so the run does not stop half-way for a week.
 */
const countersRecount: Job = {
  name: 'counters.recount',
  due: (s, at) => sinceLast(s, 'counters.recount', at, WEEK_MS),
  async run({ config, dbs, state }) {
    const db = dbs.main
    const locales = config.locales.available
    const cols = [...config.collections.values()]
      .filter((c) => !c.singleton)
      .map(counterTablesOf)
      .sort((a, b) => (a.collection < b.collection ? -1 : 1))
    const inProgress = state.jobs.get('counters.recount')?.more === true
    if (!inProgress) {
      await db.batch([
        db.prepare('DELETE FROM np_counter_recounts'),
        db.prepare("DELETE FROM np_counters WHERE key >= '~'"),
        ...startRecountStatements(db, cols, { locales, restart: true }),
      ])
    }
    try {
      const at = new Map(cols.map((t) => [t.collection, '']))
      if (inProgress) {
        const { results } = await db
          .prepare('SELECT collection, cursor FROM np_counter_recounts')
          .all<{ collection: string; cursor: string }>()
        at.clear()
        for (const r of results) at.set(r.collection, r.cursor)
      }
      const [first, ...rest] = cols.filter((t) => at.has(t.collection))
      if (first === undefined) return { more: false }
      const { done } = await recountStep(db, first, {
        limit: RECOUNT_BATCH,
        restart: false,
        locales,
        cursor: at.get(first.collection) as string,
      })
      return { more: !done || rest.length > 0 }
    } catch (err) {
      console.error('Nilpress: a step of the counter recount failed', err)
      return { more: true }
    }
  },
}

/** Every job, in the order the picker tries the ones that come due on a timer. */
export const JOBS: readonly Job[] = [
  purgeFlush,
  deliveries,
  authCleanup,
  uploadsSweep,
  auditPrune,
  countersRecount,
]

/**
 * How long after its last run a due timer job is overdue: it then goes before queued
 * deliveries, so a steady stream of hook events cannot starve the maintenance jobs.
 */
const OVERDUE_MS: Partial<Record<JobName, number>> = {
  'auth.cleanup': 2 * HOUR_MS,
  'uploads.sweep': HOUR_MS,
  'audit.prune': 2 * 24 * HOUR_MS,
}

/** The jobs named by `filter`, the one that ran longest ago first. */
const byLastRun = (state: TickState, filter: (j: Job) => boolean) =>
  JOBS.filter(filter).sort((a, b) =>
    (state.jobs.get(a.name)?.lastRunAt ?? '').localeCompare(
      state.jobs.get(b.name)?.lastRunAt ?? '',
    ),
  )

/**
 * The job to run this tick, or `null`: a due purge flush that is not stalled; queued deliveries,
 * unless a timer job is overdue (see `OVERDUE_MS`; a job that never ran is; the one that ran
 * longest ago goes first); a job that left work (the one that ran longest ago first); else the
 * first job due on its timer. The counter recount takes a tick per `RECOUNT_BATCH` entries, a
 * long run on a large site, so it only gets the ticks no other job wants, and takes turns with a
 * stalled flush.
 */
export function pickJob(state: TickState, at: Date): JobName | null {
  const named = (name: JobName) => JOBS.find((j) => j.name === name) as Job
  const purgeDue = named('purge.flush').due(state, at)
  const waits = (j: Job) => j.name === 'purge.flush' || j.name === 'counters.recount'
  if (purgeDue && !purgeStalled(state)) return 'purge.flush'
  if (named('deliveries').due(state, at)) {
    const overdue = byLastRun(state, (j) => {
      const every = OVERDUE_MS[j.name]
      return every !== undefined && j.due(state, at) && sinceLast(state, j.name, at, every)
    })
    return overdue[0]?.name ?? 'deliveries'
  }
  const more = byLastRun(state, (j) => !waits(j) && state.jobs.get(j.name)?.more === true)
  if (more[0] !== undefined) return more[0].name
  const timed = JOBS.find((j) => !waits(j) && j.due(state, at))
  if (timed !== undefined) return timed.name
  // The two that wait for every other job: the one that ran longest ago first.
  const waiting = byLastRun(state, (j) => {
    if (j.name === 'purge.flush') return purgeDue
    return (
      j.name === 'counters.recount' && (state.jobs.get(j.name)?.more === true || j.due(state, at))
    )
  })
  return waiting[0]?.name ?? null
}

/**
 * The tick's state in one batch on `aux`: the `np_jobs` rows, the purge queue length and the
 * rows a flush would send (so the flush reads nothing more from `aux`). The purge backoff is in
 * `DB` and is read by `confirmPick`.
 */
export async function readTickState(
  aux: D1Database,
  deliveriesPerTick: number,
): Promise<TickState> {
  const [jobs, count, rows, queued] = await aux.batch<Record<string, unknown>>([
    aux.prepare('SELECT name, last_run_at, more FROM np_jobs'),
    ...queueReadStatements(aux),
    // Bounded: the job only needs to know whether a backlog is left past this tick's batch.
    aux
      .prepare('SELECT COUNT(*) AS n FROM (SELECT 1 FROM np_deliveries LIMIT ?)')
      .bind(deliveriesPerTick + 1),
  ])
  const queue = queueReadOf(count, rows)
  const state: TickState = {
    jobs: new Map(),
    purgeBacklog: queue.count,
    purgeQueue: queue.rows,
    purgeNextAt: null,
    deliveries: Number(queued?.results[0]?.n ?? 0),
  }
  for (const row of jobs?.results ?? []) {
    state.jobs.set(row.name as JobName, {
      lastRunAt: row.last_run_at as string,
      more: row.more === 1,
    })
  }
  return state
}

/**
 * Completes a pick: a pick of `purge.flush` reads the zone's backoff (`np_purge_state`, in `DB`)
 * only now, so no other job pays for the call, and turns into an idle tick (`null`) while a
 * refusal's backoff runs. Any other pick is returned as is.
 */
export async function confirmPick(
  name: JobName | null,
  state: TickState,
  main: D1Database,
  at: Date,
): Promise<JobName | null> {
  if (name !== 'purge.flush') return name
  state.purgeNextAt = (await readPurgeState(main)).nextAt
  return purgeFlush.due(state, at) ? name : null
}

/** The `RecordJob` of `name` at `at`, for `aux`. */
export function recorderFor(aux: D1Database, name: JobName, at: string): RecordJob {
  return (more, probe) => {
    const flag = probe
      ? `CASE WHEN ? OR changes() >= ? OR EXISTS (${probe.existsSql}) THEN 1 ELSE 0 END`
      : '?'
    const flagParams = probe
      ? [more ? 1 : 0, probe.changesAtLeast, ...probe.existsParams]
      : [more ? 1 : 0]
    return aux
      .prepare(
        `INSERT INTO np_jobs (name, last_run_at, more) VALUES (?, ?, ${flag}) ` +
          'ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at, more = excluded.more',
      )
      .bind(name, at, ...flagParams)
  }
}
