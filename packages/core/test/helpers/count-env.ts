import { expect, vi } from 'vitest'
import type { NilpressEnv } from '../../src/app'
import type { PurgeClient, PurgeResult } from '../../src/site/purge'
import { ENDPOINT_CLASSES, type EndpointClassId } from '../../src/system/contract'
import { countDb, type D1Call } from './count-db'

/** One binding call, in the order the request made it. */
export type BindingCall =
  | ({ binding: 'd1' } & D1Call)
  | { binding: 'r2'; method: string }
  | { binding: 'fetch'; target: 'purge' | string }

/** The measured calls of one run, and the D1 rows they read and wrote. */
export interface Counts {
  d1: number
  r2: number
  fetch: number
  rowsRead: number
  rowsWritten: number
}

const exercised = new Set<EndpointClassId>()

/** The endpoint classes `expectWithin` and `expectTickWithin` have run in this test file. */
export const exercisedClasses = (): ReadonlySet<EndpointClassId> => exercised

/** `bucket` with every method call counted. */
function countBucket(bucket: R2Bucket, record: (call: BindingCall) => void): R2Bucket {
  return new Proxy(bucket, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        record({ binding: 'r2', method: String(prop) })
        return value.apply(target, args)
      }
    },
  })
}

/**
 * `env` with its bindings counted: `DB` and `DB_AUX` (D1 calls of both, as the contract counts
 * them), `MEDIA` and `FORM_FILES` (R2 calls), and outbound requests: the calls of `purgeClient`
 * (inject it with `createApp({ purgeClient })`; it answers `purgeResults` in turn, then
 * success) and of `globalThis.fetch`, which is stubbed to answer `{"success":true}` (restore it
 * with `vi.restoreAllMocks()`). `log()` lists every call in order; `reset()` forgets them.
 */
export function countedEnv(env: NilpressEnv) {
  let log: BindingCall[] = []
  const record = (call: BindingCall) => {
    log.push(call)
  }
  // The call object itself, which gets its rows when the call answers.
  const d1 = (db: D1Database) =>
    countDb(db, (call) => record(Object.assign(call, { binding: 'd1' as const }))).db
  const purgeResults: PurgeResult[] = []
  const purgeClient: PurgeClient = {
    async purgeTags() {
      record({ binding: 'fetch', target: 'purge' })
      return purgeResults.shift() ?? { ok: true }
    },
  }
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input)
    record({ binding: 'fetch', target: url })
    return Response.json({ success: true })
  })
  const counted: NilpressEnv = {
    ...env,
    DB: d1(env.DB),
    ...(env.DB_AUX === undefined ? {} : { DB_AUX: d1(env.DB_AUX) }),
    ...(env.MEDIA === undefined ? {} : { MEDIA: countBucket(env.MEDIA, record) }),
    ...(env.FORM_FILES === undefined ? {} : { FORM_FILES: countBucket(env.FORM_FILES, record) }),
  }
  const count = (binding: BindingCall['binding']) =>
    log.filter((call) => call.binding === binding).length
  const rows = (key: 'rowsRead' | 'rowsWritten') =>
    log.reduce((n, call) => n + (call.binding === 'd1' ? call[key] : 0), 0)
  const counts = (): Counts => ({
    d1: count('d1'),
    r2: count('r2'),
    fetch: count('fetch'),
    rowsRead: rows('rowsRead'),
    rowsWritten: rows('rowsWritten'),
  })
  return {
    env: counted,
    purgeClient,
    purgeResults,
    d1: () => count('d1'),
    r2: () => count('r2'),
    fetch: () => count('fetch'),
    rowsRead: () => rows('rowsRead'),
    rowsWritten: () => rows('rowsWritten'),
    log: () => [...log],
    reset: () => {
      log = []
    },
    /**
     * Runs `run` from zero counts and asserts that its calls and the D1 rows they read
     * (after-response work included, so `run` must wait for it) stay within the caps of class
     * `cls`. Returns the response and the counts.
     */
    async expectWithin(
      cls: EndpointClassId,
      run: () => Promise<Response>,
    ): Promise<{ res: Response; counts: Counts }> {
      const { result, counts } = await within(cls, run)
      return { res: result, counts }
    },
    /** `expectWithin` for one cron tick, against the caps of class `cron.tick`. */
    async expectTickWithin(run: () => Promise<void>): Promise<Counts> {
      return (await within('cron.tick', run)).counts
    },
  }

  async function within<T>(
    cls: EndpointClassId,
    run: () => Promise<T>,
  ): Promise<{ result: T; counts: Counts }> {
    const caps = ENDPOINT_CLASSES.find((c) => c.id === cls)
    if (caps === undefined) throw new Error(`Unknown endpoint class ${cls}`)
    exercised.add(cls)
    log = []
    const result = await run()
    const measured = counts()
    const calls = log.map((c) =>
      c.binding === 'd1'
        ? `d1 ${c.method} (${c.sql.length}, ${c.rowsRead} rows read): ${c.sql
            .slice(0, 6)
            .map((s, i) => `[${c.statementRowsRead[i] ?? '?'}] ${s.slice(0, 60)}`)
            .join(' | ')}`
        : c.binding === 'r2'
          ? `r2 ${c.method}`
          : `fetch ${c.target}`,
    )
    const detail = `${cls}: ${JSON.stringify(measured)}\n${calls.join('\n')}`
    expect(measured.d1, detail).toBeLessThanOrEqual(caps.d1Max)
    expect(measured.r2, detail).toBeLessThanOrEqual(caps.r2Max)
    expect(measured.fetch, detail).toBeLessThanOrEqual(caps.fetchMax)
    expect(measured.rowsRead, detail).toBeLessThanOrEqual(caps.rowsReadMax)
    return { result, counts: measured }
  }
}
