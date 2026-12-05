/**
 * The version the deployed Worker reports in its bench markers: a copy of `VERSION` in
 * `index.ts` (which this module cannot import: node loads it on its own, for the scripts).
 * A test keeps the two in step.
 */
export const WORKER_VERSION = '0.1.0-beta.1'

/**
 * The Workers Free plan contract: what every invocation of a Nilpress site must fit, measured
 * on a real Free account with `nilpress bench --suite free`.
 */
export const FREE_CONTRACT = {
  /** CPU per invocation (each request and each cron tick, `waitUntil` work included), fresh isolates included. */
  cpuLimitMs: 10,
  /** The design target: p99 CPU per endpoint class on a real Free account, fresh isolates included. */
  p99TargetMs: 7,
  /** The warm JS budget of a hot path, binding calls aside. */
  warmJsBudgetMs: 1.5,
  /** Module init ("Worker Startup Time"). */
  startupMaxMs: 300,
  /** No request buffers more than this. */
  maxBufferedBytes: 8 * 1024 * 1024,
  /** Outbound `fetch` calls per invocation. */
  maxFetchPerInvocation: 40,
} as const

export type EndpointClassId =
  // Pages and crawl documents.
  | 'page.hit'
  | 'page.static'
  | 'page.item'
  | 'page.list'
  | 'page.search'
  | 'page.notFound'
  | 'crawl.sitemap'
  | 'crawl.feed'
  | 'media.serve'
  // API and admin.
  | 'api.read'
  | 'admin.read'
  | 'admin.dashboard'
  | 'admin.save'
  | 'admin.publish'
  // Sign-in.
  | 'auth.salt'
  | 'auth.login'
  | 'auth.reauth'
  // Uploads, forms and maintenance.
  | 'media.ticket'
  | 'media.put'
  | 'media.complete'
  | 'form.submit'
  | 'form.ticket'
  | 'form.put'
  | 'export.page'
  | 'system.batch'
  | 'cron.tick'

/**
 * The D1 quotas of a Workers Free account, per day (UTC) and for all its databases together.
 * Past either one, every D1 query of the account fails (error 7500) until 00:00 UTC.
 */
export const FREE_D1_DAILY = {
  rowsRead: 5_000_000,
  rowsWritten: 100_000,
} as const

/**
 * An endpoint class and its caps per invocation, after-response work included. D1 calls count
 * `DB` and `DB_AUX` together: each `first`/`all`/`run`/`raw`, each `batch` and each `exec` is
 * one call. `rowsReadMax` caps the D1 rows those calls read (`meta.rows_read`, summed) on the
 * reference site: 1,000 entries in two locales.
 */
export type EndpointClass = {
  id: EndpointClassId
  kind: 'request' | 'cron'
  d1Max: number
  r2Max: number
  fetchMax: number
  rowsReadMax: number
}

const request = (
  id: EndpointClassId,
  d1Max: number,
  r2Max: number,
  fetchMax: number,
  rowsReadMax: number,
) => ({ id, kind: 'request', d1Max, r2Max, fetchMax, rowsReadMax }) as const

/**
 * Every endpoint class. Tests enforce every cap, the CI proxy the call caps: changing one needs a
 * review note.
 *
 * Review note on `rowsReadMax` (`test/rows-budget.test.ts` measures every reading class at
 * 1,000 entries in two locales; the others come from `test/d1-budget.test.ts`): each cap is the
 * worst request measured plus about a third, rounded up (small caps keep some slack). The worst
 * requests are O(entries), never worse: a list's total (`COUNT(*)` over the visible entries,
 * about 2 rows an entry), a deep `offset` (about 3 rows a skipped entry, in each statement of
 * the read: api.read and admin.read at offset 980), a filter on an unindexed field
 * (page.static: the test theme's home lists featured projects), the sitemap index (a count of
 * the indexable paths, 1 row a path; a chunk reads 1 row a path it skips and 1 a URL per locale),
 * the admin dashboard and admin lists (a scan of the draft overlay per part) and the audit
 * prune (4 rows a pruned row, 1,000 a tick). page.hit and media.serve read no D1 row.
 * page.list counts nothing unless its route sets `count`: it reads its page and one entry past
 * it, O(perPage + offset); its cap is page 2 at the widest page (`limits.listPageSize`).
 *
 * Review note on `d1Max` of page.item and page.list (3 → 2): a published page reads in one D1
 * batch (`runPagePlan`), its media and an item's relation targets included; a `q` call its
 * `load` could not announce costs one more.
 *
 * Review note on `rowsReadMax` of page.item (200 → 350, the one cap raised): the 200 was set on a
 * typical item (about 70 rows) and was wrong for the worst case, an item with a category, a
 * 12-image gallery and 20 related entries, which reads 250 rows (244 on the real account). The
 * cap is that worst plus a third, rounded up to 50.
 *
 * Review note on `rowsReadMax` of page.list (1,850 → 700), page.search (2,500 → 850) and
 * crawl.feed (1,000 → 250): a list route's items, search results and the feed are summaries
 * (`summaryFields`), read in one statement each, the page with its entries' locale rows and
 * media: no second and third pass over the page for the locale and relation rows. Measured:
 * page 2 at 48 a page 495 rows (was 1,621), a search for a word in a tenth of the entries 631
 * (was 2,020), the feed 157 at five locales (was 475) and 154 at two (was 607). Each cap is the
 * worst plus about a third.
 *
 * Review note on `rowsReadMax` of page.list (700 → 500): `limits.listPageSize` on Free went from
 * 48 to 36 entries a page. Measured: page 2 at 36 a page 375 rows (377 on the real account).
 * The cap is that plus a third.
 */
export const ENDPOINT_CLASSES: readonly EndpointClass[] = [
  request('page.hit', 0, 0, 0, 0),
  request('page.static', 2, 0, 0, 6_000),
  request('page.item', 2, 1, 0, 350),
  request('page.list', 2, 1, 0, 500),
  request('page.search', 3, 0, 0, 850),
  request('page.notFound', 3, 0, 0, 50),
  request('crawl.sitemap', 2, 0, 0, 2_700),
  request('crawl.feed', 2, 0, 0, 250),
  request('media.serve', 0, 1, 0, 0),
  request('api.read', 2, 0, 0, 20_000),
  request('admin.read', 3, 0, 0, 20_000),
  request('admin.dashboard', 3, 0, 0, 12_000),
  request('admin.save', 4, 0, 0, 200),
  request('admin.publish', 5, 0, 1, 300),
  request('auth.salt', 2, 0, 0, 20),
  request('auth.login', 5, 0, 1, 100),
  request('auth.reauth', 5, 0, 0, 100),
  request('media.ticket', 2, 0, 0, 50),
  request('media.put', 1, 1, 0, 20),
  request('media.complete', 3, 1, 0, 50),
  request('form.submit', 3, 1, 1, 50),
  request('form.ticket', 3, 0, 1, 50),
  request('form.put', 1, 1, 0, 20),
  request('export.page', 2, 0, 0, 1_000),
  request('system.batch', 4, 0, 0, 1_000),
  // Review note: the per-job maximum is 4 D1 calls and 2 R2 calls, with split databases (one
  // database makes no more). 4 D1: purge.flush (the aux read, its backoff's read in DB, then a
  // write to each database, the np_jobs row in the aux one) and the media turn of uploads.sweep
  // (the aux read, its read and delete in DB, the np_jobs row). 2 R2: the forms turn of
  // uploads.sweep (a prefix list and a delete). auth.cleanup and audit.prune make 3 D1 calls.
  // Rows: audit.prune reads about 4,000 (a full batch of 1,000); purge.flush about 2,000 with a
  // full queue (500 tags: its count and sorted read, then a delete that looks each of the 100
  // sent tags up by key); an idle tick about 10.
  { id: 'cron.tick', kind: 'cron', d1Max: 4, r2Max: 2, fetchMax: 40, rowsReadMax: 6_000 },
]

/** The request header of `nilpress bench --suite free`: its value is the endpoint class. */
export const BENCH_HEADER = 'x-nilpress-bench'

/**
 * The request header (value `1`) with which `nilpress bench --suite free` renders a cacheable
 * class past the edge cache: a page, a crawl document or an anonymous API read is rendered
 * without the edge lookup and not stored, marked `x-nilpress-cache: BYPASS`, so that a repeat
 * of the class measures a real render rather than a cache hit. It counts only on a `GET` or
 * `HEAD` that also carries `BENCH_HEADER` and an API token with `settings.manage`; the request
 * is then served as anonymous (live content, no preview, the public `Cache-Control`). Without
 * all three, it changes nothing.
 */
export const BENCH_BYPASS_HEADER = 'x-nilpress-bench-bypass'

/**
 * How many times the startup warm-up sends each of its requests when `performance.warmUp` is
 * `true` (`system/warm-up.ts` exports it). Chosen by measuring first runs on a real Workers Free
 * account: among the runs whose Worker Startup Time stayed within the 250 ms bound, the 1-pass
 * run had the best first-run p99 of its worst class (8 ms). 4 passes did no better (9 ms) and
 * pushed the startup past 250 ms (626 ms at worst), so more passes were not tried.
 */
export const DEFAULT_WARM_UP_PASSES = 1

/** Whether the window of the startup warm-up is open (`system/warm-up.ts`). */
let warmUpWindow = false

/** Opens or closes the warm-up window of `benchMarker`. Only the warm-up calls it. */
export function setBenchWarmUpWindow(open: boolean): void {
  warmUpWindow = open
}

/** The marker of a request of the warm-up: it is not one of the isolate's. */
const WARM_UP_MARKER = { isolate: 'warm-up', n: 0, classN: 0 } as const

/** This isolate's id, created on first use: global scope forbids random values. */
let isolate: string | null = null
/** The marked invocations of this isolate, requests and cron runs counted apart. */
const calls = { request: 0, cron: 0 }
/** The marked invocations of this isolate per class (a cron job is `cron.tick:<job>`). */
const classCalls = new Map<string, number>()

/**
 * This isolate's id (8 hex characters, created on the first call), how many times this isolate
 * has called it for `kind` (`n === 1` is the isolate's first marked request, or cron run) and
 * for `cls` (`classN === 1` is the first run of that class on this isolate). Requests and cron
 * runs are counted apart in `n`, so a cron run never makes the first request look warm; a cron
 * job's class is `cron.tick:<job>`, so it is never counted with a request class. While the
 * startup warm-up runs it returns `{ isolate: 'warm-up', n: 0, classN: 0 }` and counts nothing:
 * a warm-up request neither uses up the isolate's first ones nor asks for a random id at
 * global scope.
 */
export function benchMarker(
  kind: 'request' | 'cron' = 'request',
  cls = '',
): { isolate: string; n: number; classN: number } {
  if (warmUpWindow) return { ...WARM_UP_MARKER }
  if (isolate === null) {
    const bytes = crypto.getRandomValues(new Uint8Array(4))
    isolate = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  }
  calls[kind]++
  const classN = (classCalls.get(cls) ?? 0) + 1
  classCalls.set(cls, classN)
  return { isolate, n: calls[kind], classN }
}

/**
 * Logs `nilpress-bench {"class":…,"isolate":…,"n":k,"classN":j,"version":"<VERSION>"}` for a
 * request of the bench suite: `version` is the version the deployed Worker runs, which the
 * gate records.
 */
export function logBenchRequest(cls: string): void {
  console.log(
    `nilpress-bench ${JSON.stringify({ class: cls, ...benchMarker('request', cls), version: WORKER_VERSION })}`,
  )
}

/** Logs `nilpress-cron {"job":…,"isolate":…,"n":k,"classN":j,"version":"<VERSION>"}` for a scheduled run. */
export function logCronRun(job: string): void {
  console.log(
    `nilpress-cron ${JSON.stringify({ job, ...benchMarker('cron', `cron.tick:${job}`), version: WORKER_VERSION })}`,
  )
}

/**
 * Logs `nilpress-rows {"rowsRead":r,"rowsWritten":w}`: the D1 rows a request of the bench suite
 * or a scheduled run read and wrote, after-response work included. It is a line of its own,
 * logged once the invocation's work is done, so that the marker (logged first) is still in the
 * tail of an invocation stopped before then.
 */
export function logRows(rows: { rowsRead: number; rowsWritten: number }): void {
  console.log(
    `nilpress-rows ${JSON.stringify({ rowsRead: rows.rowsRead, rowsWritten: rows.rowsWritten })}`,
  )
}
