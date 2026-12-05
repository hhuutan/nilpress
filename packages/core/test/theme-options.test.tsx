import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import type { Context } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineConfig, defineSingleton } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import {
  boolean,
  color,
  group,
  image,
  richText,
  select,
  text,
  textarea,
} from '../src/fields/builders'
import { MediaStore } from '../src/media/store'
import { allTablesFor } from '../src/schema/model'
import type { PurgeClient, PurgeResult } from '../src/site/purge'
import { defineTheme, type ThemeDef } from '../src/site/theme'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'
const db = env.DB
const MANAGER = 'settings.manage'
const EDITOR = 'projects.*'

const options = {
  accent: color({ default: '#1f4fd8' }),
  logo: image(),
  tagline: text({ localized: true, default: 'Welcome' }),
  layout: select(['wide', 'narrow'], { default: 'wide' }),
  show_hero: boolean({ default: true }),
}

let cssInput: Record<string, string | number | null | undefined> | undefined

const themeFor = (opts: ThemeDef['options']) =>
  defineTheme({
    ...(opts === undefined ? {} : { options: opts }),
    layout: ({ ctx, children }) => (
      <html lang={ctx.locale}>
        <head>{ctx.cssVars(cssInput ?? { accent: ctx.options.accent as string })}</head>
        <body>
          <p id="options">{JSON.stringify(ctx.options)}</p>
          {children}
        </body>
      </html>
    ),
    routes: { home: { path: '/', view: () => <p>home</p> } },
    notFound: () => <h1>Not found</h1>,
  })

const inputWith = (opts: ThemeDef['options']) =>
  defineConfig({
    ...testConfig,
    collections: (testConfig.collections ?? []).map((c) => {
      if (c.name !== 'projects') return c
      const { routes: _routes, ...rest } = c
      return rest
    }),
    theme: themeFor(opts),
  })

const input = inputWith(options)
const cfg = resolveConfig(input)

let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

class FakeClient implements PurgeClient {
  readonly calls: string[][] = []
  async purgeTags(tags: string[]): Promise<PurgeResult> {
    this.calls.push([...tags])
    return { ok: true }
  }
}

function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  return { kind: 'user', id: 'user-1', permissions: new Set(header.split(',').filter(Boolean)) }
}

let cacheCount = 0
let fake: FakeClient
let app: ReturnType<typeof createApp>

async function call(method: string, path: string, opts: { perms?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { origin: SITE }
  if (opts.perms !== undefined) headers['x-test-perms'] = opts.perms
  const body = opts.body === undefined ? null : JSON.stringify(opts.body)
  if (body !== null) headers['content-type'] = 'application/json'
  const ctx = createExecutionContext()
  const res = await app.request(`${SITE}${path}`, { method, headers, body }, env, ctx)
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
  let json: any = null
  if (res.headers.get('content-type')?.startsWith('application/json')) json = JSON.parse(text)
  return { res, text, json }
}

const save = (body: unknown) => call('PATCH', '/api/v1/singletons/theme', { perms: MANAGER, body })

async function publish(locales = ['en']) {
  const res = await call('POST', '/api/v1/singletons/theme/publish', {
    perms: MANAGER,
    body: { locales },
  })
  expect(res.res.status).toBe(200)
}

/** The `ctx.options` JSON the layout prints. */
function optionsOf(html: string): Record<string, unknown> {
  const m = /<p id="options">(.*?)<\/p>/.exec(html)
  const json = (m?.[1] ?? '{}').replaceAll('&quot;', '"')
  return JSON.parse(json)
}

beforeEach(async () => {
  await resetContent(db, cfg)
  cssInput = undefined
  fake = new FakeClient()
  const cache = await caches.open(`theme-options-${++cacheCount}`)
  app = createApp(input, {
    cache,
    now,
    purgeClient: fake,
    resolvePrincipal: async (c) => principalFromHeader(c),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('theme options', () => {
  it('gives the defaults when nothing is saved', async () => {
    const page = await call('GET', '/')
    expect(optionsOf(page.text)).toEqual({
      accent: '#1f4fd8',
      logo: null,
      tagline: 'Welcome',
      layout: 'wide',
      show_hero: true,
    })
    expect(page.text).toContain('<style>:root{--accent:#1f4fd8}</style>')
  })

  it('stores colours lower-cased, renders them and purges s:theme', async () => {
    const saved = await save({ data: { accent: '#FF0000' } })
    expect(saved.res.status).toBe(200)
    expect(saved.json.data.accent).toBe('#ff0000')
    await publish()
    expect(fake.calls.flat()).toContain('example.test:s:theme')
    const page = await call('GET', '/')
    expect(page.text).toContain('--accent:#ff0000')
  })

  it('rejects a colour name', async () => {
    const res = await save({ data: { accent: 'red' } })
    expect(res.res.status).toBe(422)
    expect(res.json.error.code).toBe('validation_failed')
  })

  it('uses the default locale for shared options, and defaults for localized ones', async () => {
    await save({ data: { accent: '#00ff00' }, locales: { en: { tagline: 'Hello' } } })
    await publish(['en'])
    const vi = await call('GET', '/vi')
    expect(vi.text).toContain('--accent:#00ff00')
    expect(optionsOf(vi.text).tagline).toBe('Welcome')
    const en = await call('GET', '/')
    expect(optionsOf(en.text).tagline).toBe('Hello')
  })

  it('uses a published vi tagline on /vi/', async () => {
    await save({
      data: { accent: '#00ff00' },
      locales: { en: { tagline: 'Hello' }, vi: { tagline: 'Xin chào' } },
    })
    await publish(['en', 'vi'])
    expect(optionsOf((await call('GET', '/vi')).text).tagline).toBe('Xin chào')
  })

  it('renders the 404 page with the options', async () => {
    await save({ data: { accent: '#00ff00' } })
    await publish()
    const page = await call('GET', '/nope')
    expect(page.res.status).toBe(404)
    expect(page.text).toContain('--accent:#00ff00')
  })

  it('skips an unsafe css value and logs once', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    cssInput = { accent: 'red;}</style><script>', ok: 3 }
    const page = await call('GET', '/')
    expect(page.res.status).toBe(200)
    expect(page.text).toContain('<style>:root{--ok:3}</style>')
    expect(page.text).not.toContain('<script>')
    expect(error).toHaveBeenCalledTimes(1)
    expect(String(error.mock.calls[0]?.[0])).toContain('accent')
  })

  it('emits an empty rule for no values', async () => {
    cssInput = { accent: undefined, other: null }
    expect((await call('GET', '/')).text).toContain('<style>:root{}</style>')
  })

  it('shows draft values only to settings.manage in a preview', async () => {
    await save({ data: { accent: '#111111' } })
    await publish()
    expect((await call('GET', '/')).text).toContain('--accent:#111111')
    await save({ data: { accent: '#222222' } })
    const manager = await call('GET', '/?preview=1', { perms: MANAGER })
    expect(manager.text).toContain('--accent:#222222')
    const editor = await call('GET', '/?preview=1', { perms: EDITOR })
    expect(editor.text).toContain('--accent:#111111')
    expect((await call('GET', '/')).text).toContain('--accent:#111111')
  })
})

describe('image options', () => {
  it('resolves a saved media id to a MediaRef', async () => {
    const webp = new Uint8Array(64)
    webp.set([
      ...new TextEncoder().encode('RIFF'),
      0,
      0,
      0,
      0,
      ...new TextEncoder().encode('WEBPVP8 '),
    ])
    const rec = await new MediaStore(db, env.MEDIA, cfg, now).upload(
      {
        kind: 'image',
        width: 480,
        height: 240,
        filename: 'logo.webp',
        alt: { en: 'Logo' },
        variants: [{ width: 480, bytes: webp }],
      },
      'user-1',
    )
    expect((await save({ data: { logo: rec.id } })).res.status).toBe(200)
    await publish()
    const logo = optionsOf((await call('GET', '/')).text).logo
    expect(logo).toEqual({
      url: `/media/${rec.id}/w480.webp`,
      width: 480,
      height: 240,
      alt: 'Logo',
      variants: [{ width: 480, url: `/media/${rec.id}/w480.webp` }],
    })
  })
})

describe('group options', () => {
  const groupOptions = {
    hero: group({ title: text({ default: 'Welcome' }), subtitle: text(), show: boolean() }),
    links: group({ nested: group({ label: text({ default: 'More' }) }) }),
  }
  const groupInput = inputWith(groupOptions)
  const groupCfg = resolveConfig(groupInput)

  /** The theme singleton's tables, dropped so they are created with this config's columns. */
  const dropThemeTables = () =>
    db.batch(
      allTablesFor(groupCfg)
        .filter((t) => t.name.startsWith('c_theme'))
        .map((t) => db.prepare(`DROP TABLE IF EXISTS ${t.name}`)),
    )

  beforeEach(async () => {
    await dropThemeTables()
    await resetContent(db, groupCfg)
    app = createApp(groupInput, {
      cache: await caches.open(`theme-options-${++cacheCount}`),
      now,
      purgeClient: fake,
      resolvePrincipal: async (c) => principalFromHeader(c),
    })
  })

  afterEach(async () => {
    await dropThemeTables()
  })

  it("gives a group of its children's defaults when nothing is saved", async () => {
    const page = await call('GET', '/')
    expect(page.res.status).toBe(200)
    expect(optionsOf(page.text)).toEqual({
      hero: { title: 'Welcome', subtitle: null, show: null },
      links: { nested: { label: 'More' } },
    })
  })

  it('fills a child missing from a saved group with its default', async () => {
    expect((await save({ data: { hero: { subtitle: 'Hi' } } })).res.status).toBe(200)
    await publish()
    expect(optionsOf((await call('GET', '/')).text)).toEqual({
      hero: { title: 'Welcome', subtitle: 'Hi', show: null },
      links: { nested: { label: 'More' } },
    })
  })

  it("keeps defaults out of the singleton's fields at every depth", () => {
    const fields = groupCfg.collections.get('theme')?.fields
    expect(fields?.hero).toEqual(group({ title: text(), subtitle: text(), show: boolean() }))
    expect(fields?.links).toEqual(group({ nested: group({ label: text() }) }))
    expect(JSON.stringify(fields)).not.toContain('default')
  })
})

describe('theme option config', () => {
  const fails = (
    opts: ThemeDef['options'],
    ...extra: Partial<Parameters<typeof defineConfig>[0]>[]
  ) =>
    expect(() => resolveConfig({ ...inputWith(opts), ...Object.assign({}, ...extra) })).toThrow(
      ConfigError,
    )

  it('rejects a default that does not validate', () => {
    fails({ accent: color({ default: 'blue' }) })
  })

  it('rejects kinds that are not allowed', () => {
    fails({ body: richText() })
    fails({ g: group({ body: richText() }) })
  })

  it('rejects localized options other than text and textarea', () => {
    fails({ accent: color({ localized: true }) })
  })

  it('accepts textarea and group options', () => {
    expect(() =>
      resolveConfig(inputWith({ about: textarea({ default: 'x' }), g: group({ a: boolean() }) })),
    ).not.toThrow()
  })

  it('keeps theme reserved for user singletons', () => {
    fails(options, { singletons: [defineSingleton('theme', { fields: { a: text() } })] })
  })

  it('injects the singleton only when options are declared', () => {
    const names = (c: ReturnType<typeof resolveConfig>) => allTablesFor(c).map((x) => x.name)
    expect(names(cfg)).toContain('c_theme')
    expect(cfg.collections.get('theme')?.fields.accent).toEqual(color())
    expect(cfg.collections.get('theme')?.access.update).toBe('settings.manage')
    expect(names(resolveConfig(inputWith(undefined)))).not.toContain('c_theme')
  })
})
