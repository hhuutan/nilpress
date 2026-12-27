import freeLimits from './free-limits.json' with { type: 'json' }

/**
 * The sizes that depend on the Workers plan (queries and CPU per invocation):
 * - `listPageSize`: the most items a theme list route shows per page;
 * - `relationsPerPage`: the most related entries a page renders (the rest are cut, in field order);
 * - `searchResults`: the results the search page shows, and reads from each collection;
 * - `sitemapChunk`: the URLs in one sitemap file;
 * - `maintenanceBatch`: the entries one maintenance call (reindex, path reconcile, counter
 *   recount) processes; a reindex stops after the entry whose FTS text passes `maintenanceBytes`;
 * - `csvChunkRows`: the rows one request of the form CSV export reads;
 * - `richTextBytes`: the largest rich text value (its JSON) in one locale of an entry;
 * - `jsonBodyBytes`: the largest JSON request body (never buffered above it);
 * - `deliveriesPerTick`: the hook deliveries one cron tick makes;
 * - `auditPruneBatch`, `cleanupBatch`: the rows one audit prune call, and one expired-auth
 *   cleanup call per table, delete.
 */
export type PlatformLimits = {
  listPageSize: number
  relationsPerPage: number
  searchResults: number
  sitemapChunk: number
  maintenanceBatch: number
  maintenanceBytes: number
  csvChunkRows: number
  richTextBytes: number
  jsonBodyBytes: number
  deliveriesPerTick: number
  auditPruneBatch: number
  cleanupBatch: number
}

/**
 * The free values are the largest ones whose endpoint still passes the CPU proxy gate:
 * `node scripts/budgets/sweep.mjs --write` rewrites `free-limits.json`. The JSON body cap is
 * four times the rich text cap (every locale of a save, plus the rest of the entry). The paid
 * values are fixed: the plan allows 1,000 queries per invocation.
 */
export const PLATFORM_LIMITS: Record<'free' | 'paid', PlatformLimits> = {
  free: { ...freeLimits, jsonBodyBytes: 4 * freeLimits.richTextBytes },
  paid: {
    listPageSize: 100,
    relationsPerPage: 500,
    searchResults: 50,
    sitemapChunk: 50_000,
    maintenanceBatch: 500,
    maintenanceBytes: 2_000_000,
    csvChunkRows: 20_000,
    richTextBytes: 1_000_000,
    jsonBodyBytes: 8_388_608,
    deliveriesPerTick: 20,
    auditPruneBatch: 5_000,
    cleanupBatch: 5_000,
  },
}

export const PLATFORM_LIMIT_KEYS = Object.keys(PLATFORM_LIMITS.paid) as (keyof PlatformLimits)[]
