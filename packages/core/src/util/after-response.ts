import type { Context } from 'hono'

/** The execution context of a Worker request, or `undefined` outside one (e.g. `app.request`). */
function executionContextOf(
  c: Context,
): { waitUntil(promise: Promise<unknown>): void } | undefined {
  try {
    return c.executionCtx
  } catch {
    // Hono throws when the request came without an execution context.
    return undefined
  }
}

/** The unsettled after-response work of each request that tracks it (`trackAfterResponse`). */
const tracked = new WeakMap<Context, Promise<unknown>[]>()

/** Keep the after-response work of this request, for `afterResponseSettled`. */
export function trackAfterResponse(c: Context): void {
  tracked.set(c, [])
}

/** Run `task` after the response through `waitUntil`, or inline outside a Worker request. */
export async function afterResponse(c: Context, task: Promise<unknown>): Promise<void> {
  tracked.get(c)?.push(task)
  const ctx = executionContextOf(c)
  if (ctx === undefined) await task
  else ctx.waitUntil(task)
}

/**
 * A `waitUntil` for work started during a request: the request's own, or outside a Worker
 * request one that only logs a failure.
 */
export function waitUntilOf(c: Context): (promise: Promise<unknown>) => void {
  const ctx = executionContextOf(c)
  return (promise) => {
    tracked.get(c)?.push(promise)
    if (ctx !== undefined) ctx.waitUntil(promise)
    else promise.catch((err) => console.error('Background task failed', err))
  }
}

/**
 * Runs `done` once the after-response work of this request has settled, the work that work
 * starts included: through `waitUntil`, after the response (inline outside a Worker request).
 * The request must track its work (`trackAfterResponse`) from its start.
 */
export async function afterResponseSettled(c: Context, done: () => void): Promise<void> {
  const tasks = tracked.get(c) ?? []
  const settle = async () => {
    while (tasks.length > 0) await Promise.allSettled(tasks.splice(0))
    done()
  }
  const ctx = executionContextOf(c)
  if (ctx === undefined) await settle()
  else ctx.waitUntil(settle())
}
