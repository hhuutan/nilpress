import { createWorker, warmUpOf } from '@nilpress/core'
import { expect, it, vi } from 'vitest'
import input from '../nilpress.config'
import { MANIFEST } from './helpers/seed'

/** What each warmed request was answered, by path and query. */
const answers = vi.hoisted(() => new Map<string, Promise<string>>())
vi.mock('../../../packages/core/src/app', async (importOriginal) => {
  const app = await importOriginal<typeof import('../../../packages/core/src/app')>()
  const createWarmUpApp: typeof app.createWarmUpApp = (...args) => {
    const warm = app.createWarmUpApp(...args)
    const answer = warm.fetch
    warm.fetch = async (req, ...rest) => {
      const res = await answer(req, ...rest)
      const { pathname, search } = new URL(req.url)
      answers.set(pathname + search, res.clone().text())
      return res
    }
    return warm
  }
  return { ...app, createWarmUpApp }
})

it('warms every hot request of the starter at startup, each answered as on real data', async () => {
  const report = await warmUpOf(createWorker(input, { assetManifest: MANIFEST }))
  expect(report?.error).toBeUndefined()
  // Nothing failed quietly: no request or job logged an error or a warning.
  expect(report?.logged).toEqual([])
  // A page of each route kind in English and the item page in Vietnamese, the crawl documents,
  // the public API and the quote form (its upload one byte too long: the write cannot run during
  // startup), the admin (an entry read with a session, every class with an API token), sign-in,
  // and a scheduled run of each cron job (the plugins' hooks never run).
  expect(report?.steps.map((s) => `${s.cls} ${s.method} ${s.path} ${s.status}`)).toEqual([
    'page.list GET /projects 200',
    'page.item GET /projects/warm-up-1 200',
    'page.static GET / 200',
    'page.search GET /search?q=example 200',
    'page.item GET /vi/du-an/warm-up-1 200',
    'page.notFound GET /warm-up-not-found 404',
    'page.hit GET / 200',
    'crawl.sitemap GET /robots.txt 200',
    'crawl.sitemap GET /sitemap.xml 200',
    'crawl.sitemap GET /sitemap-pages.xml 200',
    'crawl.sitemap GET /sitemap-projects-en-1.xml 200',
    'crawl.feed GET /feed.xml 200',
    'api.read GET /api/v1/collections/projects?limit=10 200',
    'form.submit POST /forms/quote-request 201',
    'form.ticket POST /forms/quote-request/uploads 201',
    'form.put PUT /forms/quote-request/uploads/warmupform01/1 400',
    'admin.read GET /api/v1/collections/projects/warmupentry1?version=draft 200',
    'admin.read GET /api/v1/collections/projects?limit=20&version=draft 200',
    'admin.dashboard GET /api/v1/admin/dashboard 200',
    'admin.save PATCH /api/v1/collections/projects/warmupentry1 200',
    'admin.publish POST /api/v1/collections/projects/warmupentry1/publish 200',
    'media.ticket POST /api/v1/media/uploads 201',
    'media.put PUT /api/v1/media/uploads/warmupupload/w800.webp 400',
    'media.complete POST /api/v1/media/uploads/warmupupload/complete 201',
    'export.page GET /api/v1/forms/quote-request/export.csv 200',
    'system.batch POST /api/v1/system/reindex 200',
    'auth.salt POST /api/v1/auth/salt 200',
    'auth.login POST /api/v1/auth/login 200',
    'auth.reauth POST /api/v1/auth/password 204',
    'cron.tick:purge.flush SCHEDULED * * * * * null',
    'cron.tick:deliveries SCHEDULED * * * * * null',
    'cron.tick:auth.cleanup SCHEDULED * * * * * null',
    'cron.tick:uploads.sweep SCHEDULED * * * * * null',
    'cron.tick:uploads.sweep SCHEDULED * * * * * null',
    'cron.tick:audit.prune SCHEDULED * * * * * null',
    'cron.tick:counters.recount SCHEDULED * * * * * null',
  ])
  // A status says nothing of a body: a page of no entries is a 200 too.
  const count = async (path: string, item: RegExp) =>
    ((await answers.get(path))?.match(item) ?? []).length
  const items = async (path: string) => JSON.parse((await answers.get(path)) ?? '{}').items?.length
  expect({
    list: await count('/projects', /<article/g),
    related: await count('/projects/warm-up-1', /<article/g),
    home: await count('/', /<article/g),
    search: await count('/search?q=example', /<li><a href="\/projects\/warm-up-\d">/g),
    translatedRelated: await count('/vi/du-an/warm-up-1', /<article/g),
    sitemap: await count('/sitemap-projects-en-1.xml', /<loc>/g),
    feed: await count('/feed.xml', /<entry>/g),
    api: await items('/api/v1/collections/projects?limit=10'),
    adminList: await items('/api/v1/collections/projects?limit=20&version=draft'),
  }).toEqual({
    list: 2,
    related: 2,
    home: 2,
    search: 2,
    translatedRelated: 2,
    sitemap: 2,
    // The other entry is marked noindex.
    feed: 1,
    api: 2,
    adminList: 2,
  })
})
