import { env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { defineConfig } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import freeLimits from '../src/system/free-limits.json' with { type: 'json' }
import { PLATFORM_LIMITS } from '../src/system/limits'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

/** The sweep's values (`node scripts/budgets/sweep.mjs --write`), and the body cap derived from them. */
const FREE = { ...freeLimits, jsonBodyBytes: 4 * freeLimits.richTextBytes }
const PAID = {
  maintenanceBatch: 500,
  maintenanceBytes: 2_000_000,
  sitemapChunk: 50_000,
  csvChunkRows: 20_000,
  listPageSize: 100,
  relationsPerPage: 500,
  searchResults: 50,
  richTextBytes: 1_000_000,
  jsonBodyBytes: 8_388_608,
  deliveriesPerTick: 20,
  auditPruneBatch: 5_000,
  cleanupBatch: 5_000,
}

const withLimits = (extra: Record<string, unknown>) => defineConfig({ ...testConfig, ...extra })

function problemsOf(input: ReturnType<typeof defineConfig>): string[] {
  try {
    resolveConfig(input)
  } catch (e) {
    if (e instanceof ConfigError) return e.problems
    throw e
  }
  return []
}

describe('platform limits', () => {
  it('has no maintenanceCalls limit, and an override is a ConfigError', () => {
    expect(PLATFORM_LIMITS.free).not.toHaveProperty('maintenanceCalls')
    expect(PLATFORM_LIMITS.paid).not.toHaveProperty('maintenanceCalls')
    expect(problemsOf(withLimits({ limits: { maintenanceCalls: 5 } }))).toHaveLength(1)
    expect(() => resolveConfig(withLimits({ limits: { maintenanceCalls: 5 } }))).toThrow(
      ConfigError,
    )
  })

  it('defaults to the free profile', () => {
    const r = resolveConfig(testConfig)
    expect(r.platform).toBe('free')
    expect(r.limits).toEqual(FREE)
    expect(PLATFORM_LIMITS).toEqual({ free: FREE, paid: PAID })
  })

  it('free values come from the sweep', () => {
    expect(PLATFORM_LIMITS.free).toEqual({
      ...freeLimits,
      jsonBodyBytes: 4 * freeLimits.richTextBytes,
    })
    // Never above the paid value, so that an override can reach it.
    for (const [key, value] of Object.entries(PLATFORM_LIMITS.free)) {
      expect(value, key).toBeLessThanOrEqual(PLATFORM_LIMITS.paid[key as keyof typeof FREE])
    }
  })

  /**
   * A list page of 48 entries failed the release gate's p90 on a fresh isolate's first request;
   * 36 measured about 1 ms lower on the account.
   */
  it('a Free list page shows at most 36 entries', () => {
    expect(PLATFORM_LIMITS.free.listPageSize).toBe(36)
  })

  it('paid values', () => {
    expect(PLATFORM_LIMITS.paid).toEqual(PAID)
  })

  it('platform paid selects the paid profile', () => {
    const r = resolveConfig(withLimits({ platform: 'paid' }))
    expect(r.platform).toBe('paid')
    expect(r.limits).toEqual(PAID)
  })

  it('overrides merge over the profile', () => {
    const r = resolveConfig(withLimits({ platform: 'paid', limits: { maintenanceBatch: 100 } }))
    expect(r.limits).toEqual({ ...PAID, maintenanceBatch: 100 })
    expect(PLATFORM_LIMITS.paid.maintenanceBatch).toBe(500)
  })

  it('rejects overrides above the paid value, below 1 or not integers', () => {
    expect(problemsOf(withLimits({ limits: { sitemapChunk: 60_000 } }))).toEqual([
      'limits.sitemapChunk must be an integer between 1 and 50,000',
    ])
    expect(problemsOf(withLimits({ limits: { maintenanceBatch: 0 } }))).toEqual([
      'limits.maintenanceBatch must be an integer between 1 and 500',
    ])
    expect(problemsOf(withLimits({ limits: { csvChunkRows: 1.5 } }))).toHaveLength(1)
    expect(problemsOf(withLimits({ limits: { nope: 1 } }))).toHaveLength(1)
    expect(problemsOf(withLimits({ platform: 'gold' }))).toHaveLength(1)
  })
})

describe('request size limits', () => {
  const small = defineConfig({
    ...testConfig,
    platform: 'paid',
    limits: { jsonBodyBytes: 1_000, richTextBytes: 600 },
  })
  const call = async (path: string, body: string, headers: Record<string, string> = {}) =>
    createApp(small, {
      resolvePrincipal: async () => ({ kind: 'user', id: 'u1', permissions: new Set(['*']) }),
    }).request(
      `/api/v1${path}`,
      {
        method: 'POST',
        headers: { origin: 'https://example.test', 'content-type': 'application/json', ...headers },
        body,
      },
      env,
    )

  afterEach(() => vi.restoreAllMocks())

  it('a body over jsonBodyBytes is 413 before parsing', async () => {
    const parse = vi.spyOn(JSON, 'parse')
    const body = JSON.stringify({ locales: { en: { title: 'x'.repeat(2_000) } } })
    const declared = await call('/collections/projects', body, {
      'content-length': String(body.length),
    })
    expect(declared.status).toBe(413)
    expect(((await declared.json()) as { error: { code: string } }).error.code).toBe(
      'payload_too_large',
    )
    // Without a declared length the stream is counted, and stops at the cap.
    const streamed = await call('/collections/projects', body)
    expect(streamed.status).toBe(413)
    expect(parse).not.toHaveBeenCalled()
  })

  it('rich text over the limit is refused', async () => {
    await resetContent(env.DB, resolveConfig(small))
    const doc = (text: string) => ({
      doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    })
    const save = (text: string) =>
      call(
        '/collections/projects',
        JSON.stringify({ locales: { en: { title: 'Kitchen', body: doc(text) } } }),
      )
    const big = await save('x'.repeat(700))
    expect(big.status).toBe(422)
    expect(await big.json()).toMatchObject({
      error: {
        code: 'validation_failed',
        details: [{ path: 'locales.en.body', code: 'too_large' }],
      },
    })
    expect((await save('x'.repeat(100))).status).toBe(201)
  })
})
