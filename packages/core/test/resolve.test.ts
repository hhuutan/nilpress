import { describe, expect, it } from 'vitest'
import { defineCollection, defineConfig, defineSingleton } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import {
  boolean,
  date,
  group,
  relation,
  richText,
  select,
  slug,
  text,
} from '../src/fields/builders'
import { testConfig } from './helpers/fixture'

const base = {
  site: { url: 'https://example.test', name: 'T' },
  locales: { default: 'en', available: ['en'] },
}

function problemsOf(cfg: Parameters<typeof resolveConfig>[0]): string[] {
  try {
    resolveConfig(cfg)
  } catch (e) {
    if (e instanceof ConfigError) return e.problems
    throw e
  }
  return []
}

describe('resolveConfig', () => {
  const r = resolveConfig(testConfig)

  it('resolves projects', () => {
    const p = r.collections.get('projects')
    expect(p?.tables).toEqual({
      main: 'c_projects',
      locales: 'c_projects_locales',
      draftMain: 'c_projects__draft',
      draftLocales: 'c_projects_locales__draft',
      fts: 'c_projects_fts',
      relations: { tags: { live: 'r_projects__tags', draft: 'r_projects__tags__draft' } },
    })
    expect(p?.sharedFields).toEqual(['featured', 'category', 'cover'])
    expect(p?.localizedFields).toEqual(['title', 'slug', 'body', 'seo'])
    expect(p?.searchableFields).toEqual(['title', 'body'])
    expect(p?.slugField).toBe('slug')
    expect(p?.titleField).toBe('title')
    expect(p?.fallback).toBe('hide')
    expect(p?.access.read).toBe('public')
  })

  it('resolves categories and singletons', () => {
    const c = r.collections.get('categories')
    expect(c?.tables.fts).toBeNull()
    expect(c?.tables.draftMain).toBeNull()
    expect(c?.drafts).toBe(false)
    const s = r.collections.get('contact-info')
    expect(s?.singleton).toBe(true)
    expect(s?.tables.main).toBe('c_contact_info')
    expect(s?.tables.draftLocales).toBe('c_contact_info_locales__draft')
  })
})

describe('config problems', () => {
  it('reports each problem', () => {
    const problems = problemsOf(
      defineConfig({
        ...base,
        locales: { default: 'fr', available: ['en'] },
        collections: [
          defineCollection('Projects', { fields: {} }),
          defineCollection('a', {
            fields: {
              id: text(),
              rel: relation('missing'),
              s: slug({ from: 'nope' }),
              g: group({ inner: text({ localized: true }) }),
            },
          }),
          defineCollection('a', { fields: {} }),
        ],
      }),
    )
    for (const frag of [
      'Invalid collection name "Projects"',
      'a.id: reserved',
      'relation target "missing"',
      'slug source "nope"',
      'Default locale "fr"',
      'Duplicate collection name "a"',
      'a.g.inner: localized',
    ]) {
      expect(
        problems.some((p) => p.includes(frag)),
        frag,
      ).toBe(true)
    }
  })

  it('reserves generated and FTS column names and rejects "__" in field names', () => {
    const problems = problemsOf(
      defineConfig({
        ...base,
        collections: [
          defineCollection('a', {
            fields: {
              rank: text({ searchable: true }),
              review_requested_by: text(),
              rowid: text(),
              body__html: text(),
              g: group({ x__y: text() }),
              order: text(),
            },
          }),
        ],
      }),
    )
    expect(problems).toEqual([
      'a.body__html: field names must not contain "__"',
      'a.g.x__y: field names must not contain "__"',
      'a.rank: reserved field name',
      'a.review_requested_by: reserved field name',
      'a.rowid: reserved field name',
    ])
  })

  it('filterable is accepted on shared scalar fields and refused elsewhere', () => {
    const accepted = defineConfig({
      ...base,
      collections: [
        defineCollection('x', { fields: { a: text() } }),
        defineCollection('a', {
          fields: {
            title: text(),
            on: boolean({ filterable: true }),
            kind: select(['a', 'b'], { filterable: true }),
            owner: relation('x', { filterable: true }),
            day: date({ filterable: true }),
            plain: boolean(),
          },
        }),
      ],
    })
    expect(problemsOf(accepted)).toEqual([])
    expect(resolveConfig(accepted).collections.get('a')?.filterableFields).toEqual([
      'on',
      'kind',
      'owner',
      'day',
    ])

    const refused = defineConfig({
      ...base,
      locales: { default: 'en', available: ['en', 'vi'] },
      collections: [
        defineCollection('x', { fields: { a: text() } }),
        defineCollection('a', {
          fields: {
            title: text({ localized: true, filterable: true }),
            body: richText({ filterable: true }),
            many: relation('x', { many: true, filterable: true }),
            g: group({ inner: boolean({ filterable: true }) }),
          },
        }),
      ],
      singletons: [defineSingleton('s', { fields: { on: boolean({ filterable: true }) } })],
    })
    const only =
      'filterable is only supported on shared text, number, boolean, select, slug, date, datetime and single relation fields'
    expect(problemsOf(refused)).toEqual([
      `a.title: ${only}`,
      `a.body: ${only}`,
      `a.many: ${only}`,
      `a.g.inner: ${only}`,
      's.on: filterable does not apply to a singleton',
    ])
  })

  it('rejects a richText field inside a group', () => {
    const problems = problemsOf(
      defineConfig({
        ...base,
        collections: [
          defineCollection('a', {
            fields: { g: group({ body: richText(), inner: group({ more: richText() }) }) },
          }),
        ],
      }),
    )
    expect(problems).toEqual([
      'a.g.body: richText fields are not allowed inside a group',
      'a.g.inner.more: richText fields are not allowed inside a group',
    ])
  })

  it('detects further problems', () => {
    const problems = problemsOf(
      defineConfig({
        ...base,
        locales: { default: 'EN', available: [] },
        collections: [
          defineCollection('a-b', { fields: {} }),
          defineCollection('a-b2', {
            fields: {
              n: text(),
              s: slug({ from: 'k' }),
              k: { kind: 'number', searchable: true },
              m: relation('single', { many: true, localized: true }),
            },
          }),
        ],
        singletons: [defineSingleton('single', { fields: {} })],
      }),
    )
    for (const frag of [
      'locales.available must not be empty',
      'Invalid default locale',
      'must be a text field',
      'searchable is not supported',
      'is a singleton',
      'cannot be localized',
    ]) {
      expect(
        problems.some((p) => p.includes(frag)),
        frag,
      ).toBe(true)
    }
  })

  it('detects invalid locale codes', () => {
    const problems = problemsOf(
      defineConfig({
        ...base,
        locales: { default: 'en', available: ['en', 'english'] },
        collections: [],
      }),
    )
    expect(problems).toEqual(['Invalid locale code "english"'])
  })

  it('detects generated table name collisions across all tables', () => {
    const a = problemsOf(
      defineConfig({
        ...base,
        collections: [
          defineCollection('a', { fields: {} }),
          defineCollection('a-locales', { fields: {} }),
        ],
      }),
    )
    expect(a.some((p) => p.includes('c_a_locales'))).toBe(true)
    const b = problemsOf(
      defineConfig({
        ...base,
        collections: [
          defineCollection('a-b', { fields: {} }),
          defineCollection('a_b', { fields: {} }),
        ],
      }),
    )
    expect(b.length).toBeGreaterThan(0)
  })
})
