import { env } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { allTablesFor, schemaFor } from '../src/schema/model'
import { siteSystemTables } from '../src/site/schema'
import { defineTheme } from '../src/site/theme'
import { PLATFORM_LIMITS } from '../src/system/limits'
import { applySchema } from './helpers/db'
import { testConfig } from './helpers/fixture'

const cfg = resolveConfig(testConfig)
const problemsFor = (patch: object) => {
  try {
    resolveConfig({ ...testConfig, ...patch })
  } catch (e) {
    if (e instanceof ConfigError) return e.problems
    throw e
  }
  return []
}
const withUrl = (url: string) => ({ site: { ...testConfig.site, url } })

describe('site config', () => {
  it('applies defaults', () => {
    expect(cfg.site.trailingSlash).toBe('never')
    expect(cfg.cache).toEqual({ maxAgeSeconds: 86400 })
  })

  it('derives host and origin', () => {
    expect(cfg.site.host).toBe('example.test')
    expect(cfg.site.origin).toBe('https://example.test')
  })

  it('accepts a bare root url and trailing slash', () => {
    expect(problemsFor(withUrl('https://x.test/'))).toEqual([])
  })

  it('rejects invalid site urls', () => {
    expect(problemsFor(withUrl('http://x.test'))).toHaveLength(1)
    expect(problemsFor(withUrl('https://x.test/blog'))).toHaveLength(1)
    expect(problemsFor(withUrl('https://x.test/?a=1'))).toHaveLength(1)
    expect(problemsFor(withUrl('https://x.test/#a'))).toHaveLength(1)
    expect(problemsFor(withUrl('not a url'))).toHaveLength(1)
  })

  it('refuses a port in site.url', () => {
    expect(problemsFor(withUrl('https://example.test:8443'))).toEqual([
      'site.url must not contain a port',
    ])
    expect(problemsFor(withUrl('https://example.test:443/'))).toEqual([
      'site.url must not contain a port',
    ])
  })

  it('validates cache.maxAgeSeconds', () => {
    expect(problemsFor({ cache: { maxAgeSeconds: 10 } })).toHaveLength(1)
    expect(problemsFor({ cache: { maxAgeSeconds: 100.5 } })).toHaveLength(1)
    expect(problemsFor({ cache: { maxAgeSeconds: 31536001 } })).toHaveLength(1)
    expect(problemsFor({ cache: { maxAgeSeconds: 60 } })).toEqual([])
  })

  it('carries trailingSlash and theme through', () => {
    const theme = defineTheme({ layout: () => null, routes: {}, notFound: () => null })
    const c = resolveConfig({
      ...testConfig,
      site: { ...testConfig.site, trailingSlash: 'always' },
      theme,
    })
    expect(c.site.trailingSlash).toBe('always')
    expect(c.theme).toBe(theme)
  })
})

describe('platform limits and the theme', () => {
  const listTheme = (perPage: number) =>
    defineTheme({
      layout: () => null,
      routes: {
        'projects:list': { perPage, view: () => null },
        'projects:item': { view: () => null },
      },
      notFound: () => null,
    })
  const free = PLATFORM_LIMITS.free.listPageSize

  it('perPage above the limit is a problem', () => {
    expect(problemsFor({ theme: listTheme(free + 1) })).toEqual([
      `theme route "projects:list" has perPage ${free + 1}; the limit on this platform is ${free} (limits.listPageSize)`,
    ])
    expect(problemsFor({ theme: listTheme(free) })).toEqual([])
    // The paid plan allows a longer page.
    expect(problemsFor({ platform: 'paid', theme: listTheme(free + 1) })).toEqual([])
  })

  it('an override above Free warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const above = PLATFORM_LIMITS.free.searchResults + 1
      for (let i = 0; i < 2; i++) resolveConfig({ ...testConfig, limits: { searchResults: above } })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        `Nilpress: limits.searchResults = ${above} is above the measured Free-plan value ${PLATFORM_LIMITS.free.searchResults}; requests may exceed the Workers Free CPU limit`,
      )
      // Not above Free, or not on Free: silent.
      resolveConfig({ ...testConfig, limits: { searchResults: 1 } })
      resolveConfig({ ...testConfig, platform: 'paid', limits: { searchResults: above } })
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('site system tables', () => {
  it('lists the seven tables', () => {
    expect(siteSystemTables().map((t) => t.name)).toEqual([
      'np_entry_paths',
      'np_redirects',
      'np_purge_queue',
      'np_purge_failure',
      'np_purge_state',
      'np_jobs',
      'np_deliveries',
    ])
  })

  it('gives np_redirects a nullable source column', () => {
    const redirects = siteSystemTables().find((t) => t.name === 'np_redirects')
    const cols = redirects?.kind === 'table' ? redirects.columns : []
    expect(cols.map((c) => c.name)).toEqual([
      'from_path',
      'to_path',
      'code',
      'created_at',
      'source',
    ])
    expect(cols.find((c) => c.name === 'source')?.notNull).toBeUndefined()
  })

  it('allTablesFor places them right after the auth tables', () => {
    const names = allTablesFor(cfg).map((t) => t.name)
    expect(names.slice(10, 17)).toEqual([
      'np_entry_paths',
      'np_redirects',
      'np_purge_queue',
      'np_purge_failure',
      'np_purge_state',
      'np_jobs',
      'np_deliveries',
    ])
    expect(names.length).toBe(22 + schemaFor(cfg).length)
  })

  it('applies twice without error', async () => {
    await applySchema(env.DB, cfg)
    await applySchema(env.DB, cfg)
    const row = await env.DB.prepare('SELECT count(*) AS n FROM np_entry_paths').first<{
      n: number
    }>()
    expect(row?.n).toBe(0)
  })
})
