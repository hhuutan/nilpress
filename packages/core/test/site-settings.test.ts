import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { defineCollection, defineConfig, defineSingleton } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { RepoError } from '../src/content/types'
import { text } from '../src/fields/builders'
import { allTablesFor } from '../src/schema/model'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const config = resolveConfig(testConfig)

async function rejection(p: Promise<unknown>): Promise<RepoError> {
  try {
    await p
  } catch (e) {
    if (e instanceof RepoError) return e
    throw e
  }
  throw new Error('expected the promise to reject')
}

describe('built-in site settings', () => {
  it('injects the site singleton with its fields', () => {
    const site = config.collections.get('site')
    expect(site?.singleton).toBe(true)
    expect(site?.drafts).toBe(true)
    expect(site?.access.read).toBe('public')
    expect(site?.access.update).toBe('settings.manage')
    expect(Object.keys(site?.fields ?? {})).toEqual([
      'name',
      'title_template',
      'description',
      'share_image',
      'org',
      'org_type',
      'verification',
      'analytics_token',
    ])
    expect(site?.localizedFields).toEqual(['name', 'title_template', 'description'])
    expect(site?.tables.main).toBe('c_site')
    expect(site?.tables.locales).toBe('c_site_locales')
  })

  it('adds a localized seo group only to collections with an item route', () => {
    const seo = config.collections.get('projects')?.fields.seo
    expect(seo?.kind).toBe('group')
    expect(seo?.localized).toBe(true)
    expect(config.collections.get('projects')?.localizedFields).toContain('seo')
    expect(config.collections.get('categories')?.fields.seo).toBeUndefined()
  })

  it('includes the site tables in the schema', () => {
    const names = allTablesFor(config).map((t) => t.name)
    expect(names).toContain('c_site')
    expect(names).toContain('c_site_locales')
  })

  it('rejects a user-defined site singleton', () => {
    expect(() =>
      resolveConfig({
        ...testConfig,
        singletons: [defineSingleton('site', { fields: { x: text() } })],
      }),
    ).toThrow(ConfigError)
  })

  it('rejects a user field named seo on a collection with an item route', () => {
    const bad = defineConfig({
      ...testConfig,
      collections: [
        defineCollection('pages', {
          routes: { item: '/:slug' },
          fields: { seo: text() },
        }),
      ],
    })
    expect(() => resolveConfig(bad)).toThrow(ConfigError)
  })

  it('allows a seo field on a collection without an item route', () => {
    const ok = defineConfig({
      ...testConfig,
      collections: [defineCollection('notes', { fields: { seo: text() } })],
    })
    expect(() => resolveConfig(ok)).not.toThrow()
  })
})

describe('site settings validation', () => {
  beforeEach(() => resetContent(env.DB, config))
  const repo = () => new ContentRepo(env.DB, config)

  it('rejects a title_template without %s at save (validation_failed)', async () => {
    const err = await rejection(
      repo().update('site', '_', { locales: { en: { title_template: 'No placeholder' } } }, null),
    )
    expect(err.code).toBe('validation_failed')
  })

  it('accepts a title_template with %s and an empty one', async () => {
    const r = repo()
    await r.update('site', '_', { locales: { en: { title_template: '%s | Test' } } }, null)
    await r.update('site', '_', { locales: { en: { title_template: '' } } }, null)
  })

  it('rejects seo.canonical "javascript:x" at save (validation_failed)', async () => {
    const err = await rejection(
      repo().create(
        'projects',
        { locales: { en: { title: 'A', seo: { canonical: 'javascript:x' } } } },
        null,
      ),
    )
    expect(err.code).toBe('validation_failed')
  })

  it('rejects protocol-relative and http canonicals', async () => {
    for (const canonical of ['//evil.test/x', 'http://example.test/x', '/\\evil.test']) {
      const err = await rejection(
        repo().create('projects', { locales: { en: { title: 'A', seo: { canonical } } } }, null),
      )
      expect(err.code).toBe('validation_failed')
    }
  })

  it('accepts https and path canonicals', async () => {
    const r = repo()
    for (const canonical of ['https://example.test/x', '/projects/a']) {
      await r.create('projects', { locales: { en: { title: 'A', seo: { canonical } } } }, null)
    }
  })
})
