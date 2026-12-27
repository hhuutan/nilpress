import { env } from 'cloudflare:test'
import type { Context } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { decodeCursor, encodeCursor } from '../src/content/cursor'
import { defineConfig } from '../src/content/define'
import { ANONYMOUS_MAX_OFFSET } from '../src/content/indexed'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { boolean, number } from '../src/fields/builders'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

/**
 * The fixture, with `projects` readable by anyone and two fields anonymous requests may filter
 * on (`featured`, `rating`). `categories` stays private.
 */
const input = defineConfig({
  ...testConfig,
  collections: (testConfig.collections ?? []).map((c) =>
    c.name === 'projects'
      ? {
          ...c,
          access: { read: 'public' },
          fields: {
            ...c.fields,
            featured: boolean({ filterable: true }),
            rating: number({ filterable: true }),
          },
        }
      : c,
  ),
})
const config = resolveConfig(input)

const EDITOR = 'projects.*,categories.*,contact-info.*'
const T0 = Date.UTC(2026, 10, 27)
let t = T0
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

/** `x-test-perms: a,b` → a user holding those permissions; no header → anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  const permissions = new Set(header.split(',').filter((p) => p !== ''))
  return { kind: 'user', id: 'user-1', permissions }
}

const app = createApp(input, { resolvePrincipal: async (c) => principalFromHeader(c), now })

type Call = { perms?: string; body?: unknown; raw?: string }
// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Result = { status: number; body: any }

/** Every error body is exactly `{ error: { code, message, details? } }`. */
function expectErrorShape(body: unknown): void {
  expect(body).toEqual({
    error: expect.objectContaining({ code: expect.any(String), message: expect.any(String) }),
  })
  const error = (body as { error: Record<string, unknown> }).error
  for (const key of Object.keys(error)) expect(['code', 'message', 'details']).toContain(key)
}

async function call(
  method: string,
  path: string,
  opts: Call = {},
  target: typeof app = app,
): Promise<Result> {
  // A same-site Origin, as a browser sends it, so mutating calls pass the CSRF guard.
  const headers: Record<string, string> = { origin: 'https://example.test' }
  if (opts.perms !== undefined) headers['x-test-perms'] = opts.perms
  let body: string | undefined
  if (opts.raw !== undefined) body = opts.raw
  else if (opts.body !== undefined) body = JSON.stringify(opts.body)
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await target.request(`/api/v1${path}`, { method, headers, body: body ?? null }, env)
  const text = await res.text()
  const json = text === '' ? null : JSON.parse(text)
  if (res.status >= 400) expectErrorShape(json)
  return { status: res.status, body: json }
}

const get = (path: string, perms?: string) =>
  call('GET', path, perms === undefined ? {} : { perms })

async function createProject(locales: Record<string, Record<string, unknown>>, data = {}) {
  const res = await call('POST', '/collections/projects', {
    perms: EDITOR,
    body: { data, locales },
  })
  expect(res.status).toBe(201)
  return res.body as { id: string; updatedAt: string }
}

async function publish(id: string, locales: string[]) {
  const res = await call('POST', `/collections/projects/${id}/publish`, {
    perms: EDITOR,
    body: { locales },
  })
  expect(res.status).toBe(200)
  return res.body
}

beforeEach(async () => {
  await resetContent(env.DB, config)
})

const COMBINATION =
  'Anonymous requests can use one filter at most, and only with the default sort (-created_at).'

/** The list queries an anonymous request may not make, with the message each answers. */
const REFUSED: [query: string, message: string][] = [
  [
    'where[category]=x',
    'Anonymous requests can filter only on filterable fields, and "category" is not one. Mark it filterable: true in nilpress.config.ts, then run nilpress migrate generate and apply the migration.',
  ],
  [
    'sort=-updated_at',
    'Anonymous requests can sort only by created_at or published_at (prefix - for newest first), and "-updated_at" is not one. Use an API token to sort by other fields.',
  ],
  ['where[featured]=true&sort=created_at', COMBINATION],
  ['where[featured]=true&where[rating]=5', COMBINATION],
  [
    'count=true',
    'count=true is not available to anonymous requests: use hasNext and next, or an API token.',
  ],
  [
    `offset=${ANONYMOUS_MAX_OFFSET + 1}`,
    `offset is at most ${ANONYMOUS_MAX_OFFSET} for anonymous requests: page further with after=<next>.`,
  ],
  [
    'q=oak&where[featured]=true',
    'Anonymous requests cannot combine q with a filter: use an API token.',
  ],
  [
    'q=oak&sort=published_at',
    'Anonymous requests cannot combine q with a sort other than created_at (prefix - for newest first): use an API token.',
  ],
]

describe('GET /collections/:c', () => {
  it('lists only published entries of the locale to anonymous readers', async () => {
    const live = await createProject({ en: { title: 'Bridge' }, vi: { title: 'Cầu' } })
    await publish(live.id, ['en'])
    await createProject({ en: { title: 'Draft only' } })

    const en = await get('/collections/projects?locale=en')
    expect(en.status).toBe(200)
    expect(en.body.items.map((i: { id: string }) => i.id)).toEqual([live.id])
    expect(en.body.items[0]).toMatchObject({ locale: 'en', fields: { title: 'Bridge' } })

    // No locale: the default locale.
    expect((await get('/collections/projects')).body.items).toHaveLength(1)
    // vi exists only as a draft.
    expect((await get('/collections/projects?locale=vi')).body).toEqual({
      items: [],
      hasNext: false,
      next: null,
    })
  })

  it('requires update or publish permission for drafts', async () => {
    await createProject({ en: { title: 'Unpublished' } })
    const anon = await get('/collections/projects?version=draft')
    expect(anon.status).toBe(401)
    expect(anon.body.error.code).toBe('unauthorized')
    const reader = await get('/collections/projects?version=draft', 'projects.read')
    expect(reader.status).toBe(403)
    expect(reader.body.error.code).toBe('forbidden')

    const editor = await get('/collections/projects?version=draft', 'projects.update')
    expect(editor.status).toBe(200)
    expect(editor.body.total).toBe(1)
    expect((await get('/collections/projects?version=draft', 'projects.publish')).status).toBe(200)
  })

  it('does not let anonymous search match draft-only text', async () => {
    const p = await createProject({
      en: { title: 'Harbour' },
      vi: { title: 'Bến cảng zephyrine' },
    })
    await publish(p.id, ['en'])

    expect((await get('/collections/projects?locale=en&q=harbour')).body.items).toHaveLength(1)
    const anon = await get('/collections/projects?locale=vi&q=zephyrine')
    expect(anon.status).toBe(200)
    expect(anon.body).toEqual({ items: [], hasNext: false, next: null })

    const editor = await get('/collections/projects?locale=vi&version=draft&q=zephyrine', EDITOR)
    expect(editor.status).toBe(200)
    expect(editor.body.total).toBe(1)
    expect(editor.body.items[0].id).toBe(p.id)
  })

  it('requires read permission on a non-public collection', async () => {
    const anon = await get('/collections/categories')
    expect(anon.status).toBe(401)
    expect(anon.body.error.code).toBe('unauthorized')
    const other = await get('/collections/categories', 'projects.*')
    expect(other.status).toBe(403)
    expect(other.body.error.code).toBe('forbidden')
    expect((await get('/collections/categories/doesnotexist')).status).toBe(401)
    expect((await get('/collections/categories', 'categories.read')).status).toBe(200)
  })

  it('parses where, sort, limit and offset', async () => {
    const a = await createProject({ en: { title: 'Alpha' } }, { featured: true })
    const b = await createProject({ en: { title: 'Beta' } }, { featured: false })
    const c = await createProject({ en: { title: 'Gamma' } })
    for (const p of [a, b, c]) await publish(p.id, ['en'])

    const ids = (r: Result) => r.body.items.map((i: { id: string }) => i.id)
    expect(ids(await get('/collections/projects?where[featured]=true'))).toEqual([a.id])
    expect(ids(await get('/collections/projects?where[featured]=false'))).toEqual([b.id])
    expect(ids(await get('/collections/projects?where[featured]=null'))).toEqual([c.id])

    const page = await get('/collections/projects?sort=created_at&limit=1&offset=1')
    expect(page.body).toMatchObject({ hasNext: true })
    expect(ids(page)).toEqual([b.id])
  })

  it('rejects bad query parameters with 400', async () => {
    const bad = [
      '?locale=fr',
      '?version=preview',
      '?limit=abc',
      '?limit=-1',
      '?limit=1.5',
      '?offset=-3',
      '?limit=500',
      '?where[featured]=maybe',
      '?where[nope]=1',
      '?where[body]=x',
      '?sort=nope',
    ]
    for (const q of bad) {
      const res = await get(`/collections/projects${q}`)
      expect(res.status, q).toBe(400)
      expect(res.body.error.code, q).toBe('bad_request')
    }
  })

  it('anonymous lists answer hasNext and next, never total', async () => {
    const made: string[] = []
    for (const title of ['One', 'Two', 'Three']) {
      const p = await createProject({ en: { title } })
      await publish(p.id, ['en'])
      made.push(p.id)
    }
    const newest = [...made].reverse()
    const ids = (r: Result) => r.body.items.map((i: { id: string }) => i.id)
    const keys = ['hasNext', 'items', 'next']

    const first = await get('/collections/projects?limit=2')
    expect(first.status).toBe(200)
    expect(Object.keys(first.body).sort()).toEqual(keys)
    expect(ids(first)).toEqual(newest.slice(0, 2))
    expect(first.body.hasNext).toBe(true)
    expect(typeof first.body.next).toBe('string')

    const last = await get(`/collections/projects?limit=2&after=${first.body.next}`)
    expect(Object.keys(last.body).sort()).toEqual(keys)
    expect(ids(last)).toEqual(newest.slice(2))
    expect(last.body).toMatchObject({ hasNext: false, next: null })

    // count=false asks for what an anonymous list does anyway; a page that ends the list
    // exactly has no next, and a list of ids has no cursor.
    for (const query of ['limit=3&count=false', `ids=${made.join(',')}`]) {
      const page = await get(`/collections/projects?${query}`)
      expect(Object.keys(page.body).sort(), query).toEqual(keys)
      expect(page.body.items, query).toHaveLength(3)
      expect(page.body, query).toMatchObject({ hasNext: false, next: null })
    }
  })

  it('anonymous filters, sorts, combinations, count and offset: 400 with the field named', async () => {
    const p = await createProject({ en: { title: 'Oak table' } }, { featured: true, rating: 5 })
    await publish(p.id, ['en'])
    for (const [query, message] of REFUSED) {
      const anon = await get(`/collections/projects?${query}`)
      expect(anon.status, query).toBe(400)
      expect(anon.body.error, query).toEqual({ code: 'bad_request', message })
      expect((await get(`/collections/projects?${query}`, 'projects.read')).status, query).toBe(200)
    }
    const allowed = [
      'where[featured]=true',
      'where[featured]=true&sort=-created_at',
      'where[rating]=5',
      `offset=${ANONYMOUS_MAX_OFFSET}`,
      'q=oak',
      'q=oak&sort=created_at',
      'sort=created_at',
      'sort=published_at',
      'sort=-published_at',
      // A list of ids is bounded by them, whatever it sorts or filters by.
      `ids=${p.id}&where[category]=null`,
    ]
    for (const query of allowed) {
      expect((await get(`/collections/projects?${query}`)).status, query).toBe(200)
    }
    // A search and a list of ids follow the rules that apply to them.
    expect((await get('/collections/projects?q=oak&sort=-updated_at')).status).toBe(400)
    expect((await get('/collections/projects?q=oak&where[category]=x')).status).toBe(400)
    expect((await get(`/collections/projects?ids=${p.id}&count=true`)).status).toBe(400)
  })

  it('the anonymous rules apply on the paid platform too', async () => {
    const paid = createApp(
      { ...input, platform: 'paid' },
      {
        resolvePrincipal: async (c) => principalFromHeader(c),
        now,
        // A cache of its own: the other lists of this file are stored in the default one.
        cache: await caches.open('api-content-paid'),
      },
    )
    for (const [query, message] of REFUSED) {
      const res = await call('GET', `/collections/projects?${query}`, {}, paid)
      expect(res.status, query).toBe(400)
      expect(res.body.error.message, query).toBe(message)
    }
    const list = await call('GET', '/collections/projects', {}, paid)
    expect(list.body).toEqual({ items: [], hasNext: false, next: null })
  })

  it('pages a signed-in list by next and after', async () => {
    const made: string[] = []
    for (const title of ['One', 'Two', 'Three', 'Four', 'Five']) {
      const p = await createProject({ en: { title } })
      await publish(p.id, ['en'])
      made.push(p.id)
    }
    const newest = [...made].reverse()
    const seen: string[] = []
    let path = '/collections/projects?limit=2'
    for (const expected of [newest.slice(0, 2), newest.slice(2, 4), newest.slice(4)]) {
      const page = await get(path, 'projects.read')
      expect(page.status, path).toBe(200)
      expect(Object.keys(page.body).sort(), path).toEqual(['hasNext', 'items', 'next', 'total'])
      expect(page.body.total, path).toBe(5)
      expect(
        page.body.items.map((i: { id: string }) => i.id),
        path,
      ).toEqual(expected)
      seen.push(...expected)
      expect(page.body.hasNext, path).toBe(seen.length < 5)
      if (!page.body.hasNext) expect(page.body.next).toBeNull()
      path = `/collections/projects?limit=2&after=${page.body.next}`
    }
    // Without the total, hasNext and next still tell whether and where the list goes on.
    const uncounted = await get('/collections/projects?limit=4&count=false', 'projects.read')
    expect(uncounted.body).toMatchObject({ total: null, hasNext: true })
    expect(typeof uncounted.body.next).toBe('string')
  })

  it("cursors: another sort's, a malformed one and one with offset or ids answer 400; an edited one only moves the page", async () => {
    const made: string[] = []
    for (const title of ['One', 'Two', 'Three', 'Four', 'Five']) {
      const p = await createProject({ en: { title } })
      await publish(p.id, ['en'])
      made.push(p.id)
    }
    const newest = [...made].reverse()
    const first = await get('/collections/projects?limit=2', EDITOR)
    const next = first.body.next as string
    expect(typeof next).toBe('string')

    const refused = async (query: string, message: string) => {
      const res = await get(`/collections/projects?${query}`, EDITOR)
      expect(res.status, query).toBe(400)
      expect(res.body.error, query).toEqual({ code: 'bad_request', message })
    }
    await refused(
      `sort=created_at&after=${next}`,
      'This cursor belongs to sort "-created_at", not "created_at"',
    )
    await refused('after=abc', 'Malformed cursor')
    await refused(`after=${'a'.repeat(600)}`, 'Malformed cursor')
    const cursor = decodeCursor(next)
    const v2 = btoa(JSON.stringify({ v: 2, s: cursor.sort, k: cursor.key, i: cursor.id }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    await refused(`after=${v2}`, 'Malformed cursor')
    await refused(`after=${next}&offset=20`, 'after cannot be combined with offset or ids')
    await refused(
      `locale=*&after=${next}`,
      'after is not available with locale=*: page the admin list with offset',
    )
    // offset=0 is no offset.
    const zero = await get(`/collections/projects?limit=2&offset=0&after=${next}`, EDITOR)
    expect(zero.body.items.map((i: { id: string }) => i.id)).toEqual(newest.slice(2, 4))
    await refused(
      `after=${next}&ids=${made.join(',')}`,
      'after cannot be combined with offset or ids',
    )

    // A cursor edited to point at another entry is no error: the page starts after that entry.
    const third = newest[2] as string
    const doc = await get(`/collections/projects/${third}`, EDITOR)
    const edited = encodeCursor({ sort: '-created_at', key: doc.body.createdAt, id: third })
    const moved = await get(`/collections/projects?limit=2&after=${edited}`, EDITOR)
    expect(moved.status).toBe(200)
    expect(moved.body.items.map((i: { id: string }) => i.id)).toEqual(newest.slice(3, 5))
    expect(moved.body).toMatchObject({ hasNext: false, next: null })
  })

  it('q with NUL is a 400', async () => {
    const res = await get('/collections/projects?locale=en&q=a%00')
    expect(res.status).toBe(400)
    expect(res.body.error).toEqual({
      code: 'bad_request',
      message: 'q must not contain control characters',
    })
    expect((await get('/collections/projects?locale=*&q=a%00', EDITOR)).status).toBe(400)
  })

  it('returns 404 for unknown names and for singletons', async () => {
    for (const path of ['/collections/nope', '/collections/contact-info', '/singletons/projects']) {
      const res = await get(path, EDITOR)
      expect(res.status, path).toBe(404)
      expect(res.body.error.code, path).toBe('not_found')
    }
    expect((await get('/collections/contact-info/_', EDITOR)).status).toBe(404)
    expect((await get('/nothing-here')).status).toBe(404)
  })
})

describe('GET /collections/:c/:id', () => {
  it('serves one live locale view and hides draft-only locales', async () => {
    const p = await createProject({ en: { title: 'Tower' }, vi: { title: 'Tháp' } })
    await publish(p.id, ['en'])

    const en = await get(`/collections/projects/${p.id}?locale=en`)
    expect(en.status).toBe(200)
    expect(en.body).toMatchObject({ id: p.id, locale: 'en', fields: { title: 'Tower' } })

    const vi = await get(`/collections/projects/${p.id}?locale=vi`)
    expect(vi.status).toBe(404)
    expect(vi.body.error.code).toBe('not_found')

    const draft = await get(`/collections/projects/${p.id}?locale=vi&version=draft`, EDITOR)
    expect(draft.status).toBe(200)
    expect(draft.body.fields.title).toBe('Tháp')
    expect((await get(`/collections/projects/${p.id}?locale=vi&version=draft`)).status).toBe(401)
    expect(
      (await get(`/collections/projects/${p.id}?locale=vi&version=draft`, 'projects.read')).status,
    ).toBe(403)
    expect((await get(`/collections/projects/${p.id}?locale=fr`)).status).toBe(400)
  })

  it('without a locale: the document for editors, the default-locale view for others', async () => {
    const p = await createProject({ en: { title: 'Mill' }, vi: { title: 'Cối xay' } })
    await publish(p.id, ['en'])

    const editor = await get(`/collections/projects/${p.id}`, 'projects.update')
    expect(editor.status).toBe(200)
    expect(editor.body).toMatchObject({ id: p.id, collection: 'projects' })
    expect(editor.body.status).toEqual({ en: 'published', vi: 'draft' })
    expect((await get(`/collections/projects/${p.id}`, 'projects.publish')).body.status).toEqual({
      en: 'published',
      vi: 'draft',
    })

    for (const perms of [undefined, 'projects.read']) {
      const view = await get(`/collections/projects/${p.id}`, perms)
      expect(view.status).toBe(200)
      expect(view.body).toMatchObject({ id: p.id, locale: 'en', fields: { title: 'Mill' } })
      expect(view.body.status).toBeUndefined()
    }

    const hidden = await createProject({ en: { title: 'Secret' } })
    expect((await get(`/collections/projects/${hidden.id}`)).status).toBe(404)
    expect((await get(`/collections/projects/${hidden.id}`, EDITOR)).status).toBe(200)
    expect((await get('/collections/projects/doesnotexist', EDITOR)).status).toBe(404)
  })
})

describe('writes', () => {
  it('creates entries with create permission only', async () => {
    const body = { locales: { en: { title: 'New' } } }
    const anon = await call('POST', '/collections/projects', { body })
    expect(anon.status).toBe(401)
    expect(anon.body.error.code).toBe('unauthorized')
    const denied = await call('POST', '/collections/projects', { body, perms: 'projects.update' })
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('forbidden')

    const res = await call('POST', '/collections/projects', { body, perms: 'projects.create' })
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({
      collection: 'projects',
      createdBy: 'user-1',
      locales: { en: { title: 'New', slug: 'new' } },
      status: { en: 'draft' },
    })
    expect(res.body.id).toMatch(/^[0-9a-z]{12}$/)
  })

  it('rejects malformed and non-object bodies with 400', async () => {
    for (const raw of ['{not json', '[]', 'null', '"text"', '42', '']) {
      const res = await call('POST', '/collections/projects', { raw, perms: EDITOR })
      expect(res.status, raw).toBe(400)
      expect(res.body.error.code, raw).toBe('bad_request')
    }
    const p = await createProject({ en: { title: 'Body' } })
    const patch = await call('PATCH', `/collections/projects/${p.id}`, { raw: '{', perms: EDITOR })
    expect(patch.status).toBe(400)
    const stamp = await call('PATCH', `/collections/projects/${p.id}`, {
      body: { expectedUpdatedAt: 5 },
      perms: EDITOR,
    })
    expect(stamp.status).toBe(400)
  })

  it('updates with update permission and detects stale writes', async () => {
    const p = await createProject({ en: { title: 'Old' } })
    const path = `/collections/projects/${p.id}`
    const body = { locales: { en: { title: 'Fresh' } }, expectedUpdatedAt: p.updatedAt }

    expect((await call('PATCH', path, { body })).status).toBe(401)
    expect((await call('PATCH', path, { body, perms: 'projects.read' })).status).toBe(403)
    const ok = await call('PATCH', path, { body, perms: 'projects.update' })
    expect(ok.status).toBe(200)
    expect(ok.body.locales.en.title).toBe('Fresh')

    const stale = await call('PATCH', path, { body, perms: EDITOR })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('conflict')

    const missing = await call('PATCH', '/collections/projects/doesnotexist', {
      body: {},
      perms: EDITOR,
    })
    expect(missing.status).toBe(404)
  })

  it('reports validation errors on publish with 422', async () => {
    const p = await createProject({ en: { title: 'Complete' }, vi: { slug: 'chua-xong' } })
    const res = await call('POST', `/collections/projects/${p.id}/publish`, {
      perms: EDITOR,
      body: { locales: ['vi'] },
    })
    expect(res.status).toBe(422)
    expect(res.body.error.code).toBe('validation_failed')
    expect(res.body.error.details[0].path).toBe('locales.vi.title')
  })

  it('reports a duplicate slug with 409 slug_taken', async () => {
    // Slugs are unique among live rows: drafts may clash until one of them is published.
    const first = await createProject({ en: { title: 'Same' } })
    await publish(first.id, ['en'])
    const second = await createProject({ en: { title: 'Other', slug: 'same' } })
    const res = await call('POST', `/collections/projects/${second.id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('slug_taken')

    // Collections without drafts write live rows directly.
    const body = { locales: { en: { name: 'Tools', slug: 'tools' } } }
    expect((await call('POST', '/collections/categories', { body, perms: EDITOR })).status).toBe(
      201,
    )
    const dup = await call('POST', '/collections/categories', { body, perms: EDITOR })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('slug_taken')
  })

  it('publishes and unpublishes with publish permission', async () => {
    const p = await createProject({ en: { title: 'Lamp' }, vi: { title: 'Đèn' } })
    const path = `/collections/projects/${p.id}`

    const body = { locales: ['en', 'vi'] }
    expect((await call('POST', `${path}/publish`, { body })).status).toBe(401)
    expect((await call('POST', `${path}/unpublish`, { body })).status).toBe(401)
    expect((await call('POST', `${path}/publish`, { body, perms: 'projects.update' })).status).toBe(
      403,
    )
    for (const bad of [{}, { locales: [] }, { locales: 'en' }, { locales: [1] }]) {
      const res = await call('POST', `${path}/publish`, { body: bad, perms: EDITOR })
      expect(res.status, JSON.stringify(bad)).toBe(400)
    }
    const published = await call('POST', `${path}/publish`, { body, perms: 'projects.publish' })
    expect(published.status).toBe(200)
    expect(published.body.status).toEqual({ en: 'published', vi: 'published' })

    const one = await call('POST', `${path}/unpublish`, {
      body: { locales: ['vi'] },
      perms: 'projects.publish',
    })
    expect(one.status).toBe(200)
    expect(one.body.status).toEqual({ en: 'published', vi: 'draft' })
    expect(
      (await call('POST', `${path}/unpublish`, { body: { locales: 'some' }, perms: EDITOR }))
        .status,
    ).toBe(400)

    const all = await call('POST', `${path}/unpublish`, { body: { locales: 'all' }, perms: EDITOR })
    expect(all.status).toBe(200)
    expect((await get(`${path}?locale=en`)).status).toBe(404)
  })

  it('requests review with update permission', async () => {
    const p = await createProject({ en: { title: 'Review me' } })
    const path = `/collections/projects/${p.id}/review`
    expect((await call('POST', path)).status).toBe(401)
    expect((await call('POST', path, { perms: 'projects.read' })).status).toBe(403)
    const res = await call('POST', path, { perms: 'projects.update' })
    expect(res.status).toBe(200)
    expect(res.body.reviewRequestedAt).toEqual(expect.any(String))
  })

  it('deletes with delete permission', async () => {
    const p = await createProject({ en: { title: 'Doomed' } })
    await publish(p.id, ['en'])
    const path = `/collections/projects/${p.id}`

    expect((await call('DELETE', path)).status).toBe(401)
    expect((await call('DELETE', path, { perms: 'projects.update' })).status).toBe(403)
    const res = await call('DELETE', path, { perms: 'projects.delete' })
    expect(res.status).toBe(204)
    expect(res.body).toBeNull()

    expect((await get(`${path}?locale=en`)).status).toBe(404)
    expect((await get(path, EDITOR)).status).toBe(404)
    expect((await call('DELETE', path, { perms: EDITOR })).status).toBe(404)
  })
})

describe('singletons', () => {
  it('reads, updates and publishes through /singletons/:s', async () => {
    const path = '/singletons/contact-info'
    expect((await get(path)).status).toBe(401)
    expect((await get(path, 'projects.read')).status).toBe(403)

    const body = { data: { phone: '+84 1234' }, locales: { en: { address: 'Main St' } } }
    expect((await call('PATCH', path, { body })).status).toBe(401)
    expect((await call('PATCH', path, { body, perms: 'contact-info.read' })).status).toBe(403)
    const saved = await call('PATCH', path, { body, perms: EDITOR })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({ id: '_', data: { phone: '+84 1234' } })

    expect((await get(path, 'contact-info.read')).status).toBe(404)
    const published = await call('POST', `${path}/publish`, {
      body: { locales: ['en'] },
      perms: EDITOR,
    })
    expect(published.status).toBe(200)

    const view = await get(path, 'contact-info.read')
    expect(view.status).toBe(200)
    expect(view.body).toMatchObject({ id: '_', locale: 'en', fields: { phone: '+84 1234' } })
    expect((await get(path, EDITOR)).body.status).toEqual({ en: 'published' })
    expect((await get(`${path}?locale=en&version=draft`, EDITOR)).status).toBe(200)

    const off = await call('POST', `${path}/unpublish`, { body: { locales: 'all' }, perms: EDITOR })
    expect(off.status).toBe(200)
    expect((await get(path, 'contact-info.read')).status).toBe(404)
  })

  it('requests review of a singleton with update permission', async () => {
    const path = '/singletons/contact-info'
    const body = { data: { phone: '+84 1234' } }
    expect((await call('PATCH', path, { body, perms: EDITOR })).status).toBe(200)

    expect((await call('POST', `${path}/review`)).status).toBe(401)
    const denied = await call('POST', `${path}/review`, { perms: 'contact-info.publish' })
    expect(denied.status).toBe(403)
    const res = await call('POST', `${path}/review`, { perms: 'contact-info.update' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: '_', reviewRequestedAt: expect.any(String) })
    expect((await call('POST', '/singletons/projects/review', { perms: EDITOR })).status).toBe(404)
  })
})

describe('errors', () => {
  it('hides unexpected errors behind a 500 internal error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const broken = createApp(input, {
        resolvePrincipal: async () => {
          throw new Error('database password is hunter2')
        },
      })
      const res = await call('GET', '/collections/projects', {}, broken)
      expect(res.status).toBe(500)
      expect(res.body).toEqual({ error: { code: 'internal', message: 'Internal error' } })
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('an unmigrated database is a 503 with a hint', async () => {
    const p = await createProject({ en: { title: 'Tower' } })
    await publish(p.id, ['en'])
    await env.DB.exec('DROP TABLE c_projects_locales')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await get(`/collections/projects/${p.id}?locale=en`)
      expect(res.status).toBe(503)
      expect(res.body).toEqual({
        error: {
          code: 'schema_out_of_date',
          message:
            'The database is behind the site configuration: run nilpress migrate apply (add --local for nilpress dev).',
        },
      })
      expect(spy).toHaveBeenCalledTimes(1)
      const line = String(spy.mock.calls[0]?.[0])
      expect(line).toContain('run nilpress migrate apply (add --local for nilpress dev).')
      expect(line).toContain('no such table: c_projects_locales')
    } finally {
      spy.mockRestore()
      await resetContent(env.DB, config)
    }
  })

  it('throws an invalid config at createApp time', () => {
    const bad = defineConfig({ ...input, locales: { default: 'xx', available: ['en'] } })
    expect(() => createApp(bad)).toThrow(ConfigError)
  })
})
