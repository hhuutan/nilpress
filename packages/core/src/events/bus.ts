import type { EntryInput } from '../content/types'
import type { Plugin } from '../plugins/define'
import type { BeforeSaveEvent, DomainEvent, HookContext } from './types'

/** How long an after-response hook may run before it is logged and left behind. */
const DEFAULT_TIMEOUT_MS = 10_000

/** Outbound requests one hook call may make (Workers Free allows 50 per invocation). */
export const MAX_HOOK_FETCHES = 40

/** Keys `ctx.log` drops from its `extra` (compared lowercased). */
const SECRET_KEYS = new Set(['password', 'token', 'secret', 'authorization', 'cookie'])

const TIMED_OUT = Symbol('timed out')

/** `value` with secret keys removed from every plain object in it. */
function redact(value: unknown, depth = 0): unknown {
  if (depth > 8 || typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1))
  if (Object.getPrototypeOf(value) !== Object.prototype) return value
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value)) {
    if (!SECRET_KEYS.has(key.toLowerCase())) out[key] = redact(v, depth + 1)
  }
  return out
}

/**
 * `doFetch` that rejects its 41st call. Make one per invocation (a request, a cron tick) and
 * share it as `HookContext.fetch`, so every hook of the invocation counts on the same total.
 */
export function countingFetch(doFetch: typeof fetch): typeof fetch {
  let calls = 0
  return ((...args: Parameters<typeof fetch>) => {
    calls++
    if (calls > MAX_HOOK_FETCHES) {
      return Promise.reject(
        new Error(
          `Nilpress: more than ${MAX_HOOK_FETCHES} outbound requests in one invocation (Workers Free allows 50)`,
        ),
      )
    }
    return doFetch(...args)
  }) as typeof fetch
}

/**
 * The `fetch` of `HookContext` while plugins are off (the startup warm-up): it refuses every
 * request.
 */
export const refusedFetch: typeof fetch = () =>
  Promise.reject(new Error('No outbound request while plugins are off'))

/**
 * The context one plugin sees: `ctx` with a log prefixed by the
 * plugin name and redacted.
 */
function contextFor(plugin: Plugin, ctx: HookContext): HookContext {
  return {
    ...ctx,
    log: (msg, extra) => {
      const line = `[${plugin.name}] ${msg}`
      if (extra === undefined) ctx.log(line)
      else ctx.log(line, redact(extra) as Record<string, unknown>)
    },
  }
}

type AnyHook = (e: unknown, ctx: HookContext) => Promise<unknown>

/** Runs the hooks of the configured plugins. */
export class HookBus {
  private readonly plugins: Plugin[]
  private readonly timeoutMs: number

  constructor(plugins: Plugin[], opts: { timeoutMs?: number } = {}) {
    this.plugins = plugins
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  /**
   * Run the `entry.beforeSave` hooks in plugin order, each on the previous result, and return
   * the input to save. A `HookRejection` (or any other error) propagates to the caller.
   */
  async beforeSave(e: BeforeSaveEvent, ctx: HookContext): Promise<EntryInput> {
    let input = e.input
    for (const plugin of this.plugins) {
      const hook = plugin.hooks?.['entry.beforeSave']
      if (hook === undefined) continue
      const out = await hook({ ...e, input }, contextFor(plugin, ctx))
      if (out === undefined) continue
      if (typeof out === 'object' && out !== null && !Array.isArray(out)) input = out
      else
        console.error(
          `Plugin "${plugin.name}" hook entry.beforeSave returned a non-object; ignored`,
        )
    }
    return input
  }

  /**
   * Start every hook call of `events` at once and wait for all of them to settle or time out.
   * A failing or timed-out call is logged; this never throws.
   */
  async dispatch(events: DomainEvent[], ctx: HookContext): Promise<void> {
    const calls: Promise<boolean>[] = []
    for (const event of events) {
      for (const plugin of this.plugins) {
        const hook = plugin.hooks?.[event.type] as AnyHook | undefined
        if (hook !== undefined) calls.push(this.run(plugin, hook, event, ctx))
      }
    }
    await Promise.allSettled(calls)
  }

  /** Whether any plugin has a hook for `event`. */
  subscribes(event: DomainEvent): boolean {
    return this.plugins.some((p) => p.hooks?.[event.type] !== undefined)
  }

  /**
   * Run every subscribed hook of one event and wait for all of them. Returns the calls that
   * threw or timed out (`plugin`, `type`); logs each; never throws.
   *
   * With `owned`, the caller hands `event` over and keeps no reference to it (the cron's
   * `deliveries` job parses it from its queue row): the last subscribed hook gets `event`
   * itself instead of a copy. Every other hook still gets its own copy, taken before the last
   * hook starts (each call starts in its own microtask, in order), so no hook sees another's
   * changes.
   */
  async deliver(
    event: DomainEvent,
    ctx: HookContext,
    opts: { owned?: boolean } = {},
  ): Promise<{ plugin: string; type: string }[]> {
    const { type } = event
    const subscribed = this.plugins.filter((p) => p.hooks?.[type] !== undefined)
    const calls = subscribed.map((plugin, i) => {
      const hook = plugin.hooks?.[type] as AnyHook
      const copy = opts.owned !== true || i < subscribed.length - 1
      return this.run(plugin, hook, event, ctx, copy).then((ok) =>
        ok ? null : { plugin: plugin.name, type },
      )
    })
    const out = await Promise.all(calls)
    return out.filter((f) => f !== null)
  }

  /**
   * Whether the call finished in time without throwing. The hook gets a copy of `event`, or
   * `event` itself without `copy`.
   */
  private async run(
    plugin: Plugin,
    hook: AnyHook,
    event: DomainEvent,
    ctx: HookContext,
    copy = true,
  ): Promise<boolean> {
    const label = `Plugin "${plugin.name}" hook ${event.type}`
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), this.timeoutMs)
    })
    try {
      // A copy (unless the caller handed the event over: see `deliver`), so one plugin cannot
      // change what another one sees.
      const call = Promise.resolve().then(() =>
        hook(copy ? structuredClone(event) : event, contextFor(plugin, ctx)),
      )
      const outcome = await Promise.race([call, timeout])
      if (outcome === TIMED_OUT) {
        console.error(`${label} timed out after ${this.timeoutMs} ms`)
        return false
      }
      return true
    } catch (err) {
      console.error(`${label} failed`, err)
      return false
    } finally {
      clearTimeout(timer)
    }
  }
}
