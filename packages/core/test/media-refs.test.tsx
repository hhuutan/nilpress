import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineCollection, defineConfig } from '../src/content/define'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import { isGeneratedRichText } from '../src/content/rows'
import type { EntryView } from '../src/content/types'
import { file, group, image, images, text } from '../src/fields/builders'
import { MediaStore } from '../src/media/store'
import { cacheTagHeader, EdgeCache } from '../src/site/cache'
import { DataLoader } from '../src/site/loader'
import type { PurgeClient, PurgeResult } from '../src/site/purge'
import { isMediaRef } from '../src/site/seo'
import { defineTheme } from '../src/site/theme'
import { newId } from '../src/util/id'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'
const HOST = 'example.test'
const PERMS = 'projects.*,downloads.*,media.*,settings.manage'

const theme = defineTheme({
  layout: ({ ctx, children }) => (
    <html lang={ctx.locale}>
      <head>
        {ctx.head.render()}
        {ctx.seo()}
        {ctx.jsonLd.organization(ctx)}
      </head>
      <body>{children}</body>
    </html>
  ),
  routes: {
    home: { path: '/', view: () => <p>home</p> },
    'projects:list': {
      view: ({ ctx, data }) => (
        <ul>
          {(data.items as EntryView[]).map((p) => (
            <li>{isMediaRef(p.fields.cover) ? ctx.img(p.fields.cover) : null}</li>
          ))}
        </ul>
      ),
    },
    'projects:item': {
      view: ({ ctx, data }) => {
        const entry = data.entry as EntryView
        return (
          <article data-generated={String(isGeneratedRichText(entry.fields.body))}>
            <div class="cover">
              {isMediaRef(entry.fields.cover) ? ctx.img(entry.fields.cover) : null}
            </div>
            <div class="body">{ctx.richText(entry.fields.body)}</div>
          </article>
        )
      },
    },
  },
  notFound: () => <h1>Not found</h1>,
})

const downloads = defineCollection('downloads', {
  access: { read: 'public' },
  fields: {
    title: text(),
    brochure: file(),
    gallery: images(),
    extra: group({ hero: image(), sheet: file() }),
  },
})

const input = defineConfig({
  ...testConfig,
  collections: [...(testConfig.collections ?? []), downloads],
  theme,
})
const cfg = resolveConfig(input)
const onMediaDomain = defineConfig({
  ...input,
  media: { publicBaseUrl: 'https://media.example.test' },
})
// 150 image nodes are over the Free `richTextBytes`, so the page with them lifts the cap.
const bigDocs = defineConfig({
  ...input,
  limits: { ...input.limits, richTextBytes: 65_536, jsonBodyBytes: 262_144 },
})
const db = env.DB

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

/** A purge client that records every call. */
class FakeClient implements PurgeClient {
  readonly calls: string[][] = []
  async purgeTags(tags: string[]): Promise<PurgeResult> {
    this.calls.push([...tags])
    return { ok: true }
  }
}

/** `x-test-perms: a,b` → a user holding those permissions; no header → anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  return { kind: 'user', id: 'user-1', permissions: new Set(header.split(',').filter(Boolean)) }
}

let cacheCount = 0
let cache: Cache
let fake: FakeClient
let app: ReturnType<typeof createApp>

async function appFor(config = input) {
  cache = await caches.open(`media-refs-${++cacheCount}`)
  return createApp(config, {
    cache,
    now,
    purgeClient: fake,
    resolvePrincipal: async (c) => principalFromHeader(c),
  })
}

type Call = { perms?: string; body?: unknown; app?: ReturnType<typeof createApp> }

/** A request through the app; background work has finished when it returns. */
async function call(method: string, path: string, opts: Call = {}) {
  const headers: Record<string, string> = { origin: SITE }
  if (opts.perms !== undefined) headers['x-test-perms'] = opts.perms
  const body = opts.body === undefined ? null : JSON.stringify(opts.body)
  if (body !== null) headers['content-type'] = 'application/json'
  const ctx = createExecutionContext()
  const res = await (opts.app ?? app).request(`${SITE}${path}`, { method, headers, body }, env, ctx)
  // Bytes first: media responses are not text.
  const text = new TextDecoder().decode(await res.arrayBuffer())
  await waitOnExecutionContext(ctx)
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
  let json: any = null
  if (res.headers.get('content-type')?.startsWith('application/json')) json = JSON.parse(text)
  return { res, text, json }
}

const enc = new TextEncoder()
function webp(size = 64): Uint8Array {
  const head = [...enc.encode('RIFF'), 0, 0, 0, 0, ...enc.encode('WEBPVP8 ')]
  const out = new Uint8Array(size)
  out.set(head)
  for (let i = head.length; i < size; i++) out[i] = (i * 7) % 251
  return out
}

const store = () => new MediaStore(db, env.MEDIA, cfg, now)

/** A stored image (960×480 with a 480 variant); returns its id. */
async function uploadImage(alt: Record<string, string> = {}): Promise<string> {
  const rec = await store().upload(
    {
      kind: 'image',
      width: 960,
      height: 480,
      filename: 'photo.webp',
      alt,
      variants: [
        { width: 480, bytes: webp() },
        { width: 960, bytes: webp() },
      ],
    },
    null,
  )
  return rec.id
}

async function uploadPdf(): Promise<string> {
  const bytes = enc.encode('%PDF-1.7\n'.padEnd(64, 'x'))
  const rec = await store().upload(
    { kind: 'file', filename: 'Price list.pdf', bytes, declaredType: 'application/pdf' },
    null,
  )
  return rec.id
}

/** `n` image rows inserted directly (no objects), for render-only tests. */
async function insertImages(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => newId())
  const at = now()
  await db.batch(
    ids.map((id) =>
      db
        .prepare(
          'INSERT INTO np_media (id, kind, mime, filename, size, width, height, variants, ' +
            "file_key, alt, search, created_by, created_at, updated_at) VALUES (?, 'image', " +
            "'image/webp', 'x.webp', 10, 800, 600, ?, NULL, '{}', 'x', NULL, ?, ?)",
        )
        .bind(
          id,
          JSON.stringify([
            { width: 800, height: 600, key: `media/${id}/w800.webp`, size: 10, mime: 'image/webp' },
          ]),
          at,
          at,
        ),
    ),
  )
  return ids
}

const body = (...ids: (string | { id: string; alt: string })[]) => ({
  doc: {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] },
      ...ids.map((m) =>
        typeof m === 'string'
          ? { type: 'image', mediaId: m }
          : { type: 'image', mediaId: m.id, alt: m.alt },
      ),
    ],
  },
})

/** Create a project through the API; returns its id. */
async function createProject(
  slug: string,
  opts: { cover?: string; body?: unknown; seo?: unknown } = {},
): Promise<string> {
  const en: Record<string, unknown> = { title: slug, slug }
  if (opts.body !== undefined) en.body = opts.body
  if (opts.seo !== undefined) en.seo = opts.seo
  const res = await call('POST', '/api/v1/collections/projects', {
    perms: PERMS,
    body: { data: opts.cover === undefined ? {} : { cover: opts.cover }, locales: { en } },
  })
  expect(res.res.status).toBe(201)
  return res.json.id as string
}

async function publish(path: string): Promise<void> {
  const res = await call('POST', `${path}/publish`, { perms: PERMS, body: { locales: ['en'] } })
  expect(res.res.status).toBe(200)
}

async function usageOf(collection: string, entryId: string) {
  const { results } = await db
    .prepare(
      'SELECT rowid, media_id FROM np_media_usage WHERE collection = ? AND entry_id = ? ' +
        'ORDER BY media_id',
    )
    .bind(collection, entryId)
    .all<{ rowid: number; media_id: string }>()
  return results
}

const ids = (rows: { media_id: string }[]) => rows.map((r) => r.media_id)
const sorted = (...list: string[]) => [...list].sort()
const loaderOf = (draft = false) =>
  new DataLoader(new ContentRepo(db, cfg, { now }), cfg, () => draft, HOST)

beforeEach(async () => {
  await resetContent(db, cfg)
  fake = new FakeClient()
  app = await appFor()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('media usage', () => {
  it('records the cover and the rich-text images of an entry', async () => {
    const [a, b] = [await uploadImage(), await uploadImage()]
    const id = await createProject('hello', { cover: a, body: body(b) })
    expect(ids(await usageOf('projects', id))).toEqual(sorted(a, b))
  })

  it('records images, files and group values at any depth', async () => {
    const [a, b, c] = [await uploadImage(), await uploadImage(), await uploadImage()]
    const pdf = await uploadPdf()
    const res = await call('POST', '/api/v1/collections/downloads', {
      perms: PERMS,
      body: { data: { title: 'x', brochure: pdf, gallery: [a, b], extra: { hero: c } } },
    })
    expect(res.res.status).toBe(201)
    expect(ids(await usageOf('downloads', res.json.id))).toEqual(sorted(a, b, c, pdf))
  })

  it('keeps live media while a draft uses others, and refuses to delete them', async () => {
    const [a, b] = [await uploadImage(), await uploadImage()]
    const id = await createProject('hello', { cover: a })
    await publish(`/api/v1/collections/projects/${id}`)
    const saved = await call('PATCH', `/api/v1/collections/projects/${id}`, {
      perms: PERMS,
      body: { data: { cover: b } },
    })
    expect(saved.res.status).toBe(200)
    expect(ids(await usageOf('projects', id))).toEqual(sorted(a, b))

    const refused = await call('DELETE', `/api/v1/media/${a}`, { perms: PERMS })
    expect(refused.res.status).toBe(409)
    expect(refused.json.error.details.usage).toEqual([{ collection: 'projects', entryId: id }])

    // Publishing the draft releases the old cover.
    await publish(`/api/v1/collections/projects/${id}`)
    expect(ids(await usageOf('projects', id))).toEqual([b])
  })

  it('leaves the usage rows alone when a save does not change the media', async () => {
    const [a, b] = [await uploadImage(), await uploadImage()]
    const id = await createProject('hello', { cover: a, body: body(b) })
    const before = await usageOf('projects', id)
    expect(ids(before)).toEqual(sorted(a, b))
    const saved = await call('PATCH', `/api/v1/collections/projects/${id}`, {
      perms: PERMS,
      body: { locales: { en: { title: 'Hello again' } } },
    })
    expect(saved.res.status).toBe(200)
    expect(await usageOf('projects', id)).toEqual(before)
  })

  it('removes the usage rows of a deleted entry', async () => {
    const id = await createProject('hello', { cover: await uploadImage() })
    expect(await usageOf('projects', id)).toHaveLength(1)
    const res = await call('DELETE', `/api/v1/collections/projects/${id}`, { perms: PERMS })
    expect(res.res.status).toBe(204)
    expect(await usageOf('projects', id)).toEqual([])
  })

  it('fails the whole save when the usage rows cannot be written', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a = await uploadImage()
    await db.exec('DROP TABLE np_media_usage')
    const res = await call('POST', '/api/v1/collections/projects', {
      perms: PERMS,
      body: { data: { cover: a }, locales: { en: { title: 'x', slug: 'x' } } },
    })
    // A missing table reads as a database behind the config.
    expect(res.res.status).toBe(503)
    const main = cfg.collections.get('projects')?.tables.draftMain as string
    const count = await db.prepare(`SELECT COUNT(*) AS n FROM ${main}`).first<{ n: number }>()
    expect(count?.n).toBe(0)
    expect(logged).toHaveBeenCalled()
  })
})

describe('media purges', () => {
  it('purges the pages of the entries using a force-deleted item', async () => {
    const a = await uploadImage()
    const id = await createProject('hello', { cover: a, body: body(a) })
    await publish(`/api/v1/collections/projects/${id}`)
    const before = await call('GET', '/projects/hello')
    expect(before.text).toContain(`/media/${a}/w960.webp`)
    fake.calls.length = 0

    const res = await call('DELETE', `/api/v1/media/${a}?force=1`, { perms: PERMS })
    expect(res.res.status).toBe(204)
    const purged = fake.calls.flat()
    expect(purged).toContain(`example.test:e:projects:${id}`)
    expect(purged).toContain('example.test:c:projects')
    expect(purged).toContain(`example.test:m:${a}`)
    expect(await usageOf('projects', id)).toEqual([])

    const after = await call('GET', '/projects/hello', { app: await appFor() })
    expect(after.res.status).toBe(200)
    expect(after.text).not.toContain('<img')
  })

  it('purges the entries and singletons using an item whose alt text changes', async () => {
    const a = await uploadImage()
    const id = await createProject('hello', { cover: a })
    const site = await call('PATCH', '/api/v1/singletons/site', {
      perms: PERMS,
      body: { data: { share_image: a } },
    })
    expect(site.res.status).toBe(200)
    fake.calls.length = 0

    const res = await call('PATCH', `/api/v1/media/${a}`, {
      perms: PERMS,
      body: { alt: { en: 'New alt' } },
    })
    expect(res.res.status).toBe(200)
    const purged = fake.calls.flat()
    expect(purged).toContain(`example.test:e:projects:${id}`)
    expect(purged).toContain('example.test:c:projects')
    expect(purged).toContain('example.test:s:site')

    fake.calls.length = 0
    const unused = await uploadImage()
    const other = await call('PATCH', `/api/v1/media/${unused}`, {
      perms: PERMS,
      body: { alt: { en: 'x' } },
    })
    expect(other.res.status).toBe(200)
    expect(fake.calls).toEqual([])
  })

  it('tags the stored media response with the media tag', async () => {
    const a = await uploadImage()
    const res = await call('GET', `/media/${a}/w960.webp`)
    expect(res.res.status).toBe(200)
    const stored = await cache.match(`${SITE}/media/${a}/w960.webp`)
    expect(stored?.headers.get('cache-tag')).toBe(`example.test:m:${a}`)
  })
})

describe('resolved media in views and pages', () => {
  it('gives loader views MediaRefs and keeps generated rich text', async () => {
    const a = await uploadImage({ en: 'Cover' })
    const b = await uploadImage({ en: 'Inline' })
    const id = await createProject('hello', { cover: a, body: body(b) })
    await publish(`/api/v1/collections/projects/${id}`)

    const loader = loaderOf()
    const view = (await loader.get('projects', { id })) as EntryView
    expect(view.fields.cover).toEqual({
      url: `/media/${a}/w960.webp`,
      width: 960,
      height: 480,
      alt: 'Cover',
      variants: [
        { width: 480, url: `/media/${a}/w480.webp` },
        { width: 960, url: `/media/${a}/w960.webp` },
      ],
    })
    expect(isGeneratedRichText(view.fields.body)).toBe(true)
    expect(loader.media.get(b)?.alt).toBe('Inline')
    const listed = await loader.list('projects')
    expect(isMediaRef(listed.items[0]?.fields.cover)).toBe(true)

    const page = await call('GET', '/projects/hello')
    expect(page.res.status).toBe(200)
    expect(page.text).toContain('data-generated="true"')
    expect(page.text).toContain(
      `<img src="/media/${b}/w960.webp" srcset="/media/${b}/w480.webp 480w, ` +
        `/media/${b}/w960.webp 960w" sizes="100vw" width="960" height="480" alt="Inline" ` +
        'loading="lazy">',
    )
    expect(page.text).not.toContain('data-np-media')
  })

  it('resolves files, image lists and group values', async () => {
    const [a, b, c] = [await uploadImage(), await uploadImage(), await uploadImage()]
    const pdf = await uploadPdf()
    const created = await call('POST', '/api/v1/collections/downloads', {
      perms: PERMS,
      body: {
        data: {
          title: 'x',
          brochure: pdf,
          gallery: [a, 'zzzzzzzzzzzz', b],
          extra: { hero: c, sheet: pdf },
        },
      },
    })
    const view = (await loaderOf().get('downloads', { id: created.json.id })) as EntryView
    const brochure = {
      url: `/media/${pdf}/price-list.pdf`,
      filename: 'Price list.pdf',
      size: 64,
      mime: 'application/pdf',
    }
    expect(view.fields.brochure).toEqual(brochure)
    expect((view.fields.gallery as { url: string }[]).map((m) => m.url)).toEqual([
      `/media/${a}/w960.webp`,
      `/media/${b}/w960.webp`,
    ])
    const extra = view.fields.extra as Record<string, unknown>
    expect(isMediaRef(extra.hero)).toBe(true)
    expect(extra.sheet).toEqual(brochure)
  })

  it('reads several entries in input order with getMany', async () => {
    const p1 = await createProject('one')
    const p2 = await createProject('two')
    await publish(`/api/v1/collections/projects/${p1}`)
    await publish(`/api/v1/collections/projects/${p2}`)
    const loader = loaderOf()
    const views = await loader.getMany('projects', [p2, 'zzzzzzzzzzzz', p1])
    expect(views.map((v) => v.id)).toEqual([p2, p1])
    expect(loader.tags()).toEqual(
      expect.arrayContaining([
        'example.test:c:projects',
        `example.test:e:projects:${p1}`,
        `example.test:e:projects:${p2}`,
      ]),
    )
    const found = loaderOf()
    await found.getMany('projects', [p1])
    expect(found.tags()).toEqual([`example.test:e:projects:${p1}`])
    await expect(
      loaderOf().getMany(
        'projects',
        Array.from({ length: 101 }, () => newId()),
      ),
    ).rejects.toThrow()
  })

  it('uses media in share images and the organization logo', async () => {
    const a = await uploadImage()
    const logo = await uploadImage()
    await createProject('hello', { seo: { share_image: a } }).then((id) =>
      publish(`/api/v1/collections/projects/${id}`),
    )
    const site = await call('PATCH', '/api/v1/singletons/site', {
      perms: PERMS,
      body: { data: { org: { name: 'Org', logo } } },
    })
    expect(site.res.status).toBe(200)
    await publish('/api/v1/singletons/site')

    const page = await call('GET', '/projects/hello')
    expect(page.text).toContain(
      `<meta property="og:image" content="https://example.test/media/${a}/w960.webp"`,
    )
    expect(page.text).toContain('<meta property="og:image:width" content="960"')
    expect(page.text).toContain(`"logo":"https://example.test/media/${logo}/w960.webp"`)
  })

  it('escapes media alt texts once', async () => {
    const evil = await uploadImage({ en: '"><script>alert(1)</script>' })
    const plain = await uploadImage()
    const id = await createProject('hello', {
      cover: evil,
      body: body(evil, { id: plain, alt: 'a & "b"' }),
    })
    await publish(`/api/v1/collections/projects/${id}`)
    const page = await call('GET', '/projects/hello')
    expect(page.text).not.toContain('<script>alert(1)')
    expect(page.text).not.toContain('&amp;quot;')
    expect(page.text).toContain('alt="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"')
    expect(page.text).toContain('alt="a &amp; &quot;b&quot;"')
  })

  it('renders a page showing 150 distinct media', async () => {
    const many = await insertImages(150)
    app = await appFor(bigDocs)
    const id = await createProject('many', { body: body(...many) })
    await publish(`/api/v1/collections/projects/${id}`)
    const page = await call('GET', '/projects/many')
    expect(page.res.status).toBe(200)
    expect(
      page.text.match(/<img src="\/media\/[0-9a-z]{12}\/w800\.webp" width="800"/g),
    ).toHaveLength(150)
  })

  it('follows publicBaseUrl without re-saving content', async () => {
    const a = await uploadImage()
    const id = await createProject('hello', { cover: a, body: body(a) })
    await publish(`/api/v1/collections/projects/${id}`)
    const page = await call('GET', '/projects/hello', { app: await appFor(onMediaDomain) })
    expect(page.text).toContain(`src="https://media.example.test/media/${a}/w960.webp"`)
    expect(page.text).not.toContain(`src="/media/${a}`)
  })

  it('resolves media in API views and keeps ids in editor documents', async () => {
    const a = await uploadImage()
    const b = await uploadImage()
    const id = await createProject('hello', { cover: a, body: body(b) })
    await publish(`/api/v1/collections/projects/${id}`)

    const item = await call('GET', `/api/v1/collections/projects/${id}?locale=en`)
    expect(item.json.fields.cover.url).toBe(`/media/${a}/w960.webp`)
    expect(item.json.fields.body.html).toContain(`<img src="/media/${b}/w960.webp"`)
    expect(item.json.fields.body.html).not.toContain('data-np-media')
    expect(item.json.fields.body.doc.type).toBe('doc')

    const list = await call('GET', '/api/v1/collections/projects?locale=en')
    expect(list.json.items[0].fields.cover.url).toBe(`/media/${a}/w960.webp`)

    const doc = await call('GET', `/api/v1/collections/projects/${id}`, { perms: PERMS })
    expect(doc.json.data.cover).toBe(a)
    expect(doc.json.locales.en.body.html).toContain(`data-np-media="${b}"`)
  })
})

describe('cacheTagHeader', () => {
  it('gives up when the header is still over 16 KB after collapsing entry tags', async () => {
    const tags = Array.from(
      { length: 600 },
      (_, i) => `${HOST}:c:collection-${i}-${'x'.repeat(20)}`,
    )
    expect(cacheTagHeader(HOST, tags)).toBeNull()
    const edge = new EdgeCache(cache, { host: HOST, maxAgeSeconds: 3600, shortTtl: false })
    const key = `${SITE}/too-many-tags`
    await edge.put(key, { status: 200, html: '<p>x</p>', tags, headers: {} })
    expect(await cache.match(key)).toBeUndefined()
  })
})
