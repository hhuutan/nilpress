import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../src/api/errors'
import { createApp } from '../src/app'
import { LoginThrottle } from '../src/auth/throttle'
import type { verifyTurnstile } from '../src/auth/turnstile'
import { defineConfig } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import type { DomainEvent, EventOf } from '../src/events/types'
import {
  boolean,
  date,
  json,
  number,
  richText,
  select,
  text,
  textarea,
} from '../src/fields/builders'
import { boundedBody } from '../src/forms/body'
import { attachments, defineForm, type FormDef, phone } from '../src/forms/define'
import { SubmissionStore, type SubmissionStoreOptions } from '../src/forms/store'
import { definePlugin } from '../src/plugins/define'
import { allTablesFor } from '../src/schema/model'
import { buildRouteTable, matchRoute } from '../src/site/router'
import { createRenderContext, defineTheme, themeRouteData } from '../src/site/theme'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'
const enc = new TextEncoder()

const quote = defineForm('quote-request', {
  label: { en: 'Quote request', vi: 'Yêu cầu báo giá' },
  fields: {
    name: text({ label: 'Your name' }),
    phone: phone({ required: true, label: { en: 'Phone number', vi: 'Số điện thoại' } }),
    service: select(['roof', 'wall']),
    message: textarea(),
    amount: number(),
  },
  turnstile: true,
  redirect: 'thanks',
  statuses: { new: { en: 'New', vi: 'Mới' }, contacted: 'Contacted', won: 'Won' },
})

const contact = defineForm('contact', {
  fields: {
    email: text({ required: true, label: 'Email' }),
    subscribe: boolean(),
    visit: date(),
  },
  statuses: { open: 'Open', done: 'Done' },
})

const submitted: EventOf<'form.submitted'>[] = []
const spyPlugin = definePlugin({
  name: 'spy',
  hooks: {
    'form.submitted': async (e) => {
      submitted.push(e)
    },
  },
})

const theme = defineTheme({
  layout: ({ ctx, children }) => (
    <html lang={ctx.locale}>
      <body>{children}</body>
    </html>
  ),
  routes: {
    home: { path: '/', view: () => <p>home</p> },
    thanks: { path: { en: '/thanks', vi: '/cam-on' }, view: () => <p>thanks</p> },
    contact: {
      path: { en: '/contact', vi: '/lien-he' },
      view: ({ ctx }) => <p id="form">{JSON.stringify(ctx.form('quote-request'))}</p>,
    },
  },
  notFound: () => <h1>Not found</h1>,
  strings: {
    vi: { 'form.sent': 'Đã gửi', 'form.invalid': 'Vui lòng kiểm tra', 'form.back': 'Quay lại' },
  },
})

const collections = (testConfig.collections ?? []).map((c) => {
  if (c.name !== 'projects') return c
  const { routes: _routes, ...rest } = c
  return rest
})

const makeInput = (forms: FormDef[] = [quote, contact]) =>
  defineConfig({
    ...testConfig,
    collections,
    theme,
    platform: 'paid',
    forms,
    plugins: [spyPlugin],
  })

const input = makeInput()
const cfg = resolveConfig(input)
const now = () => new Date().toISOString()

const turnstile = vi.fn<typeof verifyTurnstile>()
let app: ReturnType<typeof createApp>
let cacheCount = 0

beforeEach(async () => {
  const cache = await caches.open(`test-forms-${++cacheCount}`)
  app = createApp(input, { now, cache, verifyTurnstile: turnstile })
  await resetContent(env.DB, cfg)
  submitted.length = 0
  turnstile.mockReset()
})

afterEach(() => vi.restoreAllMocks())

// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any; text: string; headers: Headers }

async function read(res: Response, ctx: ExecutionContext): Promise<Res> {
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  const isJson = res.headers.get('content-type')?.startsWith('application/json') ?? false
  return {
    status: res.status,
    body: isJson && text !== '' ? JSON.parse(text) : text,
    text,
    headers: res.headers,
  }
}

type PostOpts = {
  headers?: Record<string, string>
  ip?: string
  bindings?: object
  target?: ReturnType<typeof createApp>
}

/** A form post: a urlencoded string body, or an object sent as JSON. */
async function post(name: string, body: string | object, opts: PostOpts = {}): Promise<Res> {
  const isJson = typeof body !== 'string'
  const payload = isJson ? JSON.stringify(body) : body
  const headers: Record<string, string> = {
    origin: SITE,
    'content-type': isJson ? 'application/json' : 'application/x-www-form-urlencoded',
    'content-length': String(enc.encode(payload).byteLength),
    'cf-connecting-ip': opts.ip ?? '203.0.113.1',
    ...opts.headers,
  }
  const ctx = createExecutionContext()
  const res = await (opts.target ?? app).request(
    `/forms/${name}`,
    { method: 'POST', headers, body: payload },
    opts.bindings ?? env,
    ctx,
  )
  return read(res, ctx)
}

async function get(path: string, bindings: object = env): Promise<Res> {
  const ctx = createExecutionContext()
  return read(await app.request(path, {}, bindings, ctx), ctx)
}

type Row = Record<string, unknown>
const rows = async (table = 'f_quote_request'): Promise<Row[]> =>
  (await env.DB.prepare(`SELECT * FROM ${table} ORDER BY created_at, id`).all<Row>()).results

const PHONE = 'phone=0912.345.678'

function expectNoindex(res: Res): void {
  expect(res.headers.get('x-robots-tag')).toBe('noindex')
  expect(res.headers.get('cache-control')).toBe('no-store')
}

describe('form config', () => {
  it('resolves forms with their table, initial status, access and permissions', () => {
    const form = cfg.forms.get('quote-request')
    expect(form?.table).toBe('f_quote_request')
    expect(form?.initialStatus).toBe('new')
    expect(form?.access).toEqual({
      read: 'forms.quote-request.read',
      update: 'forms.quote-request.update',
      delete: 'forms.quote-request.delete',
    })
    for (const action of ['read', 'update', 'delete'])
      expect(cfg.permissions).toContain(`forms.quote-request.${action}`)
    expect(cfg.permissions).toContain('forms.contact.read')
  })

  it('creates the form table with its columns and indexes', () => {
    const spec = allTablesFor(cfg).find((t) => t.name === 'f_quote_request')
    if (spec?.kind !== 'table') throw new Error('missing f_quote_request')
    expect(spec.columns).toEqual([
      { name: 'id', type: 'TEXT', notNull: true },
      { name: 'created_at', type: 'TEXT', notNull: true },
      { name: 'status', type: 'TEXT', notNull: true },
      { name: 'note', type: 'TEXT' },
      { name: 'page', type: 'TEXT' },
      { name: 'country', type: 'TEXT' },
      { name: 'name', type: 'TEXT' },
      { name: 'phone', type: 'TEXT' },
      { name: 'service', type: 'TEXT' },
      { name: 'message', type: 'TEXT' },
      { name: 'amount', type: 'REAL' },
    ])
    expect(spec.primaryKey).toEqual(['id'])
    expect(spec.indexes.map((i) => i.columns)).toEqual([
      ['created_at', 'id'],
      ['status', 'created_at', 'id'],
    ])
  })

  it('accepts phone numbers with separators', () => {
    const pattern = phone().pattern as RegExp
    expect(phone().kind).toBe('text')
    for (const ok of ['0912.345.678', '+84 912 345 678', '(028) 3823-4567']) {
      expect(pattern.test(ok)).toBe(true)
    }
    for (const bad of ['12345', 'call me', '+84 912 345 678 999 000 1', '------']) {
      expect(pattern.test(bad)).toBe(false)
    }
  })

  const fails = (forms: FormDef[], plugins = [spyPlugin]) =>
    expect(() => resolveConfig({ ...input, forms, plugins })).toThrow(ConfigError)
  const form = (name: string, def: Partial<Parameters<typeof defineForm>[1]>) =>
    defineForm(name, { fields: { email: text() }, statuses: { new: 'New' }, ...def })

  it('rejects field kinds forms cannot hold', () => {
    fails([form('a', { fields: { body: richText() } })])
    fails([form('a', { fields: { data: json() } })])
  })

  it('rejects reserved and invalid field names', () => {
    for (const name of ['status', 'note', 'page', 'country', 'id', 'created_at', 'Bad', 'a__b'])
      fails([form('a', { fields: { [name]: text() } })])
  })

  it('rejects invalid form names, statuses and redirects', () => {
    fails([form('Quote', {})])
    fails([form('quote_request', {})])
    fails([form('a', { statuses: {} })])
    fails([form('a', { statuses: { New: 'New' } })])
    fails([form('a', { redirect: '//evil.test' })])
    fails([form('a', { redirect: '/\\evil.test' })])
    fails([form('a', { redirect: 'no-such-route' })])
    expect(() => resolveConfig({ ...input, forms: [form('a', { redirect: '/ok' })] })).not.toThrow()
  })

  it('rejects a duplicate form, also one a plugin declares (its table would collide)', () => {
    fails([quote, quote])
    const plugin = definePlugin({ name: 'extra', forms: [form('quote-request', {})] })
    fails([quote], [plugin])
    expect(() =>
      resolveConfig({ ...input, forms: [], plugins: [plugin] }).forms.get('quote-request'),
    ).not.toThrow()
  })
})

describe('boundedBody', () => {
  const streamOf = (bytes: number) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes))
        controller.close()
      },
    })

  it('reads a body within the cap', async () => {
    const req = new Request(SITE, {
      method: 'POST',
      body: 'abc',
      headers: { 'content-length': '3' },
    })
    expect(new TextDecoder().decode(await boundedBody(req, 10))).toBe('abc')
  })

  it('stops a body larger than its Content-Length said', async () => {
    const req = {
      headers: new Headers({ 'content-length': '10' }),
      body: streamOf(100),
    } as unknown as Request
    const err = await boundedBody(req, 50).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe('payload_too_large')
  })

  it('refuses a missing or oversized Content-Length before reading', async () => {
    for (const headers of [new Headers(), new Headers({ 'content-length': '51' })]) {
      const req = { headers, body: streamOf(1) } as unknown as Request
      await expect(boundedBody(req, 50)).rejects.toThrow(ApiError)
    }
  })
})

describe('form rate limit throttle', () => {
  it('locks on the 11th submission and never asks for Turnstile (turnstileAt: Infinity)', async () => {
    let t = Date.parse('2026-11-28T10:00:00.000Z')
    const throttle = new LoginThrottle(env.DB, () => new Date(t).toISOString(), {
      windowMinutes: 10,
      turnstileAt: Number.POSITIVE_INFINITY,
      lockAt: 10,
      lockMinutes: 10,
    })
    const key = ['form:contact:ip:198.51.100.9']
    for (let i = 0; i < 10; i++) {
      const state = await throttle.reserve(key, ['soft:x'])
      expect(state).toEqual({ locked: false, retryAfterSeconds: 0, turnstileRequired: false })
    }
    const locked = await throttle.reserve(key, ['soft:x'])
    expect(locked).toEqual({ locked: true, retryAfterSeconds: 600, turnstileRequired: false })
    t += 10 * 60_000 + 1000
    expect((await throttle.reserve(key)).locked).toBe(false)
  })
})

describe('POST /forms/:name', () => {
  it('stores an HTML post and redirects to the form redirect page', async () => {
    const res = await post(
      'quote-request',
      `name=+Ana+&${PHONE}&service=roof&message=Hi&amount=12.5&admin=1`,
      { headers: { referer: `${SITE}/contact` } },
    )
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/thanks')
    expectNoindex(res)
    const [row] = await rows()
    expect(row).toMatchObject({
      status: 'new',
      name: 'Ana',
      phone: '0912.345.678',
      service: 'roof',
      message: 'Hi',
      amount: 12.5,
      note: null,
      page: '/contact',
      country: null,
    })
    expect(row).not.toHaveProperty('admin')
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toEqual({
      type: 'form.submitted',
      form: 'quote-request',
      id: row?.id,
      data: {
        name: 'Ana',
        phone: '0912.345.678',
        service: 'roof',
        message: 'Hi',
        amount: 12.5,
      },
      meta: { path: '/contact', country: null },
      attachments: [],
    })
  })

  it('writes an audit row without field values', async () => {
    await post('quote-request', `name=Ana&${PHONE}`)
    const audit = await env.DB.prepare(
      "SELECT * FROM np_audit_log WHERE action = 'form.submitted'",
    ).first<Row>()
    expect(audit?.target_type).toBe('form:quote-request')
    expect(audit?.target_id).toBe((await rows())[0]?.id)
    expect(JSON.stringify(audit)).not.toContain('0912')
    expect(JSON.stringify(audit)).not.toContain('Ana')
  })

  it('redirects in the locale of the Referer page', async () => {
    const res = await post('quote-request', PHONE, { headers: { referer: `${SITE}/vi/lien-he` } })
    expect(res.headers.get('location')).toBe('/vi/cam-on')
  })

  it('answers a JSON request with 201, the id and the redirect', async () => {
    const res = await post('quote-request', { phone: '0912 345 678', amount: 3, extra: 'x' })
    expect(res.status).toBe(201)
    expectNoindex(res)
    const [row] = await rows()
    expect(res.body).toEqual({ id: row?.id, redirect: '/thanks' })
    expect(row?.amount).toBe(3)
    const inVi = await post(
      'quote-request',
      { phone: '0912 345 678' },
      {
        headers: { referer: `${SITE}/vi/lien-he` },
      },
    )
    expect(inVi.body.redirect).toBe('/vi/cam-on')
    const contactAnswer = await post('contact', { email: 'a@example.test' })
    expect(contactAnswer.body).toEqual({ id: expect.any(String), redirect: null })
  })

  it('answers JSON to a form post that accepts JSON', async () => {
    const res = await post('quote-request', PHONE, { headers: { accept: 'application/json' } })
    expect(res.status).toBe(201)
    expect(res.body.id).toMatch(/^[0-9a-z]{12}$/)
  })

  it('stores empty optional fields as NULL', async () => {
    const res = await post('quote-request', `name=&${PHONE}&service=&message=&amount=`)
    expect(res.status).toBe(303)
    const [row] = await rows()
    expect(row).toMatchObject({ name: null, service: null, message: null, amount: null })
    expect(submitted[0]?.data).toEqual({ phone: '0912.345.678' })
  })

  it('reports invalid values with 422', async () => {
    const json = { accept: 'application/json' }
    const cases: [string, string, string][] = [
      [`${PHONE}&amount=abc`, 'amount', 'type'],
      [`${PHONE}&amount=0x10`, 'amount', 'type'],
      ['phone=', 'phone', 'required'],
      ['phone=++++++', 'phone', 'required'],
      ['phone=12345', 'phone', 'pattern'],
      [`${PHONE}&service=floor`, 'service', 'enum'],
    ]
    for (const [body, path, code] of cases) {
      const res = await post('quote-request', body, { headers: json })
      expect(res.status, body).toBe(422)
      expect(res.body.error.code).toBe('validation_failed')
      expect(res.body.error.details, body).toEqual([{ path, code }])
    }
    expect(await rows()).toHaveLength(0)
    expect(submitted).toHaveLength(0)
  })

  it('rejects NUL in a form value', async () => {
    const json = { accept: 'application/json' }
    const encoded = await post('quote-request', `${PHONE}&message=a%00b`, { headers: json })
    expect(encoded.status).toBe(422)
    expect(encoded.body.error.details).toEqual([{ path: 'message', code: 'invalid_character' }])

    const fd = new FormData()
    fd.append('phone', '0912.345.678')
    fd.append('message', 'a\u0000b')
    const r = new Request(SITE, { method: 'POST', body: fd })
    const body = await r.arrayBuffer()
    const headers = {
      ...json,
      origin: SITE,
      'content-type': r.headers.get('content-type') as string,
      'content-length': String(body.byteLength),
    }
    const ctx = createExecutionContext()
    const multipart = await read(
      await app.request('/forms/quote-request', { method: 'POST', headers, body }, env, ctx),
      ctx,
    )
    expect(multipart.status).toBe(422)
    expect(multipart.body.error.details).toEqual([{ path: 'message', code: 'invalid_character' }])
    expect(await rows()).toHaveLength(0)
    expect(submitted).toHaveLength(0)
  })

  it('answers a JSON request missing a required field with 422 details', async () => {
    const res = await post('quote-request', { name: 'Ana' })
    expect(res.status).toBe(422)
    expectNoindex(res)
    expect(res.body.error.details[0].path).toBe('phone')
    expect(res.body.error.details[0].code).toBe('required')
  })

  it('answers an invalid HTML post with a 422 page naming the fields', async () => {
    const res = await post('quote-request', 'name=Ana&amount=abc', {
      headers: { referer: `${SITE}/contact` },
    })
    expect(res.status).toBe(422)
    expectNoindex(res)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.text).toContain('<li>Phone number</li>')
    expect(res.text).toContain('<li>amount</li>')
    expect(res.text).toContain('href="/contact"')
    expect(res.text).toContain('Please check')
  })

  it('uses the theme strings and labels of the Referer locale', async () => {
    const res = await post('quote-request', 'name=Ana', {
      headers: { referer: `${SITE}/vi/lien-he` },
    })
    expect(res.status).toBe(422)
    expect(res.text).toContain('lang="vi"')
    expect(res.text).toContain('Vui lòng kiểm tra')
    expect(res.text).toContain('<li>Số điện thoại</li>')
    expect(res.text).toContain('href="/vi/lien-he">Quay lại</a>')
  })

  it('answers a form without redirect with a sent page', async () => {
    const res = await post('contact', 'email=a@example.test&subscribe=on&visit=2026-12-01')
    expect(res.status).toBe(200)
    expectNoindex(res)
    expect(res.text).toContain('<!doctype html>')
    expect(res.text).toContain('Sent')
    const [row] = await rows('f_contact')
    expect(row).toMatchObject({ status: 'open', subscribe: 1, visit: '2026-12-01' })
    await post('contact', 'email=b@example.test')
    expect((await rows('f_contact'))[1]?.subscribe).toBe(0)
  })

  it('ignores an off-site or protocol-relative Referer', async () => {
    for (const referer of [`${SITE}//evil.test/x`, 'https://evil.test/contact', 'not a url']) {
      await resetContent(env.DB, cfg)
      await post('contact', 'email=a@example.test', { headers: { referer } })
      expect((await rows('f_contact'))[0]?.page, referer).toBeNull()
      const res = await post('contact', 'email=', { headers: { referer } })
      expect(res.status).toBe(422)
      expect(res.text).toContain('href="/"')
      expect(res.text).not.toContain('evil')
    }
  })

  it('links back to / without a Referer', async () => {
    const res = await post('contact', 'email=')
    expect(res.text).toContain('href="/"')
  })

  it('pretends to accept a filled honeypot and stores nothing', async () => {
    const res = await post('quote-request', `${PHONE}&_hp=spam`, {
      headers: { accept: 'application/json' },
    })
    expect(res.status).toBe(201)
    expect(res.body.id).toMatch(/^[0-9a-z]{12}$/)
    expectNoindex(res)
    const html = await post('quote-request', `${PHONE}&_hp=spam`)
    expect(html.status).toBe(303)
    expect(html.headers.get('location')).toBe('/thanks')
    const sent = await post('contact', 'email=a@example.test&_hp=x')
    expect(sent.status).toBe(200)
    expect(await rows()).toHaveLength(0)
    expect(await rows('f_contact')).toHaveLength(0)
    expect(submitted).toHaveLength(0)
  })

  it('requires a Turnstile token when the form asks for it and the secret is set', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const bindings = { ...env, TURNSTILE_SECRET_KEY: 'secret' }
    const json = { accept: 'application/json' }
    const missing = await post('quote-request', PHONE, { bindings, headers: json })
    expect(missing.status).toBe(403)
    expect(missing.body.error.code).toBe('turnstile_required')
    expectNoindex(missing)
    expect(turnstile).not.toHaveBeenCalled()

    turnstile.mockResolvedValue(false)
    const failed = await post('quote-request', `${PHONE}&cf-turnstile-response=bad`, {
      bindings,
      headers: json,
    })
    expect(failed.status).toBe(403)

    turnstile.mockResolvedValue(true)
    const ok = await post('quote-request', `${PHONE}&cf-turnstile-response=tok`, {
      bindings,
      headers: json,
      ip: '198.51.100.7',
    })
    expect(ok.status).toBe(201)
    expect(turnstile).toHaveBeenLastCalledWith('secret', 'tok', '198.51.100.7')
    expect(await rows()).toHaveLength(1)

    // Forms without `turnstile` never ask.
    expect((await post('contact', 'email=a@example.test', { bindings })).status).toBe(200)
  })

  it('limits submissions per IP and form: the 11th in 10 minutes is a 429', async () => {
    for (let i = 0; i < 10; i++) {
      expect((await post('contact', 'email=a@example.test', { ip: '198.51.100.1' })).status).toBe(
        200,
      )
    }
    const limited = await post('contact', 'email=a@example.test', { ip: '198.51.100.1' })
    expect(limited.status).toBe(429)
    expect(limited.body.error.code).toBe('too_many_attempts')
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    expectNoindex(limited)
    expect((await post('contact', 'email=a@example.test', { ip: '198.51.100.2' })).status).toBe(200)
    expect((await post('quote-request', PHONE, { ip: '198.51.100.1' })).status).toBe(303)
    expect(await rows('f_contact')).toHaveLength(11)
  })

  it('counts invalid and honeypot posts too', async () => {
    for (let i = 0; i < 10; i++) await post('contact', i % 2 ? 'email=' : 'email=x&_hp=1')
    expect((await post('contact', 'email=a@example.test')).status).toBe(429)
  })

  it('refuses a body over 64 KB, or without Content-Length, before reading it', async () => {
    const json = { accept: 'application/json' }
    let pulled = false
    const stream = () =>
      new ReadableStream(
        {
          pull() {
            pulled = true
            throw new Error('the body must not be read')
          },
        },
        { highWaterMark: 0 },
      )
    const base = { origin: SITE, 'content-type': 'application/x-www-form-urlencoded' }
    const big = (headers: Record<string, string> = {}) =>
      new Request(`${SITE}/forms/contact`, {
        method: 'POST',
        body: stream(),
        headers: { ...base, 'content-length': '60000000', ...headers },
        duplex: 'half',
      } as RequestInit)
    const res = await app.request(big(json), undefined, env)
    expect(res.status).toBe(413)
    expect(res.headers.get('x-robots-tag')).toBe('noindex')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('payload_too_large')
    // An HTML post gets a page, in the locale of the page it came from.
    const page = await app.request(big({ referer: `${SITE}/vi/lien-he` }), undefined, env)
    expect(page.status).toBe(413)
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
    const html = await page.text()
    expect(html).toContain('<html lang="vi">')
    expect(html).toContain('Files can only be sent with JavaScript turned on.')
    expect(html).toContain('href="/vi/lien-he"')
    const chunked = new Request(`${SITE}/forms/contact`, {
      method: 'POST',
      body: stream(),
      headers: base,
      duplex: 'half',
    } as RequestInit)
    expect((await app.request(chunked, undefined, env)).status).toBe(413)
    expect(pulled).toBe(false)

    const justOver = `email=${'a'.repeat(64 * 1024)}`
    // Refused before the rate limit counts them.
    for (let i = 0; i < 11; i++) expect((await post('contact', justOver)).status).toBe(413)
    expect(await rows('f_contact')).toHaveLength(0)
    expect((await post('contact', 'email=a@example.test')).status).toBe(200)
  })

  it('answers an unknown form with 404, and a cross-site post with 403', async () => {
    const unknown = await post('nope', 'a=1')
    expect(unknown.status).toBe(404)
    expectNoindex(unknown)
    const evil = await post('contact', 'email=a@example.test', {
      headers: { origin: 'https://evil.test' },
    })
    expect(evil.status).toBe(403)
    expect(evil.body.error.code).toBe('csrf_failed')
    expectNoindex(evil)
    const evilUnknown = await post('nope', 'a=1', { headers: { origin: 'https://evil.test' } })
    expect(evilUnknown.body.error.code).toBe('csrf_failed')
    expect(await rows('f_contact')).toHaveLength(0)
  })

  it('refuses a body that is not a form or JSON object', async () => {
    const xml = await post('contact', '<a/>', { headers: { 'content-type': 'text/xml' } })
    expect(xml.status).toBe(400)
    const array = await post('contact', '[1]', { headers: { 'content-type': 'application/json' } })
    expect(array.status).toBe(400)
    expectNoindex(array)
  })

  it('requires a required checkbox to be checked', async () => {
    const consent = defineForm('consent', {
      fields: { agree: boolean({ required: true }) },
      statuses: { new: 'New' },
    })
    const consentInput = makeInput([consent])
    await resetContent(env.DB, resolveConfig(consentInput))
    const target = createApp(consentInput, { now })
    const headers = { accept: 'application/json' }
    const unchecked = await post('consent', 'other=1', { target, headers })
    expect(unchecked.status).toBe(422)
    expect(unchecked.body.error.details).toEqual([{ path: 'agree', code: 'required' }])
    expect((await post('consent', 'agree=on', { target, headers })).status).toBe(201)
    expect((await rows('f_consent'))[0]?.agree).toBe(1)
  })

  it('accepts a multipart post', async () => {
    const fd = new FormData()
    fd.append('email', 'm@example.test')
    fd.append('subscribe', 'true')
    const r = new Request(SITE, { method: 'POST', body: fd })
    const body = await r.arrayBuffer()
    const headers = {
      origin: SITE,
      'content-type': r.headers.get('content-type') as string,
      'content-length': String(body.byteLength),
    }
    const ctx = createExecutionContext()
    const res = await read(
      await app.request('/forms/contact', { method: 'POST', headers, body }, env, ctx),
      ctx,
    )
    expect(res.status).toBe(200)
    expect((await rows('f_contact'))[0]).toMatchObject({ email: 'm@example.test', subscribe: 1 })
  })
})

describe('ctx.form', () => {
  const formOf = async (bindings: object) => {
    const res = await get('/contact', bindings)
    const m = /<p id="form">(.*)<\/p>/.exec(res.text)
    return JSON.parse((m?.[1] ?? '').replace(/&quot;/g, '"'))
  }

  it('gives the action, the honeypot name and the site key when both keys are set', async () => {
    const both = { ...env, TURNSTILE_SECRET_KEY: 's', TURNSTILE_SITE_KEY: 'site-key' }
    expect(await formOf(both)).toEqual({
      action: '/forms/quote-request',
      honeypot: '_hp',
      turnstileSiteKey: 'site-key',
      script: null,
      attachments: [],
    })
  })

  it('gives no site key unless both keys are set', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await formOf(env)).turnstileSiteKey).toBeNull()
    const app2 = createApp(input, { now, cache: await caches.open(`test-forms-x${cacheCount}`) })
    app = app2
    expect((await formOf({ ...env, TURNSTILE_SITE_KEY: 'k' })).turnstileSiteKey).toBeNull()
  })

  it('throws on an unknown form', () => {
    const table = buildRouteTable(cfg, themeRouteData(theme))
    const match = matchRoute(table, cfg, '/')
    if (match === null) throw new Error('no match')
    const ctx = createRenderContext({ config: cfg, table, theme, match, media: new Map() })
    expect(() => ctx.form('nope')).toThrow('Unknown form "nope"')
  })

  it('gives the forms script and the limits of a form with attachments', () => {
    const photos = defineForm('photos', {
      fields: {
        name: text(),
        pictures: attachments({ max: 2, maxBytes: 1024 * 1024, accept: ['image/png'] }),
      },
      statuses: { new: 'New' },
    })
    const withPhotos = resolveConfig(makeInput([photos]))
    const table = buildRouteTable(withPhotos, themeRouteData(theme))
    const match = matchRoute(table, withPhotos, '/')
    if (match === null) throw new Error('no match')
    const ctxWith = (assetManifest?: Record<string, string>) =>
      createRenderContext({
        config: withPhotos,
        table,
        theme,
        match,
        media: new Map(),
        assetManifest,
      })
    const limits = [{ field: 'pictures', max: 2, maxBytes: 1024 * 1024, accept: ['image/png'] }]
    expect(ctxWith().form('photos')).toMatchObject({
      script: '/assets/nilpress/forms.js',
      attachments: limits,
    })
    const built = ctxWith({ 'nilpress/forms.js': 'nilpress/forms.0123abcd.js' })
    expect(built.form('photos').script).toBe('/assets/nilpress/forms.0123abcd.js')
    // A build without the script (an older CLI) gives none rather than a broken URL.
    expect(ctxWith({}).form('photos').script).toBeNull()
  })

  it('warns once when only one of the Turnstile keys is set', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fresh = makeInput()
    const target = createApp(fresh, { now, cache: await caches.open(`test-forms-w${cacheCount}`) })
    const bindings = { ...env, TURNSTILE_SECRET_KEY: 's' }
    await post('contact', 'email=a@example.test', { bindings, target })
    await post('contact', 'email=b@example.test', { bindings, target })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('TURNSTILE_SITE_KEY')

    warn.mockClear()
    const quiet = createApp(makeInput(), { now })
    await post('contact', 'email=c@example.test', { target: quiet })
    await post('contact', 'email=d@example.test', {
      target: createApp(makeInput(), { now }),
      bindings: { ...env, TURNSTILE_SECRET_KEY: 's', TURNSTILE_SITE_KEY: 'k' },
    })
    const noTurnstile = createApp(makeInput([contact]), { now })
    await post('contact', 'email=e@example.test', { target: noTurnstile, bindings })
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('SubmissionStore', () => {
  const form = () => cfg.forms.get('quote-request') as NonNullable<ReturnType<typeof cfg.forms.get>>
  let events: DomainEvent[]
  let clock: number
  const store = () =>
    new SubmissionStore(env.DB, {
      now: () => new Date(clock).toISOString(),
      emit: (e) => events.push(e),
    })

  beforeEach(() => {
    events = []
    clock = Date.parse('2026-11-28T10:00:00.000Z')
  })

  it('requires emit, so form.updated and form.deleted are never dropped', () => {
    // @ts-expect-error a store without emit would drop events and their audit rows
    const options: SubmissionStoreOptions = { now: () => new Date(clock).toISOString() }
    expect(options.emit).toBeUndefined()
  })

  it('creates, reads, lists, counts, updates and deletes submissions', async () => {
    const s = store()
    const a = await s.create(
      form(),
      { phone: '0912345678', amount: 2 },
      { page: '/x', country: 'VN' },
    )
    expect(a).toMatchObject({
      status: 'new',
      note: null,
      page: '/x',
      country: 'VN',
      createdAt: '2026-11-28T10:00:00.000Z',
      data: { phone: '0912345678', amount: 2, name: null, service: null, message: null },
    })
    const b = await s.create(form(), { phone: '0911111111' }, { page: null, country: null })
    expect((await s.get(form(), a.id))?.data.amount).toBe(2)
    expect(await s.get(form(), 'zzzzzzzzzzzz')).toBeNull()

    const first = await s.list(form(), { limit: 1 })
    expect(first.items.map((x) => x.id)).toEqual([[a.id, b.id].sort().at(-1)])
    const second = await s.list(form(), { limit: 1, before: first.next ?? '' })
    expect(second.items).toHaveLength(1)
    expect(second.next).toBeNull()

    const updated = await s.update(form(), a.id, { status: 'contacted', note: 'Called' }, 'u1')
    expect(updated).toMatchObject({ status: 'contacted', note: 'Called' })
    expect(events).toEqual([{ type: 'form.updated', form: 'quote-request', id: a.id, actor: 'u1' }])
    expect((await s.list(form(), { status: 'contacted' })).items.map((x) => x.id)).toEqual([a.id])
    expect(await s.counts(form())).toEqual({ new: 1, contacted: 1, won: 0 })

    await expect(s.update(form(), a.id, { status: 'lost' }, 'u1')).rejects.toThrow(ApiError)
    await expect(s.update(form(), a.id, { note: 'x'.repeat(5001) }, 'u1')).rejects.toThrow(ApiError)
    expect(await s.update(form(), 'zzzzzzzzzzzz', { note: 'x' }, 'u1')).toBeNull()

    expect(await s.delete(form(), b.id, 'u2')).toBe(true)
    expect(await s.delete(form(), b.id, 'u2')).toBe(false)
    expect(events.at(-1)).toEqual({
      type: 'form.deleted',
      form: 'quote-request',
      id: b.id,
      actor: 'u2',
    })
    expect(await s.counts(form())).toEqual({ new: 0, contacted: 1, won: 0 })
  })
})
