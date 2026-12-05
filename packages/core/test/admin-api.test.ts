import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context } from 'hono'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp, type NilpressEnv } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { RoleStore } from '../src/auth/roles'
import { UserStore } from '../src/auth/users'
import { defineConfig, type NilpressConfigInput } from '../src/content/define'
import { resolveConfig } from '../src/content/resolve'
import { color, select, text, textarea } from '../src/fields/builders'
import { attachments, defineForm, phone } from '../src/forms/define'
import * as core from '../src/index'
import type { AdminCollection, AdminField, AdminSchema } from '../src/shared'
import { PurgeService } from '../src/site/purge'
import { defineTheme } from '../src/site/theme'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const quote = defineForm('quote', {
  label: { en: 'Quote requests', vi: 'Yêu cầu báo giá' },
  fields: {
    name: text({ label: { en: 'Name', vi: 'Tên' } }),
    job: select(['kitchen', 'bathroom'], { optionLabels: { kitchen: { en: 'Kitchen' } } }),
    phone: phone(),
    message: textarea(),
    photos: attachments({ max: 4 }),
  },
  statuses: { new: { en: 'New', vi: 'Mới' }, done: 'Done' },
})
const careers = defineForm('careers', {
  fields: { name: text() },
  statuses: { new: 'New' },
})

const theme = defineTheme({
  ...testTheme,
  options: {
    accent: color({ default: '#1f4fd8', label: { en: 'Accent', vi: 'Màu nhấn' } }),
    tagline: text({ localized: true, default: 'Welcome' }),
  },
})

/** The fixture with a theme that declares options, and two forms. */
const input = defineConfig({ ...testConfig, theme, forms: [quote, careers] })
const config = resolveConfig(input)
const noThemeInput = defineConfig({ ...testConfig, forms: [quote, careers] })

const SITE = 'https://example.test'
const EDITOR = 'projects.read,projects.create,projects.update,categories.update,forms.quote.read'
const MANAGER = `${EDITOR},settings.manage`

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}
const db = env.DB

/** `x-test-perms: a,b` → the user `x-test-user` holding those; else anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  const permissions = new Set(header.split(',').filter((p) => p !== ''))
  return { kind: 'user', id: c.req.header('x-test-user') ?? '', permissions }
}

let cacheCount = 0
async function appFor(configInput: NilpressConfigInput = input) {
  cacheCount += 1
  return createApp(configInput, {
    cache: await caches.open(`admin-api-${cacheCount}`),
    resolvePrincipal: async (c) => principalFromHeader(c),
    now,
  })
}
type App = Awaited<ReturnType<typeof appFor>>

type Call = {
  perms?: string
  app?: App
  env?: Partial<NilpressEnv>
  origin?: string
}

let app: App
let userId = ''

/** A request through the app; after-response work has finished when it returns. */
async function request(path: string, opts: Call = {}): Promise<Response> {
  const headers: Record<string, string> = {}
  if (opts.perms !== undefined) {
    headers['x-test-perms'] = opts.perms
    headers['x-test-user'] = userId
  }
  const ctx = createExecutionContext()
  const res = await (opts.app ?? app).request(
    `${opts.origin ?? SITE}${path}`,
    { headers, redirect: 'manual' },
    { ...env, ...opts.env },
    ctx,
  )
  await res.clone().arrayBuffer()
  await waitOnExecutionContext(ctx)
  return res
}

// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
async function json(path: string, opts: Call = {}): Promise<{ status: number; body: any }> {
  const res = await request(path, opts)
  return { status: res.status, body: await res.json() }
}

async function schemaFor(perms: string, opts: Call = {}): Promise<AdminSchema> {
  const res = await json('/api/v1/admin/schema', { ...opts, perms })
  expect(res.status).toBe(200)
  return res.body
}

const collectionOf = (schema: AdminSchema, name: string) =>
  schema.collections.find((c) => c.name === name)
const fieldOf = (fields: AdminField[] | undefined, name: string) =>
  fields?.find((f) => f.name === name)

beforeEach(async () => {
  await resetContent(db, config)
  await new RoleStore(db, now).seedBuiltins()
  const users = new UserStore(db, config.auth, now)
  userId = (await users.create({ email: 'editor@example.test', roles: ['editor'] })).id
  app = await appFor()
})

describe('GET /api/v1/admin/bootstrap', () => {
  it('describes the site to anyone, without collection data', async () => {
    const res = await json('/api/v1/admin/bootstrap')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      site: { name: 'Test Site', url: 'https://example.test' },
      locales: { default: 'en', available: ['en', 'vi'], homePaths: { en: '/', vi: '/vi' } },
      auth: { turnstile: 'off', turnstileSiteKey: null, passkeys: true },
      adminLocales: ['en', 'vi'],
    })
  })

  it('tells the Turnstile setup apart', async () => {
    const auth = async (keys: Partial<NilpressEnv>) =>
      (await json('/api/v1/admin/bootstrap', { env: keys })).body.auth
    expect(await auth({ TURNSTILE_SITE_KEY: 'site-key' })).toMatchObject({
      turnstile: 'off',
      turnstileSiteKey: null,
    })
    expect(
      await auth({ TURNSTILE_SITE_KEY: 'site-key', TURNSTILE_SECRET_KEY: 'secret' }),
    ).toMatchObject({ turnstile: 'ready', turnstileSiteKey: 'site-key' })
    expect(await auth({ TURNSTILE_SECRET_KEY: 'secret' })).toMatchObject({
      turnstile: 'misconfigured',
      turnstileSiteKey: null,
    })
  })

  it('offers passkeys only on the site host', async () => {
    const local = await json('/api/v1/admin/bootstrap', { origin: 'http://localhost:8787' })
    expect(local.body.auth.passkeys).toBe(false)
    const site = await json('/api/v1/admin/bootstrap')
    expect(site.body.auth.passkeys).toBe(true)
  })

  it('is never cached or sniffed', async () => {
    const res = await request('/api/v1/admin/bootstrap')
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(res.headers.get('Cache-Control')).toContain('no-store')
  })
})

describe('GET /api/v1/admin/schema', () => {
  it('needs a signed-in user', async () => {
    const res = await json('/api/v1/admin/schema')
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('unauthorized')
  })

  it('names the caller and their permissions', async () => {
    const schema = await schemaFor(EDITOR)
    expect(schema.me.user.id).toBe(userId)
    expect(schema.me.user.email).toBe('editor@example.test')
    expect(schema.me.permissions).toEqual([...EDITOR.split(',')].sort())
    // Created without a password: the admin will not ask this user to confirm one.
    expect(schema.me.hasPassword).toBe(false)
    expect(schema.permissions).toEqual(config.permissions)
    expect(schema.permissions).toContain('settings.manage')
    expect(schema.permissions).toContain('forms.careers.read')
    expect(schema.media).toEqual({ publicBaseUrl: null, fileTypes: ['application/pdf'] })
  })

  it('describes the collections an editor works on, with the SEO group expanded', async () => {
    const schema = await schemaFor(EDITOR)
    expect(schema.collections.map((c) => c.name)).toEqual(['projects', 'categories'])
    const projects = collectionOf(schema, 'projects') as AdminCollection
    expect(projects).toMatchObject({
      label: 'projects',
      singleton: false,
      builtin: null,
      drafts: true,
      localized: true,
      fallback: 'hide',
      itemPaths: { en: '/projects/:slug', vi: '/vi/du-an/:slug' },
      titleField: 'title',
      slugField: 'slug',
      searchable: true,
    })
    expect(projects.access).toEqual({
      read: 'public',
      create: 'projects.create',
      update: 'projects.update',
      delete: 'projects.delete',
      publish: 'projects.publish',
    })
    expect(fieldOf(projects.fields, 'title')).toEqual({
      name: 'title',
      kind: 'text',
      label: 'title',
      help: null,
      required: true,
      localized: true,
      constraints: { maxLength: 500 },
    })
    expect(fieldOf(projects.fields, 'slug')).toMatchObject({
      kind: 'slug',
      from: 'title',
      constraints: { maxLength: 200 },
    })
    expect(fieldOf(projects.fields, 'tags')).toMatchObject({
      kind: 'relation',
      to: 'categories',
      many: true,
    })
    const seo = fieldOf(projects.fields, 'seo') as AdminField
    expect(seo).toMatchObject({ kind: 'group', localized: true })
    expect(seo.label).toEqual({ en: expect.any(String), vi: expect.any(String) })
    expect(seo.fields?.map((f) => f.name)).toEqual([
      'title',
      'description',
      'share_image',
      'canonical',
      'noindex',
    ])
    for (const f of seo.fields ?? []) {
      expect(f.label, f.name).toEqual({ en: expect.any(String), vi: expect.any(String) })
      expect(f.localized, f.name).toBe(true)
    }
    expect(fieldOf(seo.fields, 'title')?.constraints).toEqual({ maxLength: 120 })
    expect(fieldOf(seo.fields, 'canonical')?.constraints.pattern).toEqual({
      source: expect.any(String),
      flags: '',
    })
    expect(collectionOf(schema, 'categories')?.itemPaths).toBeNull()
  })

  it('shows site settings and theme options only with settings.manage', async () => {
    const editor = await schemaFor(EDITOR)
    expect(collectionOf(editor, 'site')).toBeUndefined()
    expect(collectionOf(editor, 'theme')).toBeUndefined()

    const manager = await schemaFor(MANAGER)
    const site = collectionOf(manager, 'site') as AdminCollection
    expect(site).toMatchObject({ singleton: true, builtin: 'site', drafts: true, itemPaths: null })
    expect(site.label).toEqual({ en: 'Site settings', vi: expect.any(String) })
    expect(fieldOf(site.fields, 'title_template')?.constraints).toEqual({
      maxLength: 500,
      pattern: { source: '%s', flags: '' },
    })
    for (const f of site.fields) {
      expect(f.label, f.name).toEqual({ en: expect.any(String), vi: expect.any(String) })
      for (const child of f.fields ?? []) {
        expect(child.label, `${f.name}.${child.name}`).toEqual({
          en: expect.any(String),
          vi: expect.any(String),
        })
      }
    }
    const org = fieldOf(site.fields, 'org')
    expect(fieldOf(org?.fields, 'same_as')?.widget).toBe('string-list')
    expect(fieldOf(org?.fields, 'opening_hours')?.widget).toBe('hidden')
    expect(fieldOf(site.fields, 'org_type')?.options).toEqual([
      { value: 'Organization', label: { en: 'Organization', vi: expect.any(String) } },
      { value: 'LocalBusiness', label: { en: 'Local business', vi: expect.any(String) } },
    ])

    const themeCol = collectionOf(manager, 'theme') as AdminCollection
    expect(themeCol).toMatchObject({ singleton: true, builtin: 'theme' })
    expect(fieldOf(themeCol.fields, 'accent')).toEqual({
      name: 'accent',
      kind: 'color',
      label: { en: 'Accent', vi: 'Màu nhấn' },
      help: null,
      required: false,
      localized: false,
      constraints: {},
      default: '#1f4fd8',
    })
    expect(fieldOf(themeCol.fields, 'tagline')).toMatchObject({ default: 'Welcome' })
    // Defaults belong to theme options only.
    expect(fieldOf(site.fields, 'name')).not.toHaveProperty('default')
  })

  it('leaves the theme out when the theme declares no options', async () => {
    const plain = await appFor(defineConfig({ ...input, theme: testTheme }))
    const schema = await schemaFor(MANAGER, { app: plain })
    expect(collectionOf(schema, 'theme')).toBeUndefined()
    expect(collectionOf(schema, 'site')).toBeDefined()
  })

  it('describes only the forms the caller can read', async () => {
    const schema = await schemaFor(EDITOR)
    expect(schema.forms.map((f) => f.name)).toEqual(['quote'])
    const [form] = schema.forms
    expect(form).toMatchObject({
      label: { en: 'Quote requests', vi: 'Yêu cầu báo giá' },
      statuses: [
        { key: 'new', label: { en: 'New', vi: 'Mới' } },
        { key: 'done', label: 'Done' },
      ],
      initialStatus: 'new',
      access: {
        read: 'forms.quote.read',
        update: 'forms.quote.update',
        delete: 'forms.quote.delete',
      },
    })
    expect(fieldOf(form?.fields, 'name')?.label).toEqual({ en: 'Name', vi: 'Tên' })
    expect(fieldOf(form?.fields, 'phone')).toMatchObject({ kind: 'text', format: 'phone' })
    expect(fieldOf(form?.fields, 'message')?.constraints).toEqual({ maxLength: 20000 })
    expect(fieldOf(form?.fields, 'job')?.options).toEqual([
      { value: 'kitchen', label: { en: 'Kitchen' } },
      { value: 'bathroom', label: 'bathroom' },
    ])
    expect(fieldOf(form?.fields, 'photos')).toMatchObject({
      kind: 'attachments',
      accept: ['image/jpeg', 'image/png', 'image/webp'],
      constraints: { maxItems: 4 },
    })
    expect((await schemaFor('projects.update')).forms).toEqual([])
  })

  it('reports the cache mode and the last purge failure to every signed-in user', async () => {
    const shortTtl = await schemaFor(EDITOR)
    expect(shortTtl.cache).toEqual({ mode: 'short-ttl', lastFailure: null })

    const withToken = { NILPRESS_PURGE_TOKEN: 'token', CF_ZONE_ID: 'zone' }
    expect((await schemaFor(EDITOR, { env: withToken })).cache).toEqual({
      mode: 'purge',
      lastFailure: null,
    })

    const failing = new PurgeService(
      db,
      { purgeTags: async () => ({ ok: false, retryable: false, status: 403 }) },
      now,
    )
    await failing.purge(['example.test:c:projects'])
    const failure = await failing.lastFailure()
    expect(failure).not.toBeNull()
    expect((await schemaFor(EDITOR, { env: withToken })).cache).toEqual({
      mode: 'purge',
      lastFailure: { at: failure?.at, status: 403 },
    })
  })

  it('describes singletons and collections without drafts', async () => {
    const schema = await schemaFor('*')
    const contact = collectionOf(schema, 'contact-info') as AdminCollection
    expect(contact).toMatchObject({ singleton: true, builtin: null, localized: true })
    const categories = collectionOf(schema, 'categories') as AdminCollection
    expect(categories).toMatchObject({ drafts: false, searchable: false, titleField: 'name' })
  })
})

describe('admin headers', () => {
  const CSP =
    "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; " +
    "frame-src https://challenges.cloudflare.com; style-src 'self'; img-src 'self' data: blob:; " +
    "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; " +
    "form-action 'self'; frame-ancestors 'none'"

  it('gives the admin its CSP and headers', () => {
    expect(core.adminHeaders(config)).toEqual({
      'Content-Security-Policy': CSP,
      'X-Robots-Tag': 'noindex',
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    })
  })

  it('allows images from the media domain', () => {
    const media = resolveConfig(
      defineConfig({ ...input, media: { publicBaseUrl: 'https://media.example.test' } }),
    )
    const headers = core.adminHeaders(media)
    expect(headers['Content-Security-Policy']).toContain(
      "img-src 'self' data: blob: https://media.example.test; ",
    )
    const file = core.adminHeadersFile(media)
    const blocks = file.trim().split(/\n\s*\n/)
    expect(blocks).toHaveLength(3)
    const [bare, admin, assets] = blocks.map((b) => b.split('\n'))
    // `/admin` itself: the static-assets layer redirects it to `/admin/` before the Worker runs.
    expect(bare?.[0]).toBe('/admin')
    expect(admin?.[0]).toBe('/admin/*')
    for (const block of [bare, admin]) {
      expect(block).toHaveLength(Object.keys(headers).length + 1)
      for (const [name, value] of Object.entries(headers)) {
        expect(block).toContain(`  ${name}: ${value}`)
      }
      expect(block?.join('\n').split('https://media.example.test')).toHaveLength(2)
    }
    expect(assets).toEqual([
      '/admin/assets/*',
      '  ! Cache-Control',
      '  Cache-Control: public, max-age=31536000, immutable',
    ])
  })
})

describe('admin shell', () => {
  const SHELL = '<!doctype html><title>Admin</title><div id="app"></div>'
  let seen: string[] = []
  const assets = {
    fetch: async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input)
      seen.push(new URL(url).pathname)
      return new Response(SHELL, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    },
  } as unknown as Fetcher
  const withAssets = { ASSETS: assets }

  /** The headers of `res` as a plain object with lower-case names. */
  const headersOf = (res: Response) => Object.fromEntries(res.headers)
  const lower = (h: Record<string, string>) =>
    Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]))

  it('answers a deep link with the shell and the admin headers', async () => {
    seen = []
    const res = await request('/admin/content/projects/abc', { env: withAssets })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(SHELL)
    expect(headersOf(res)).toEqual({
      ...lower(core.adminHeaders(config)),
      'content-type': 'text/html; charset=utf-8',
    })
    expect(seen).toEqual(['/admin/'])
  })

  it('serves the shell rather than the theme 404, and also without a theme', async () => {
    const themed = await request('/admin/x', { env: withAssets })
    expect(themed.status).toBe(200)
    expect(await themed.text()).toBe(SHELL)
    const bare = await request('/admin/x', { env: withAssets, app: await appFor(noThemeInput) })
    expect(bare.status).toBe(200)
    expect(await bare.text()).toBe(SHELL)
  })

  it('never answers a missing asset with the shell', async () => {
    const res = await request('/admin/assets/missing.js', { env: withAssets })
    expect(res.status).toBe(404)
    expect(await res.text()).not.toContain('<')
  })

  it('redirects /admin and the alternate host', async () => {
    const bare = await request('/admin', { env: withAssets })
    expect(bare.status).toBe(301)
    expect(bare.headers.get('Location')).toBe('/admin/')
    const www = await request('/admin/x', { env: withAssets, origin: 'https://www.example.test' })
    expect(www.status).toBe(301)
    expect(www.headers.get('Location')).toBe('https://example.test/admin/x')
  })

  it('says the admin is not built without assets', async () => {
    const res = await request('/admin/x')
    expect(res.status).toBe(404)
    expect(res.headers.get('Content-Security-Policy')).toBe(
      core.adminHeaders(config)['Content-Security-Policy'],
    )
    expect(await res.text()).toContain('admin not built')
  })
})
