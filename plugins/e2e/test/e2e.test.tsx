import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test'
import {
  ANONYMOUS,
  allTablesFor,
  attachments,
  createApp,
  createScheduledHandler,
  ddlFor,
  defineCollection,
  defineConfig,
  defineForm,
  defineTheme,
  type EntryView,
  image,
  type MediaRef,
  type Principal,
  type PurgeClient,
  type PurgeResult,
  phone,
  resolveConfig,
  richText,
  slug,
  text,
} from '@nilpress/core'
import { indexNow } from '@nilpress/plugin-indexnow'
import { telegram } from '@nilpress/plugin-telegram'
import { beforeAll, describe, expect, it } from 'vitest'

const SITE = 'https://example.test'
const KEY = env.INDEXNOW_KEY
const enc = new TextEncoder()

// ---- Fakes -----------------------------------------------------------------------------

/** Every outgoing request the plugins make, answered with 200. */
function fakeFetch() {
  const calls: { url: string; body: Record<string, unknown> }[] = []
  const impl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    calls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) })
    return new Response('{}', { status: 200 })
  }
  return { calls, impl }
}

class FakePurgeClient implements PurgeClient {
  readonly calls: string[][] = []
  async purgeTags(tags: string[]): Promise<PurgeResult> {
    this.calls.push([...tags])
    return { ok: true }
  }
}

const user = (...permissions: string[]): Principal => ({
  kind: 'user',
  id: 'editor-1',
  permissions: new Set(permissions),
})

// ---- Site ------------------------------------------------------------------------------

const theme = defineTheme({
  layout: ({ ctx, children }) => (
    <html lang={ctx.locale}>
      <head>
        <meta charset="utf-8" />
        {ctx.head.render()}
      </head>
      <body>{children}</body>
    </html>
  ),
  routes: {
    home: { path: '/', view: () => <p>home</p> },
    'projects:item': {
      view: ({ ctx, data }) => {
        const entry = data.entry as EntryView
        const cover = entry.fields.cover as MediaRef | null | undefined
        return (
          <article>
            <h1>{String(entry.fields.title)}</h1>
            <div class="cover">{cover ? ctx.img(cover, { sizes: '100vw' }) : null}</div>
            <div class="body">{ctx.richText(entry.fields.body)}</div>
          </article>
        )
      },
    },
  },
  notFound: () => <h1>Not found</h1>,
})

const quote = defineForm('quote-request', {
  fields: {
    name: text({ label: 'Name' }),
    phone: phone({ required: true, label: 'Phone' }),
    photos: attachments({ max: 3, label: 'Photos' }),
  },
  turnstile: true,
  statuses: { new: 'New', contacted: 'Contacted', done: 'Done' },
})

const telegramFetch = fakeFetch()
const indexNowFetch = fakeFetch()

const input = defineConfig({
  site: { url: SITE, name: 'E2E Site' },
  locales: { default: 'en', available: ['en'] },
  collections: [
    defineCollection('projects', {
      drafts: true,
      access: { read: 'public' },
      routes: { item: '/projects/:slug' },
      fields: {
        title: text({ required: true, localized: true, searchable: true }),
        slug: slug({ localized: true, from: 'title' }),
        body: richText({ localized: true }),
        cover: image(),
      },
    }),
  ],
  forms: [quote],
  theme,
  plugins: [telegram({ fetch: telegramFetch.impl }), indexNow({ fetch: indexNowFetch.impl })],
})
const config = resolveConfig(input)

// ---- Harness ---------------------------------------------------------------------------

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

const purge = new FakePurgeClient()
let principal: Principal = ANONYMOUS

async function appWith(cacheName: string) {
  const cache = await caches.open(cacheName)
  return createApp(input, {
    cache,
    now,
    purgeClient: purge,
    resolvePrincipal: async () => principal,
  })
}

// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any; headers: Headers; bytes: Uint8Array }

async function call(
  app: Awaited<ReturnType<typeof appWith>>,
  path: string,
  init: {
    method?: string
    json?: unknown
    bytes?: Uint8Array<ArrayBuffer>
    headers?: Record<string, string>
  } = {},
): Promise<Res> {
  const method = init.method ?? 'GET'
  const headers: Record<string, string> = { ...init.headers }
  if (method !== 'GET') headers.origin = SITE
  let body: BodyInit | null = null
  if (init.bytes !== undefined) {
    headers['content-length'] = String(init.bytes.byteLength)
    body = init.bytes
  } else if (init.json !== undefined) {
    body = JSON.stringify(init.json)
    headers['content-type'] = 'application/json'
    // An explicit Content-Length, as browsers send it (form posts need one).
    headers['content-length'] = String(enc.encode(body).byteLength)
  }
  const ctx = createExecutionContext()
  const res = await app.request(`${SITE}${path}`, { method, headers, body }, env, ctx)
  const bytes = new Uint8Array(await res.arrayBuffer())
  await waitOnExecutionContext(ctx)
  const text = new TextDecoder().decode(bytes)
  const isJson = res.headers.get('content-type')?.startsWith('application/json') ?? false
  return {
    status: res.status,
    body: isJson && text !== '' ? JSON.parse(text) : text,
    headers: res.headers,
    bytes,
  }
}

function bytesOf(head: number[], size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size)
  out.set(head)
  for (let i = head.length; i < size; i++) out[i] = (i * 7) % 251
  return out
}
const webp = (size: number) =>
  bytesOf([...enc.encode('RIFF'), 0, 0, 0, 0, ...enc.encode('WEBPVP8 ')], size)
const jpeg = (size: number) => bytesOf([0xff, 0xd8, 0xff, 0xe0], size)

async function clearBucket(bucket: R2Bucket): Promise<void> {
  const { objects } = await bucket.list()
  if (objects.length > 0) await bucket.delete(objects.map((o) => o.key))
}

beforeAll(async () => {
  const statements = allTablesFor(config).flatMap(ddlFor)
  await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)))
  await env.DB.batch(allTablesFor(config).map((tb) => env.DB.prepare(`DELETE FROM ${tb.name}`)))
  await clearBucket(env.MEDIA)
  await clearBucket(env.FORM_FILES)
})

/** Hooks run from the cron on the free platform: tick until the delivery queue is empty. */
async function deliverHooks(): Promise<void> {
  const handler = createScheduledHandler(input, { now })
  for (let i = 0; i < 5; i++) {
    const queued = await env.DB.prepare('SELECT COUNT(*) AS n FROM np_deliveries').first<{
      n: number
    }>()
    if (queued?.n === 0) return
    const ctx = createExecutionContext()
    await handler(createScheduledController({ scheduledTime: t }), env, ctx)
    await waitOnExecutionContext(ctx)
  }
  throw new Error('the delivery queue did not drain')
}

const EDITOR = ['projects.*', 'media.*', 'forms.quote-request.*', 'audit.view']

// ---- Scenario --------------------------------------------------------------------------

describe('media, forms and plugins end to end', () => {
  it('runs the whole scenario', async () => {
    const app = await appWith('e2e-main')

    // 1. The editor uploads an image with two variants and publishes a project that uses it
    // as the cover and in the body.
    principal = user(...EDITOR)
    const variants = { 'w480.webp': webp(300), 'w960.webp': webp(600) }
    const ticket = await call(app, '/api/v1/media/uploads', {
      method: 'POST',
      json: {
        kind: 'image',
        width: 960,
        height: 480,
        filename: 'lantern.webp',
        alt: { en: 'Lantern at night' },
        variants: [
          { width: 480, size: 300 },
          { width: 960, size: 600 },
        ],
      },
    })
    expect(ticket.status, JSON.stringify(ticket.body)).toBe(201)
    for (const f of ticket.body.files as { name: keyof typeof variants; url: string }[]) {
      const sent = await call(app, f.url, {
        method: 'PUT',
        bytes: variants[f.name],
        headers: { 'x-nilpress-ticket': ticket.body.ticket },
      })
      expect(sent.status, JSON.stringify(sent.body)).toBe(204)
    }
    const uploaded = await call(app, `/api/v1/media/uploads/${ticket.body.id}/complete`, {
      method: 'POST',
      json: { ticket: ticket.body.ticket },
    })
    expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(201)
    const mediaId = uploaded.body.id as string

    const created = await call(app, '/api/v1/collections/projects', {
      method: 'POST',
      json: {
        data: { cover: mediaId },
        locales: {
          en: {
            title: 'Oak Kitchen',
            slug: 'oak-kitchen',
            body: {
              doc: {
                type: 'doc',
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: 'A hand-made kitchen.' }] },
                  { type: 'image', mediaId },
                ],
              },
            },
          },
        },
      },
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const projectId = created.body.id as string
    const published = await call(app, `/api/v1/collections/projects/${projectId}/publish`, {
      method: 'POST',
      json: { locales: ['en'] },
    })
    expect(published.status).toBe(200)

    // 2. The page renders with srcset, IndexNow was told, audit has both rows, and the
    // anonymous API list is a MISS and then a HIT.
    principal = ANONYMOUS
    const page = await call(app, '/projects/oak-kitchen')
    expect(page.status).toBe(200)
    expect(page.body).toContain(`/media/${mediaId}/w960.webp`)
    expect(page.body.match(/srcset="[^"]*480w[^"]*960w[^"]*"/g)?.length).toBe(2)

    await deliverHooks()
    expect(indexNowFetch.calls).toHaveLength(1)
    const ping = indexNowFetch.calls[0]?.body as { host: string; key: string; urlList: string[] }
    expect(ping.host).toBe('example.test')
    expect(ping.key).toBe(KEY)
    expect(ping.urlList).toContain(`${SITE}/projects/oak-kitchen`)

    principal = user(...EDITOR)
    const audit = await call(app, '/api/v1/audit?limit=100')
    expect(audit.status).toBe(200)
    const actions = (audit.body.items as { action: string; targetId: string }[]).map(
      (a) => `${a.action}:${a.targetId}`,
    )
    expect(actions).toContain(`media.uploaded:${mediaId}`)
    expect(actions).toContain(`entry.afterPublish:${projectId}`)

    principal = ANONYMOUS
    const list = '/api/v1/collections/projects'
    const miss = await call(app, list)
    expect(miss.status).toBe(200)
    expect(miss.headers.get('x-nilpress-cache')).toBe('MISS')
    expect((await call(app, list)).headers.get('x-nilpress-cache')).toBe('HIT')

    // The IndexNow key file is served as text; any other .txt falls through to the site.
    const keyFile = await call(app, `/${KEY}.txt`)
    expect(keyFile.status).toBe(200)
    expect(keyFile.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(keyFile.body).toBe(KEY)
    expect((await call(app, '/otherfile1234.txt')).status).toBe(404)

    // 3. An anonymous visitor submits the quote form with one photo, as the forms script
    // sends it: a ticket, the photo, then the fields with the ticket.
    const visitor = { 'cf-connecting-ip': '203.0.113.7' }
    const formTicket = await call(app, '/forms/quote-request/uploads', {
      method: 'POST',
      json: { files: [{ field: 'photos', filename: 'roof.jpg', size: 2000 }] },
      headers: visitor,
    })
    expect(formTicket.status, JSON.stringify(formTicket.body)).toBe(201)
    const photo = await call(app, formTicket.body.files[0].url, {
      method: 'PUT',
      bytes: jpeg(2000),
      headers: { 'x-nilpress-ticket': formTicket.body.ticket },
    })
    expect(photo.status).toBe(204)
    const sent = await call(app, '/forms/quote-request', {
      method: 'POST',
      json: { name: 'An', phone: '0912 345 678', _attachments: formTicket.body.ticket },
      headers: visitor,
    })
    expect(sent.status, JSON.stringify(sent.body)).toBe(201)
    const submissionId = sent.body.id as string

    await deliverHooks()
    expect(telegramFetch.calls).toHaveLength(1)
    const message = telegramFetch.calls[0]?.body.text as string
    expect(message).toContain('Attachments: 1 file(s)')
    expect(message).toContain('An')

    principal = user(...EDITOR)
    const file = await call(
      app,
      `/api/v1/forms/quote-request/submissions/${submissionId}/files/photos/1`,
    )
    expect(file.status).toBe(200)
    expect(file.bytes).toEqual(jpeg(2000))
    expect((await call(app, '/api/v1/forms/quote-request/counts')).body).toEqual({
      new: 1,
      contacted: 0,
      done: 0,
    })

    const changed = await call(app, `/api/v1/forms/quote-request/submissions/${submissionId}`, {
      method: 'PATCH',
      json: { status: 'contacted' },
    })
    expect(changed.status).toBe(200)
    const audit2 = await call(app, '/api/v1/audit?target_type=form:quote-request&limit=100')
    expect(audit2.status).toBe(200)
    const formActions = (audit2.body.items as { action: string; targetId: string }[]).map(
      (a) => `${a.action}:${a.targetId}`,
    )
    expect(formActions).toContain(`form.updated:${submissionId}`)
    expect(JSON.stringify(audit2.body)).not.toContain('0912')

    // 4. Deleting the image while it is in use is refused; with force it goes and the page
    // renders without it once the purged page is gone from the cache.
    const refused = await call(app, `/api/v1/media/${mediaId}`, { method: 'DELETE' })
    expect(refused.status).toBe(409)
    purge.calls.length = 0
    const forced = await call(app, `/api/v1/media/${mediaId}?force=1`, { method: 'DELETE' })
    expect(forced.status).toBe(204)
    expect(purge.calls.flat()).toEqual(
      expect.arrayContaining([`example.test:e:projects:${projectId}`, `example.test:m:${mediaId}`]),
    )

    principal = ANONYMOUS
    const fresh = await appWith('e2e-after-purge')
    const after = await call(fresh, '/projects/oak-kitchen')
    expect(after.status).toBe(200)
    expect(after.body).not.toContain('<img')
    expect(after.body).toContain('<h1>Oak Kitchen</h1>')

    // 5. The config permissions: nothing from the plugins.
    expect(config.permissions).toEqual(
      [
        // `projects.read` is absent: the collection is publicly readable.
        'projects.create',
        'projects.update',
        'projects.delete',
        'projects.publish',
        'users.manage',
        'roles.manage',
        'settings.manage',
        'audit.view',
        'media.read',
        'media.upload',
        'media.update',
        'media.delete',
        'forms.quote-request.read',
        'forms.quote-request.update',
        'forms.quote-request.delete',
      ].sort(),
    )
  })
})
