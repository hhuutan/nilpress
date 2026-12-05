import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineCollection, defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import { slug, text } from '../src/fields/builders'
import { PathIndex } from '../src/site/paths'
import { RedirectStore } from '../src/site/redirects'
import { buildRouteTable, decodePath } from '../src/site/router'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

/** The fixture plus `notes`: no drafts, and `fallback: 'default'`. */
const input = defineConfig({
  ...testConfig,
  collections: [
    ...(testConfig.collections ?? []),
    defineCollection('notes', {
      fallback: 'default',
      access: { read: 'public' },
      routes: { item: { en: '/notes/:slug', vi: '/ghi-chu/:slug' } },
      fields: {
        title: text({ required: true, localized: true }),
        slug: slug({ localized: true, from: 'title' }),
      },
    }),
  ],
})
const config = resolveConfig(input)
const routes = buildRouteTable(config, [])
const db = env.DB

const T0 = Date.UTC(2026, 10, 27)
let t = T0
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

const repo = new ContentRepo(db, config, { now })
const index = new PathIndex(db, config, routes, now)
const redirects = new RedirectStore(db, now)

beforeEach(async () => {
  await resetContent(db, config)
})

afterEach(() => {
  vi.restoreAllMocks()
})

type PathRow = { locale: string; path: string; noindex: number }

async function pathRows(id: string): Promise<PathRow[]> {
  const { results } = await db
    .prepare('SELECT locale, path, noindex FROM np_entry_paths WHERE entry_id = ? ORDER BY locale')
    .bind(id)
    .all<PathRow>()
  return results
}

async function selfRedirects(): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM np_redirects WHERE from_path = to_path')
    .first<{ n: number }>()
  return row?.n ?? 0
}

/** Set the `en` slug of a project, publish `en` and sync the path index. */
async function publishSlug(id: string, value: string): Promise<void> {
  await repo.update('projects', id, { locales: { en: { slug: value } } }, null)
  await repo.publish('projects', id, ['en'], null)
  await index.sync('projects', id)
}

async function createProject(slugValue: string): Promise<string> {
  const doc = await repo.create(
    'projects',
    { locales: { en: { title: 'Hello', slug: slugValue } } },
    null,
  )
  return doc.id
}

describe('PathIndex.sync', () => {
  it('tracks slug changes with 301s, without chains or self-redirects', async () => {
    const id = await createProject('hello')
    await repo.publish('projects', id, ['en'], null)
    await index.sync('projects', id)
    expect(await pathRows(id)).toEqual([{ locale: 'en', path: '/projects/hello', noindex: 0 }])
    expect(await redirects.lookup('/projects/hello')).toBeNull()

    await publishSlug(id, 'hi')
    expect(await pathRows(id)).toEqual([{ locale: 'en', path: '/projects/hi', noindex: 0 }])
    expect(await redirects.lookup('/projects/hello')).toEqual({ to: '/projects/hi', code: 301 })

    await publishSlug(id, 'hey')
    expect(await redirects.lookup('/projects/hello')).toEqual({ to: '/projects/hey', code: 301 })
    expect(await redirects.lookup('/projects/hi')).toEqual({ to: '/projects/hey', code: 301 })

    await publishSlug(id, 'hello')
    expect(await pathRows(id)).toEqual([{ locale: 'en', path: '/projects/hello', noindex: 0 }])
    expect(await redirects.lookup('/projects/hello')).toBeNull()
    expect(await redirects.lookup('/projects/hey')).toEqual({ to: '/projects/hello', code: 301 })
    expect(await redirects.lookup('/projects/hi')).toEqual({ to: '/projects/hello', code: 301 })
    expect(await selfRedirects()).toBe(0)
  })

  it('marks the redirects it writes as auto, and the API as manual', async () => {
    const id = await createProject('hello')
    await repo.publish('projects', id, ['en'], null)
    await index.sync('projects', id)
    await publishSlug(id, 'hi')
    expect((await redirects.list()).map((r) => [r.from, r.source])).toEqual([
      ['/projects/hello', 'auto'],
    ])
    await redirects.put('/projects/hello', '/elsewhere', 302)
    expect((await redirects.list()).map((r) => r.source)).toEqual(['manual'])
    // A row without a source (written before the column existed) reads as manual.
    await db.prepare('UPDATE np_redirects SET source = NULL').run()
    expect((await redirects.list()).map((r) => r.source)).toEqual(['manual'])
  })

  it('finds a redirect stored for an NFC path by its NFD form', async () => {
    const nfc = '/b\u1ea3ng'
    const nfd = nfc.normalize('NFD')
    expect(nfd).not.toBe(nfc)
    await redirects.put(nfc, '/new', 301)
    expect(await redirects.lookup(nfd)).toEqual({ to: '/new', code: 301 })
    expect(await redirects.delete(nfd)).toBe(true)
    await redirects.put(nfd, '/new', 301)
    expect((await redirects.list()).map((r) => r.from)).toEqual([nfc])
    expect(decodePath(encodeURI(nfd))).toBe(nfc)
  })

  it('records a 410 when a locale goes offline and drops it on republish', async () => {
    const id = await createProject('hello')
    await repo.publish('projects', id, ['en'], null)
    await index.sync('projects', id)

    await repo.unpublish('projects', id, ['en'], null)
    await index.sync('projects', id)
    expect(await pathRows(id)).toEqual([])
    expect(await redirects.lookup('/projects/hello')).toEqual({ to: null, code: 410 })

    await repo.publish('projects', id, ['en'], null)
    await index.sync('projects', id)
    expect(await pathRows(id)).toEqual([{ locale: 'en', path: '/projects/hello', noindex: 0 }])
    expect(await redirects.lookup('/projects/hello')).toBeNull()
  })

  it('records a 410 for every indexed locale of a deleted entry', async () => {
    const id = await createProject('hello')
    await repo.update('projects', id, { locales: { vi: { title: 'Xin chào' } } }, null)
    await repo.publish('projects', id, ['en', 'vi'], null)
    await index.sync('projects', id)

    await repo.delete('projects', id, null)
    await index.sync('projects', id)
    expect(await pathRows(id)).toEqual([])
    expect(await redirects.lookup('/projects/hello')).toEqual({ to: null, code: 410 })
    expect(await redirects.lookup('/vi/du-an/xin-chao')).toEqual({ to: null, code: 410 })
  })

  it('gives the path of every live locale as alternates', async () => {
    const id = await createProject('hello')
    await repo.publish('projects', id, ['en'], null)
    await index.sync('projects', id)
    expect(await index.alternates('projects', id)).toEqual({ en: '/projects/hello' })

    await repo.update('projects', id, { locales: { vi: { title: 'Xin chào' } } }, null)
    await repo.publish('projects', id, ['vi'], null)
    await index.sync('projects', id)
    expect(await index.alternates('projects', id)).toEqual({
      en: '/projects/hello',
      vi: '/vi/du-an/xin-chao',
    })
  })

  it('ignores draft-only locales and locales that only render through a fallback', async () => {
    const id = await createProject('hello')
    await index.sync('projects', id)
    expect(await pathRows(id)).toEqual([])

    // `notes` falls back to the default locale: `vi` renders, but is not indexed.
    const note = await repo.create('notes', { locales: { en: { title: 'Note' } } }, null)
    await index.sync('notes', note.id)
    expect(await index.alternates('notes', note.id)).toEqual({ en: '/notes/note' })
  })

  it('stores noindex from the live seo group and lists only indexable paths', async () => {
    const a = await createProject('alpha')
    const b = await createProject('beta')
    await repo.update('projects', b, { locales: { en: { seo: { noindex: true } } } }, null)
    const c = await createProject('gamma')
    for (const id of [a, b, c]) {
      await repo.publish('projects', id, ['en'], null)
      await index.sync('projects', id)
    }
    expect(await pathRows(b)).toEqual([{ locale: 'en', path: '/projects/beta', noindex: 1 }])

    const all = await index.list('projects', 'en', { offset: 0, limit: 10 })
    expect(all.map((p) => p.path)).toEqual(['/projects/alpha', '/projects/gamma'])
    const view = await repo.getView('projects', { id: a }, 'en', 'live')
    expect(all[0]?.updatedAt).toBe(view?.updatedAt)
    expect(await index.list('projects', 'en', { offset: 1, limit: 1 })).toEqual([
      { path: '/projects/gamma', updatedAt: expect.any(String) },
    ])
    expect(await index.list('projects', 'vi', { offset: 0, limit: 10 })).toEqual([])
  })

  it('takes over a path still held by a stale row', async () => {
    await db
      .prepare(
        'INSERT INTO np_entry_paths (collection, entry_id, locale, path, noindex, updated_at) ' +
          "VALUES ('projects', 'stale', 'en', '/projects/hello', 0, '')",
      )
      .run()
    const id = await createProject('hello')
    await repo.publish('projects', id, ['en'], null)
    await index.sync('projects', id)
    expect(await pathRows(id)).toEqual([{ locale: 'en', path: '/projects/hello', noindex: 0 }])
    expect(await pathRows('stale')).toEqual([])
  })

  it('converges when a sync that read older content commits last', async () => {
    const note = await repo.create('notes', { locales: { en: { title: 'Hello' } } }, null)
    await index.sync('notes', note.id)
    await repo.update('notes', note.id, { locales: { en: { slug: 'hi' } } }, null)
    const stale = await repo.getView('notes', { id: note.id }, 'en', 'live')
    await repo.update('notes', note.id, { locales: { en: { slug: 'hey' } } }, null)

    // The first sync reads the `hi` version for both locales, then waits until the second
    // sync (which sees `hey`) has committed. `vi` falls back to `en`, so it is not indexed.
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const getView = vi.spyOn(ContentRepo.prototype, 'getView')
    for (let i = 0; i < 2; i++) {
      getView.mockImplementationOnce(async () => {
        await gate
        return stale
      })
    }
    const first = new PathIndex(db, config, routes, now).sync('notes', note.id)
    await new PathIndex(db, config, routes, now).sync('notes', note.id)
    expect(await pathRows(note.id)).toEqual([{ locale: 'en', path: '/notes/hey', noindex: 0 }])
    release()
    await first

    expect(await pathRows(note.id)).toEqual([{ locale: 'en', path: '/notes/hey', noindex: 0 }])
    expect(await redirects.lookup('/notes/hey')).toBeNull()
    expect(await redirects.lookup('/notes/hello')).toEqual({ to: '/notes/hey', code: 301 })
    expect(await redirects.lookup('/notes/hi')).toEqual({ to: '/notes/hey', code: 301 })
    expect(await selfRedirects()).toBe(0)
  })

  it('does nothing for a collection without an item route', async () => {
    const cat = await repo.create('categories', { locales: { en: { name: 'Cat' } } }, null)
    await index.sync('categories', cat.id)
    const row = await db.prepare('SELECT COUNT(*) AS n FROM np_entry_paths').first<{ n: number }>()
    expect(row?.n).toBe(0)
  })
})

/** `x-test-perms: a,b` → a user holding those permissions; no header → anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  const permissions = new Set(header.split(',').filter((p) => p !== ''))
  return { kind: 'user', id: 'user-1', permissions }
}

const app = createApp(input, { resolvePrincipal: async (c) => principalFromHeader(c), now })
const EDITOR = 'projects.*,notes.*'

const alwaysApp = createApp(
  defineConfig({ ...input, site: { ...input.site, trailingSlash: 'always' } }),
  { resolvePrincipal: async (c) => principalFromHeader(c), now },
)

type Call = { perms?: string; body?: unknown; ctx?: boolean; app?: typeof app }
// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Result = { status: number; body: any }

async function call(method: string, path: string, opts: Call = {}): Promise<Result> {
  const headers: Record<string, string> = { origin: 'https://example.test' }
  if (opts.perms !== undefined) headers['x-test-perms'] = opts.perms
  const body = opts.body === undefined ? null : JSON.stringify(opts.body)
  if (body !== null) headers['content-type'] = 'application/json'
  const init = { method, headers, body }
  const target = opts.app ?? app
  let res: Response
  if (opts.ctx === false) {
    res = await target.request(`/api/v1${path}`, init, env)
  } else {
    const ctx = createExecutionContext()
    res = await target.request(`/api/v1${path}`, init, env, ctx)
    await waitOnExecutionContext(ctx)
  }
  const text = await res.text()
  return { status: res.status, body: text === '' ? null : JSON.parse(text) }
}

describe('createApp path sync', () => {
  it('syncs the path index after publish, unpublish and delete', async () => {
    const created = await call('POST', '/collections/projects', {
      perms: EDITOR,
      body: { locales: { en: { title: 'Hello', slug: 'hello' } } },
    })
    expect(created.status).toBe(201)
    const id = created.body.id as string
    expect(await pathRows(id)).toEqual([])

    const published = await call('POST', `/collections/projects/${id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(published.status).toBe(200)
    expect(await pathRows(id)).toEqual([{ locale: 'en', path: '/projects/hello', noindex: 0 }])

    const unpublished = await call('POST', `/collections/projects/${id}/unpublish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(unpublished.status).toBe(200)
    expect(await redirects.lookup('/projects/hello')).toEqual({ to: null, code: 410 })

    await call('POST', `/collections/projects/${id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(await redirects.lookup('/projects/hello')).toBeNull()
    expect((await call('DELETE', `/collections/projects/${id}`, { perms: EDITOR })).status).toBe(
      204,
    )
    expect(await pathRows(id)).toEqual([])
    expect(await redirects.lookup('/projects/hello')).toEqual({ to: null, code: 410 })
  })

  it('syncs inline when the request has no execution context', async () => {
    const created = await call('POST', '/collections/projects', {
      perms: EDITOR,
      body: { locales: { en: { title: 'Hello', slug: 'hello' } } },
      ctx: false,
    })
    const id = created.body.id as string
    await call('POST', `/collections/projects/${id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
      ctx: false,
    })
    expect(await pathRows(id)).toEqual([{ locale: 'en', path: '/projects/hello', noindex: 0 }])
  })

  it('syncs on save only for collections without drafts', async () => {
    const sync = vi.spyOn(PathIndex.prototype, 'syncStatements')
    const note = await call('POST', '/collections/notes', {
      perms: EDITOR,
      body: { locales: { en: { title: 'Note' } } },
    })
    expect(note.status).toBe(201)
    expect(sync).toHaveBeenCalledTimes(1)
    expect(await pathRows(note.body.id)).toEqual([
      { locale: 'en', path: '/notes/note', noindex: 0 },
    ])

    const project = await call('POST', '/collections/projects', {
      perms: EDITOR,
      body: { locales: { en: { title: 'Hello' } } },
    })
    expect(project.status).toBe(201)
    expect(sync).toHaveBeenCalledTimes(1)
  })
})

describe('/api/v1/redirects', () => {
  const ADMIN = 'settings.manage'
  const enc = encodeURIComponent

  it('needs settings.manage', async () => {
    expect((await call('GET', '/redirects')).status).toBe(401)
    expect((await call('GET', '/redirects', { perms: EDITOR })).status).toBe(403)
    const put = await call('PUT', `/redirects/${enc('/old')}`, {
      perms: EDITOR,
      body: { to: '/new', code: 301 },
    })
    expect(put.status).toBe(403)
    expect((await call('DELETE', `/redirects/${enc('/old')}`, { perms: EDITOR })).status).toBe(403)
  })

  it('puts, lists and deletes redirects', async () => {
    const put = await call('PUT', `/redirects/${enc('/old')}`, {
      perms: ADMIN,
      body: { to: '/new', code: 301 },
    })
    expect(put.status).toBe(200)
    expect(put.body).toEqual({
      from: '/old',
      to: '/new',
      code: 301,
      createdAt: expect.any(String),
      source: 'manual',
    })

    await call('PUT', `/redirects/${enc('/away')}`, {
      perms: ADMIN,
      body: { to: 'https://other.test/page', code: 302 },
    })
    await call('PUT', `/redirects/${enc('/gone')}`, { perms: ADMIN, body: { code: 410 } })
    expect(await redirects.lookup('/away')).toEqual({ to: 'https://other.test/page', code: 302 })
    expect(await redirects.lookup('/gone')).toEqual({ to: null, code: 410 })

    const list = await call('GET', '/redirects', { perms: ADMIN })
    expect(list.status).toBe(200)
    expect(list.body.map((r: { from: string }) => r.from)).toEqual(['/away', '/gone', '/old'])
    expect(list.body.map((r: { source: string }) => r.source)).toEqual([
      'manual',
      'manual',
      'manual',
    ])

    expect((await call('DELETE', `/redirects/${enc('/old')}`, { perms: ADMIN })).status).toBe(204)
    expect(await redirects.lookup('/old')).toBeNull()
    expect((await call('DELETE', `/redirects/${enc('/old')}`, { perms: ADMIN })).status).toBe(404)
  })

  it('rejects unsafe or malformed redirects', async () => {
    const bad: [string, unknown][] = [
      ['/old', { to: '//evil.test', code: 301 }],
      ['/old', { to: '/\\evil.test', code: 301 }],
      ['/old', { to: 'http://other.test/', code: 301 }],
      ['/old', { to: 'javascript:alert(1)', code: 302 }],
      ['/old', { to: 'new', code: 301 }],
      ['/old', { code: 301 }],
      ['/old', { to: '/new', code: 307 }],
      ['/old', { to: '/new', code: 410 }],
      ['/old', { to: '/old', code: 301 }],
      ['old', { to: '/new', code: 301 }],
      ['//old', { to: '/new', code: 301 }],
      // Decoded once: `%2Fold` stays a literal, not a path.
      ['%2Fold', { to: '/new', code: 301 }],
      // A query or fragment never reaches a lookup, and control characters are never valid.
      ['/old?x=1', { to: '/new', code: 301 }],
      ['/old#top', { to: '/new', code: 301 }],
      ['/ol\u0001d', { to: '/new', code: 301 }],
      ['/old\u007f', { to: '/new', code: 301 }],
      ['/old', { to: '/ne\u0001w', code: 301 }],
      ['/old', { to: 'https://other.test/\u0007', code: 301 }],
      // Fragments are not kept, so they are refused rather than dropped.
      ['/old', { to: '/new#top', code: 301 }],
      ['/old', { to: 'https://other.test/page#top', code: 301 }],
      // Dot segments must not turn a path into a protocol-relative URL.
      ['/old', { to: '/.//evil.test', code: 301 }],
      ['/old', { to: '/a/..//evil.test', code: 301 }],
    ]
    for (const [from, body] of bad) {
      const res = await call('PUT', `/redirects/${enc(from)}`, { perms: ADMIN, body })
      expect(res.status, `${from} ${JSON.stringify(body)}`).toBe(400)
    }
    expect((await call('GET', '/redirects', { perms: ADMIN })).body).toEqual([])
  })

  it('stores paths in the trailing-slash form of the site', async () => {
    const put = await call('PUT', `/redirects/${enc('/old-page/')}`, {
      perms: ADMIN,
      body: { to: '/new-page/?ref=old', code: 301 },
    })
    expect(put.status).toBe(200)
    expect(put.body).toMatchObject({ from: '/old-page', to: '/new-page?ref=old' })
    expect(await redirects.lookup('/old-page')).toEqual({ to: '/new-page?ref=old', code: 301 })
    expect(await redirects.lookup('/old-page/')).toBeNull()
    // Exempt: the root and a last segment with a dot.
    await call('PUT', `/redirects/${enc('/feed.xml/')}`, {
      perms: ADMIN,
      body: { to: '/', code: 301 },
    })
    expect(await redirects.lookup('/feed.xml/')).toEqual({ to: '/', code: 301 })
    // Deleting by either form finds the stored row.
    expect((await call('DELETE', `/redirects/${enc('/old-page/')}`, { perms: ADMIN })).status).toBe(
      204,
    )
    expect(await redirects.lookup('/old-page')).toBeNull()
  })

  it('refuses redirects that would loop once normalized', async () => {
    const loops: [string, string][] = [
      ['/old', '/old/'],
      ['/old/', '/old'],
      ['/old', '/old?x=1'],
      ['/old', '/a/../old'],
      ['/old', 'https://example.test/old/'],
      ['/c%C3%A1', '/cá'],
    ]
    for (const [from, to] of loops) {
      const res = await call('PUT', `/redirects/${enc(from)}`, {
        perms: ADMIN,
        body: { to, code: 301 },
      })
      expect(res.status, `${from} -> ${to}`).toBe(400)
    }
    expect((await call('GET', '/redirects', { perms: ADMIN })).body).toEqual([])
  })

  it('stores paths with a trailing slash when the site wants one', async () => {
    const put = await call('PUT', `/redirects/${enc('/old-page')}`, {
      perms: ADMIN,
      body: { to: '/new-page', code: 301 },
      app: alwaysApp,
    })
    expect(put.status).toBe(200)
    expect(put.body).toMatchObject({ from: '/old-page/', to: '/new-page/' })
    const loop = await call('PUT', `/redirects/${enc('/old/')}`, {
      perms: ADMIN,
      body: { to: '/old', code: 301 },
      app: alwaysApp,
    })
    expect(loop.status).toBe(400)
  })

  it('stores "from" decoded once, as lookups key it, and "to" percent-encoded', async () => {
    const encoded = await call('PUT', `/redirects/${enc('/c%C3%A1-ph%C3%AA')}`, {
      perms: ADMIN,
      body: { to: '/dự-án/x', code: 301 },
    })
    expect(encoded.status).toBe(200)
    expect(encoded.body).toMatchObject({ from: '/cá-phê', to: '/d%E1%BB%B1-%C3%A1n/x' })
    const unicode = await call('PUT', `/redirects/${enc('/trà')}`, {
      perms: ADMIN,
      body: { to: 'https://other.test/dự-án?q=ä', code: 302 },
    })
    expect(unicode.body).toMatchObject({
      from: '/trà',
      to: 'https://other.test/d%E1%BB%B1-%C3%A1n?q=%C3%A4',
    })
    // Reserved characters stay encoded, as in lookups.
    const reserved = await call('PUT', `/redirects/${enc('/a%3Fb')}`, {
      perms: ADMIN,
      body: { to: '/new', code: 301 },
    })
    expect(reserved.body).toMatchObject({ from: '/a%3Fb' })
  })
})
