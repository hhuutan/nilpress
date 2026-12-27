import { expect, it, vi } from 'vitest'
import { defineConfig } from '../src/content/define'
import { text } from '../src/fields/builders'
import { defineForm } from '../src/forms/define'
import { createWorker, warmUpOf } from '../src/index'
import type { Theme } from '../src/site/theme'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

/*
 * What the startup warm-up's requests are answered, not only their status: the stand-in database
 * gives no rows for SQL it does not know, and a page of no entries is a 200 too, that compiles
 * nothing of what renders an entry. In a file of its own: the mock keeps `../src/app` one module,
 * and warm-up.test.ts needs a fresh one for some of its tests.
 */

/** What each warmed request was answered, by path and query, in order. */
const warmAnswers = vi.hoisted(() => [] as { path: string; body: Promise<string> }[])
vi.mock('../src/app', async (importOriginal) => {
  const app = await importOriginal<typeof import('../src/app')>()
  const createWarmUpApp: typeof app.createWarmUpApp = (...args) => {
    const warm = app.createWarmUpApp(...args)
    const answer = warm.fetch
    warm.fetch = async (req, ...rest) => {
      const res = await answer(req, ...rest)
      const { pathname, search } = new URL(req.url)
      warmAnswers.push({ path: pathname + search, body: res.clone().text() })
      return res
    }
    return warm
  }
  return { ...app, createWarmUpApp }
})

it('every warmed request that lists something renders its items', async () => {
  const contact = defineForm('contact', {
    fields: { name: text({ required: true }) },
    statuses: { new: 'New' },
  })
  const theme = { ...testTheme, feed: { collection: 'projects' } } as Theme
  const input = defineConfig({ ...testConfig, theme, forms: [contact] })
  const report = await warmUpOf(createWorker(input, { cacheVersion: 'test' }))
  expect(report?.error).toBeUndefined()
  const bodyOf = async (path: string) => {
    const answer = warmAnswers.find((a) => a.path === path)
    expect(answer, path).toBeDefined()
    return (await answer?.body) ?? ''
  }
  const count = async (path: string, item: RegExp) =>
    ((await bodyOf(path)).match(item) ?? []).length
  const json = async (path: string) => JSON.parse(await bodyOf(path))
  expect({
    home: await count('/', /<li><a /g),
    list: await count('/projects', /<li>/g),
    category: await count('/projects/warm-up-1', /<p class="category">/g),
    translatedCategory: await count('/vi/du-an/warm-up-1', /<p class="category">/g),
    sitemaps: await count('/sitemap.xml', /<loc>/g),
    pages: await count('/sitemap-pages.xml', /<loc>/g),
    chunk: await count('/sitemap-projects-en-1.xml', /<loc>/g),
    // The other entry is marked noindex.
    feed: await count('/feed.xml', /<entry>/g),
    api: (await json('/api/v1/collections/projects?limit=10')).items.length,
    adminList: (await json('/api/v1/collections/projects?limit=20&version=draft')).items.length,
    exported: (await bodyOf('/api/v1/forms/contact/export.csv')).trim().split(/\r?\n/).length - 1,
    reindexed: (await json('/api/v1/system/reindex')).processed,
  }).toEqual({
    home: 2,
    list: 2,
    category: 1,
    translatedCategory: 1,
    sitemaps: 3,
    pages: 6,
    chunk: 2,
    feed: 1,
    api: 2,
    adminList: 2,
    exported: 1,
    reindexed: 2,
  })
  const dashboard = await json('/api/v1/admin/dashboard')
  const lists = [dashboard.reviews, dashboard.notLive, dashboard.recent]
  for (const list of lists) expect(list.items.length).toBeGreaterThan(0)
  expect(dashboard.submissions).toHaveLength(1)
  // One entry, its document in every language, as read, saved and published.
  const entry = '/api/v1/collections/projects/warmupentry1'
  for (const path of [`${entry}?version=draft`, entry, `${entry}/publish`]) {
    const doc = await json(path)
    expect(Object.keys(doc.locales), path).toEqual(['en', 'vi'])
    expect(doc.locales.en.title, path).toBe('Example 1')
  }
})
