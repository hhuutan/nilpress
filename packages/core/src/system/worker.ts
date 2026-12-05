import { type CreateAppOptions, createApp, type NilpressEnv, resolveOnce } from '../app'
import type { NilpressConfigInput } from '../content/define'
import { createScheduledHandler } from './scheduled'
import { endWarmUp, type WarmUpReport, warmUp } from './warm-up'

/** The warm-up each Worker started (`warmUpOf`). */
const warmUps = new WeakMap<ExportedHandler<NilpressEnv>, Promise<WarmUpReport>>()

/**
 * The Worker of a Nilpress site: the HTTP app as `fetch` and the cron jobs as `scheduled`.
 * `nilpress build` generates an entry that default-exports it. Unless `performance.warmUp` is
 * `false`, it also warms the site's hot code paths before its first request (`warm-up.ts`).
 */
export function createWorker(
  input: NilpressConfigInput,
  opts: CreateAppOptions = {},
): ExportedHandler<NilpressEnv> {
  const app = createApp(input, opts)
  const scheduled = createScheduledHandler(input, opts)
  const worker: ExportedHandler<NilpressEnv> = {
    fetch: (req, env, ctx) => {
      endWarmUp()
      return app.fetch(req, env, ctx)
    },
    scheduled: (controller, env, ctx) => {
      endWarmUp()
      return scheduled(controller, env, ctx)
    },
  }
  if (resolveOnce(input).performance.warmUp) warmUps.set(worker, warmUp(input, opts))
  return worker
}

/**
 * What the startup warm-up of `worker` did (`null` when it started none): each request it sent
 * and its status. Its errors are silenced, so this is how a test sees how far a theme gets.
 */
export function warmUpOf(worker: ExportedHandler<NilpressEnv>): Promise<WarmUpReport> | null {
  return warmUps.get(worker) ?? null
}
