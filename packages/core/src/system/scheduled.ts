import {
  type CreateAppOptions,
  type InternalAppOptions,
  type NilpressEnv,
  resolveOnce,
} from '../app'
import type { NilpressConfigInput } from '../content/define'
import { refusedFetch } from '../events/bus'
import { purgeClientResolver } from '../site/purge'
import { logCronRun, logRows } from './contract'
import { type D1Rows, meterEnv } from './d1-rows'
import { databasesFor } from './databases'
import { confirmPick, JOBS, type JobName, pickJob, readTickState, recorderFor } from './jobs'

/**
 * The Worker's `scheduled` handler, for the single cron trigger every minute (`* * * * *`).
 * Each tick runs at most one small job, chosen from what `np_jobs` and the backlogs say
 * (`pickJob`): a due purge flush that is not stalled; queued hook deliveries, unless a timer job
 * is overdue (that job, the one that ran longest ago first); a job that left work (the one that
 * ran longest ago first); else the first job on its timer (expired auth rows hourly, expired
 * uploads every 15 minutes, the audit log once a day from 03:00 UTC); last, in turns, a stalled
 * flush and the weekly counter recount, which goes on for as many ticks as it needs. A tick costs
 * one read batch (plus, for a purge flush, the read of the zone's purge backoff in `DB`:
 * `confirmPick`), the job and one `np_jobs` write (usually inside the job's last batch), and
 * never uses `ctx.waitUntil`: the handler's promise resolves after the job.
 *
 * A failing job is logged and still recorded as run, so it waits for its next turn instead of
 * blocking the jobs behind it. With `auxDatabase` and no `DB_AUX` binding no job runs and the
 * problem is logged. Every tick logs the `nilpress-cron` marker (the job's name, or `idle`)
 * that `nilpress bench --suite free` reads in the tail, and once it is done the D1 rows it read
 * and wrote (`nilpress-rows`).
 */
export function createScheduledHandler(
  input: NilpressConfigInput,
  opts: ScheduledOptions = {},
): ExportedHandlerScheduledHandler<NilpressEnv> {
  return buildScheduledHandler(input, opts, { plugins: true })
}

/**
 * The scheduled handler of the startup warm-up: `createScheduledHandler` without any plugin code
 * (`InternalAppOptions`). The `deliveries` job calls no hook, whatever the queued event's type,
 * and its `HookContext.fetch` refuses every request.
 */
export function createWarmUpScheduledHandler(
  input: NilpressConfigInput,
  opts: ScheduledOptions,
): ExportedHandlerScheduledHandler<NilpressEnv> {
  return buildScheduledHandler(input, opts, { plugins: false })
}

type ScheduledOptions = Pick<CreateAppOptions, 'now' | 'purgeClient'>

function buildScheduledHandler(
  input: NilpressConfigInput,
  opts: ScheduledOptions,
  internal: InternalAppOptions,
): ExportedHandlerScheduledHandler<NilpressEnv> {
  const config = resolveOnce(input)
  const plugins = internal.plugins ? config.plugins : []
  const hookFetch: typeof fetch = internal.plugins ? (...args) => fetch(...args) : refusedFetch
  const clientFor = purgeClientResolver(config, opts.purgeClient)
  const clock = opts.now ?? (() => new Date().toISOString())

  return async (controller, bound) => {
    // The rows the tick reads and writes, logged once it is done.
    const rows: D1Rows = { rowsRead: 0, rowsWritten: 0 }
    try {
      await tick(controller, meterEnv(bound, rows))
    } finally {
      logRows(rows)
    }
  }

  async function tick(controller: ScheduledController, env: NilpressEnv): Promise<void> {
    // The tick's time is that of `opts.now()` when a clock is given (tests), else the time the
    // trigger was scheduled for, which a late start does not shift.
    const at = opts.now?.() ?? new Date(controller.scheduledTime).toISOString()
    let dbs: ReturnType<typeof databasesFor>
    try {
      dbs = databasesFor(config, env)
    } catch (err) {
      logCronRun('idle')
      console.error(`Scheduled jobs skipped: ${(err as Error).message}`)
      return
    }
    let name: JobName | null = null
    let marked = false
    try {
      const state = await readTickState(dbs.aux, config.limits.deliveriesPerTick)
      name = pickJob(state, new Date(at))
      // A flush whose backoff cannot be read counts as a flush that threw.
      name = await confirmPick(name, state, dbs.main, new Date(at))
      logCronRun(name ?? 'idle')
      marked = true
      if (name === null) return
      const job = JOBS.find((j) => j.name === name)
      if (job === undefined) return
      const record = recorderFor(dbs.aux, name, at)
      const result = await job.run({
        config,
        env,
        dbs,
        at,
        clock,
        purgeClient: clientFor(env),
        state,
        record,
        plugins,
        fetch: hookFetch,
      })
      if (result.recorded !== true) await record(result.more).run()
    } catch (err) {
      if (!marked) logCronRun(name ?? 'idle')
      console.error(`Scheduled job "${name ?? 'state'}" failed`, err)
      if (name !== null) {
        try {
          // A purge flush that threw is stalled (see `purgeStalled`); other jobs just wait.
          await recorderFor(dbs.aux, name, at)(name === 'purge.flush').run()
        } catch {
          // The next tick tries the job again.
        }
      }
    }
  }
}
