import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { b64urlDecode } from '../src/auth/encoding'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE } from '../src/auth/sessions'
import { batchWithSiteSecret } from '../src/auth/site-secret'
import { UserStore } from '../src/auth/users'
import { defineConfig } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { sniffType } from '../src/media/sniff'
import { MediaStore, toMediaItem, toMediaRef } from '../src/media/store'
import { signTicket } from '../src/media/tickets'
import { cleanFilename, contentDisposition, mediaPublicUrl, safeFilename } from '../src/media/urls'
import { allTablesFor } from '../src/schema/model'
import { testCredential } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'
const AUTH = '/api/v1/auth'
const PASSWORD = 'correct-horse-battery'
/** Users here have `PASSWORD`, stored with `TEST_SALT`; `KEY` is what a client derives. */
const CREDENTIAL = await testCredential(PASSWORD)
const KEY = CREDENTIAL.key
const IMMUTABLE = 'public, max-age=31536000, immutable'

const input = defineConfig({ ...testConfig })
const cfg = resolveConfig(input)
/** Added to the app's clock: a test moves it past a ticket's expiry. */
let skew = 0
const now = () => new Date(Date.now() + skew).toISOString()

let cacheCount = 0
let app: ReturnType<typeof createApp>
let cache: Cache

// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any; headers: Headers; bytes: Uint8Array }
type Req = {
  method?: string
  cookie?: string | undefined
  json?: unknown
  body?: BodyInit
  headers?: Record<string, string>
  origin?: boolean
}

async function send(path: string, req: Req = {}, bindings: object = env): Promise<Res> {
  const method = req.method ?? 'GET'
  const headers: Record<string, string> = { ...req.headers }
  if (method !== 'GET' && method !== 'HEAD' && req.origin !== false) headers.origin = SITE
  if (req.cookie !== undefined) headers.cookie = `${SESSION_COOKIE}=${req.cookie}`
  let body: BodyInit | null = req.body ?? null
  if (req.json !== undefined) {
    body = JSON.stringify(req.json)
    headers['content-type'] = 'application/json'
  }
  const ctx = createExecutionContext()
  const init = {
    method,
    headers,
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  }
  const res = await app.request(path, init as RequestInit, bindings, ctx)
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

const enc = new TextEncoder()
function bytesOf(head: number[] | string, size = 64): Uint8Array {
  const start = typeof head === 'string' ? enc.encode(head) : Uint8Array.from(head)
  const out = new Uint8Array(Math.max(size, start.length))
  out.set(start)
  for (let i = start.length; i < out.length; i++) out[i] = (i * 7) % 251
  return out
}
const webp = (size = 64) =>
  bytesOf([...enc.encode('RIFF'), 0, 0, 0, 0, ...enc.encode('WEBPVP8 ')], size)
const jpeg = (size = 64) => bytesOf([0xff, 0xd8, 0xff, 0xe0], size)
const png = (size = 64) => bytesOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], size)
const pdf = (size = 64) => bytesOf('%PDF-1.7\n', size)

type Variant = [width: number, bytes: Uint8Array]
type Ticket = { id: string; ticket: string; files: { name: string; url: string }[] }

/** `POST /api/v1/media/uploads` with `body`. */
function ticketReq(body: unknown, cookie: string | null = ownerCookie): Promise<Res> {
  return send('/api/v1/media/uploads', { method: 'POST', cookie: cookie ?? undefined, json: body })
}

/** The ticket request of an image (`filename` names the variants' type). */
const imageDecl = (variants: Variant[], extra: Record<string, unknown> = {}) => {
  const width = Math.max(...variants.map(([w]) => w))
  return {
    kind: 'image',
    width,
    height: width / 2,
    filename: 'photo.webp',
    variants: variants.map(([w, b]) => ({ width: w, size: b.byteLength })),
    ...extra,
  }
}

/** `PUT` of one file: `bytes` as the raw body, with its Content-Length unless `headers` say. */
function put(
  url: string,
  ticket: string,
  bytes: Uint8Array | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
  cookie?: string,
): Promise<Res> {
  const length = bytes instanceof Uint8Array ? { 'content-length': String(bytes.byteLength) } : {}
  return send(url, {
    method: 'PUT',
    body: bytes as BodyInit,
    cookie,
    origin: false,
    headers: { 'x-nilpress-ticket': ticket, ...length, ...headers },
  })
}

function complete(id: string, ticket: string, cookie: string | null = ownerCookie) {
  return send(`/api/v1/media/uploads/${id}/complete`, {
    method: 'POST',
    cookie: cookie ?? undefined,
    json: { ticket },
  })
}

/** A ticket for `body`, which must be granted. */
async function granted(body: unknown, cookie: string = ownerCookie): Promise<Ticket> {
  const res = await ticketReq(body, cookie)
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return res.body
}

/** An image uploaded in three steps (ticket, one PUT per variant, complete): the 201. */
async function uploadImage(variants: Variant[], extra: Record<string, unknown> = {}) {
  const t = await granted(imageDecl(variants, extra))
  const bytes = new Map(variants.map(([w, b]) => [`w${w}`, b]))
  for (const f of t.files) {
    const res = await put(f.url, t.ticket, bytes.get(f.name.split('.')[0] as string) as Uint8Array)
    expect(res.status, JSON.stringify(res.body)).toBe(204)
  }
  const done = await complete(t.id, t.ticket)
  expect(done.status, JSON.stringify(done.body)).toBe(201)
  return done
}

/** A file uploaded in three steps, its Content-Type `type`: the 201. */
async function uploadFile(filename: string, bytes: Uint8Array, type: string) {
  const t = await granted({ kind: 'file', filename, size: bytes.byteLength, type })
  const sent = await put(t.files[0]?.url as string, t.ticket, bytes, { 'content-type': type })
  expect(sent.status, JSON.stringify(sent.body)).toBe(204)
  const done = await complete(t.id, t.ticket)
  expect(done.status, JSON.stringify(done.body)).toBe(201)
  return done
}

/** A stream that yields `chunks` one read at a time. */
function chunked(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks[i++]
      if (chunk === undefined) controller.close()
      else controller.enqueue(chunk)
    },
  })
}

const pendingRows = async () =>
  (await env.DB.prepare('SELECT id FROM np_media_pending').all<{ id: string }>()).results

const users = () => new UserStore(env.DB, cfg.auth, now)
const cookieOf = (res: Res) =>
  new RegExp(`^${SESSION_COOKIE}=([^;]+);`).exec(res.headers.get('set-cookie') ?? '')?.[1] as string
async function login(email: string): Promise<string> {
  return cookieOf(await send(`${AUTH}/login`, { method: 'POST', json: { email, key: KEY } }))
}

let owner: string
let ownerCookie: string

beforeEach(async () => {
  cache = await caches.open(`test-media-${++cacheCount}`)
  app = createApp(input, { now, cache })
  await resetContent(env.DB, cfg)
  await new RoleStore(env.DB, now).seedBuiltins()
  owner = (
    await users().create({ email: 'owner@example.test', credential: CREDENTIAL, roles: ['owner'] })
  ).id
  ownerCookie = await login('owner@example.test')
})

afterEach(() => {
  skew = 0
  vi.restoreAllMocks()
})

describe('schema and config', () => {
  it('adds np_media, np_media_usage and np_media_pending to the tables', () => {
    const names = allTablesFor(cfg).map((t) => t.name)
    expect(names).toContain('np_media')
    expect(names).toContain('np_media_usage')
    expect(names).toContain('np_media_pending')
  })

  it('lists the four media permissions', () => {
    for (const p of ['media.read', 'media.upload', 'media.update', 'media.delete'])
      expect(cfg.permissions).toContain(p)
  })

  it('resolves media options with defaults', () => {
    expect(cfg.media).toEqual({ publicBaseUrl: null, fileTypes: ['application/pdf'] })
    const c = resolveConfig({
      ...testConfig,
      media: { publicBaseUrl: 'https://media.example.test' },
    })
    expect(c.media.publicBaseUrl).toBe('https://media.example.test')
  })

  it('rejects a publicBaseUrl that is not an https origin, and SVG file types', () => {
    for (const publicBaseUrl of [
      'http://media.example.test',
      'https://media.example.test/files',
      'https://media.example.test?x=1',
      'not a url',
    ]) {
      expect(() => resolveConfig({ ...testConfig, media: { publicBaseUrl } })).toThrow(ConfigError)
    }
    expect(() => resolveConfig({ ...testConfig, media: { fileTypes: ['image/svg+xml'] } })).toThrow(
      ConfigError,
    )
  })
})

describe('sniffType', () => {
  it('recognises the supported formats by magic bytes', () => {
    expect(sniffType(webp())).toBe('image/webp')
    expect(sniffType(jpeg())).toBe('image/jpeg')
    expect(sniffType(png())).toBe('image/png')
    expect(sniffType(bytesOf('GIF89a'))).toBe('image/gif')
    expect(sniffType(pdf())).toBe('application/pdf')
    const ftyp = (brand: string, compat = '') =>
      bytesOf([
        0,
        0,
        0,
        24 + compat.length,
        ...enc.encode(`ftyp${brand}`),
        0,
        0,
        0,
        0,
        ...enc.encode(compat),
      ])
    expect(sniffType(ftyp('avif'))).toBe('image/avif')
    expect(sniffType(ftyp('mif1', 'avif'))).toBe('image/avif')
    expect(sniffType(ftyp('heic'))).toBe('image/heic')
    expect(sniffType(ftyp('mif1'))).toBe('image/heif')
    expect(sniffType(bytesOf('hello world'))).toBeNull()
  })

  it('flags markup: a leading < after whitespace or a BOM, or <svg in the first KB', () => {
    expect(sniffType(enc.encode('  \n<html></html>'))).toBe('text/html-or-svg')
    expect(sniffType(Uint8Array.from([0xef, 0xbb, 0xbf, ...enc.encode('<svg/>')]))).toBe(
      'text/html-or-svg',
    )
    expect(sniffType(bytesOf(`junk junk <SVG xmlns="x"></svg>`))).toBe('text/html-or-svg')
  })
})

describe('file names', () => {
  it('builds safe file names and content dispositions', () => {
    expect(safeFilename('../../Báo giá "Q4".pdf', 'pdf')).toBe('bao-gia-q4.pdf')
    expect(safeFilename('Report.DOCX', null)).toBe('report.docx')
    expect(safeFilename('weird.ext!!', null)).toBe('weird-ext')
    expect(safeFilename('***', 'pdf')).toBe('file.pdf')
    expect(safeFilename('page.HTML', null)).toBe('page')
    expect(safeFilename('run.sh', null)).toBe('run')
    expect(safeFilename('x.html', 'pdf')).toBe('x.pdf')
    expect(contentDisposition('x.html', 'x.pdf')).toBe(
      'attachment; filename="x.pdf"; filename*=UTF-8\'\'x.pdf',
    )
    expect(contentDisposition('../Quote', 'quote.pdf')).toBe(
      'attachment; filename="quote.pdf"; filename*=UTF-8\'\'Quote.pdf',
    )
    expect(contentDisposition('evil.html')).toBe(
      'attachment; filename="evil"; filename*=UTF-8\'\'evil',
    )
    expect(cleanFilename('evil\u202egpj.exe\u0000')).toBe('evilgpj.exe')
    expect(cleanFilename('x'.repeat(300))).toHaveLength(200)
    // A long name keeps its extension: the stem is cut instead.
    expect(cleanFilename(`${'x'.repeat(196)}.webp`)).toBe(`${'x'.repeat(195)}.webp`)
    expect(cleanFilename(`${'é'.repeat(300)}.PDF`)).toBe(`${'é'.repeat(196)}.PDF`)
    expect(cleanFilename(`${'x'.repeat(300)}.not-an-ext`)).toHaveLength(200)
    expect(contentDisposition("Báo (giá)*'.pdf")).toBe(
      'attachment; filename="bao-gia.pdf"; filename*=UTF-8\'\'B%C3%A1o%20%28gi%C3%A1%29%2A%27.pdf',
    )
  })

  it('builds public URLs with and without a media domain', () => {
    expect(mediaPublicUrl(cfg, 'abc', 'w1.webp')).toBe('/media/abc/w1.webp')
    const c = resolveConfig({
      ...testConfig,
      media: { publicBaseUrl: 'https://media.example.test' },
    })
    expect(mediaPublicUrl(c, 'abc', 'w1.webp')).toBe('https://media.example.test/media/abc/w1.webp')
  })
})

describe('uploads', () => {
  it('uploads an image in three steps', async () => {
    const t = await granted(
      imageDecl(
        [
          [960, webp(2000)],
          [480, webp(500)],
        ],
        { alt: { en: 'A cat' } },
      ),
    )
    expect(t.id).toMatch(/^[0-9a-z]{12}$/)
    expect(t.files).toEqual([
      { name: 'w480.webp', url: `/api/v1/media/uploads/${t.id}/w480.webp` },
      { name: 'w960.webp', url: `/api/v1/media/uploads/${t.id}/w960.webp` },
    ])
    expect(await pendingRows()).toEqual([{ id: t.id }])
    for (const [f, bytes] of [
      [t.files[0], webp(500)],
      [t.files[1], webp(2000)],
    ] as const) {
      const res = await put(f?.url as string, t.ticket, bytes)
      expect(res.status).toBe(204)
      expect(res.headers.get('x-nilpress-type')).toBe('image/webp')
    }
    expect((await env.DB.prepare('SELECT id FROM np_media').all()).results).toHaveLength(0)

    const res = await complete(t.id, t.ticket)
    expect(res.status).toBe(201)
    const id = t.id
    expect(res.body).toMatchObject({
      id,
      kind: 'image',
      mime: 'image/webp',
      width: 960,
      height: 480,
      alt: { en: 'A cat' },
      url: `/media/${id}/w960.webp`,
      size: 2000,
    })
    expect(res.body.variants).toEqual([
      { width: 480, height: 240, url: `/media/${id}/w480.webp`, size: 500 },
      { width: 960, height: 480, url: `/media/${id}/w960.webp`, size: 2000 },
    ])
    for (const w of [480, 960]) {
      const head = await env.MEDIA.head(`media/${id}/w${w}.webp`)
      expect(head?.httpMetadata?.contentType).toBe('image/webp')
      expect(head?.httpMetadata?.cacheControl).toBe(IMMUTABLE)
      expect(head?.customMetadata).toEqual({ type: 'image/webp' })
    }
    const row = await env.DB.prepare('SELECT mime, created_by FROM np_media WHERE id = ?')
      .bind(id)
      .first()
    expect(row).toEqual({ mime: 'image/webp', created_by: owner })
    expect(await pendingRows()).toEqual([])
    const audit = await env.DB.prepare(
      "SELECT action FROM np_audit_log WHERE target_type = 'media' AND target_id = ?",
    )
      .bind(id)
      .all()
    expect(audit.results).toEqual([{ action: 'media.uploaded' }])
  })

  it('never parses multipart', async () => {
    const formData = vi.spyOn(Request.prototype, 'formData')
    await uploadImage([[480, webp()]])
    expect(formData).not.toHaveBeenCalled()
    const fd = new FormData()
    fd.set('kind', 'file')
    fd.set('file', new File([pdf() as Uint8Array<ArrayBuffer>], 'a.pdf'))
    const old = await send('/api/v1/media', { method: 'POST', cookie: ownerCookie, body: fd })
    expect(old.status).toBe(404)
  })

  it('sniffs whatever the first chunk is', async () => {
    const bytes = jpeg(20_000)
    const t = await granted(imageDecl([[480, bytes]], { filename: 'photo.jpg' }))
    const res = await put(
      t.files[0]?.url as string,
      t.ticket,
      chunked([bytes.slice(0, 6400), bytes.slice(6400)]),
      { 'content-length': String(bytes.byteLength) },
    )
    expect(res.status, JSON.stringify(res.body)).toBe(204)
    expect(res.headers.get('x-nilpress-type')).toBe('image/jpeg')
    const stored = await env.MEDIA.get(`media/${t.id}/w480.jpg`)
    expect(stored?.httpMetadata?.contentType).toBe('image/jpeg')
    expect(new Uint8Array((await stored?.arrayBuffer()) as ArrayBuffer)).toEqual(bytes)

    const small = pdf(100)
    const f = await granted({ kind: 'file', filename: 'a.pdf', size: 100, type: 'application/pdf' })
    const sent = await put(f.files[0]?.url as string, f.ticket, small)
    expect(sent.status).toBe(204)
    expect(sent.headers.get('x-nilpress-type')).toBe('application/pdf')
  })

  it('refuses markup', async () => {
    const svg = enc.encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>')
    const t = await granted(imageDecl([[480, svg]]))
    const res = await put(t.files[0]?.url as string, t.ticket, svg)
    expect(res.status).toBe(422)
    expect(res.body.error).toMatchObject({
      code: 'validation_failed',
      details: [{ path: 'w480.webp', code: 'type' }],
    })
    expect(await env.MEDIA.head(`media/${t.id}/w480.webp`)).toBeNull()
    // Markup declared as a PDF, and an HTML file whose name says PNG.
    const html = enc.encode('<html><script>alert(1)</script></html>')
    const f = await granted({
      kind: 'file',
      filename: 'a.pdf',
      size: html.byteLength,
      type: 'application/pdf',
    })
    const asPdf = await put(f.files[0]?.url as string, f.ticket, html, {
      'content-type': 'application/pdf',
    })
    expect(asPdf.status).toBe(422)
    const p = await granted(imageDecl([[480, html]], { filename: 'x.png' }))
    expect((await put(p.files[0]?.url as string, p.ticket, html)).status).toBe(422)
  })

  it('refuses a type its name does not carry', async () => {
    // JPEG bytes for a WebP variant, a PDF as an image.
    const t = await granted(
      imageDecl([
        [480, jpeg()],
        [960, pdf()],
      ]),
    )
    expect((await put(t.files[0]?.url as string, t.ticket, jpeg())).status).toBe(422)
    expect((await put(t.files[1]?.url as string, t.ticket, pdf())).status).toBe(422)
    // A PDF under a name without its extension.
    const f = await granted({ kind: 'file', filename: 'x.html', size: 64, type: 'text/html' })
    expect(f.files[0]?.name).toBe('x')
    expect((await put(f.files[0]?.url as string, f.ticket, pdf())).status).toBe(422)
  })

  it('refuses another size', async () => {
    const bytes = webp(300)
    const t = await granted(imageDecl([[480, bytes]]))
    const url = t.files[0]?.url as string
    for (const length of ['299', '301', 'x']) {
      const res = await put(url, t.ticket, bytes, { 'content-length': length })
      expect(res.status).toBe(400)
      expect(res.body.error.message).toBe(
        'Content-Length must equal the size declared for this file (300 bytes)',
      )
    }
    // A body shorter or longer than its Content-Length: found in the head, or by the
    // fixed-length stream while the object is being written (which is then deleted).
    const big = webp(5000)
    const b = await granted(imageDecl([[480, big]]))
    const bigUrl = b.files[0]?.url as string
    // The local R2 simulator logs a lost connection when a streamed put breaks off, so the
    // short stream goes to a bucket that reads it first: the fixed-length stream fails that
    // read with the same error.
    const deleted: string[] = []
    const reading = {
      put: async (key: string, value: ReadableStream, opts: R2PutOptions) =>
        env.MEDIA.put(key, await new Response(value).arrayBuffer(), opts),
      delete: async (key: string) => {
        deleted.push(key)
        await env.MEDIA.delete(key)
      },
    }
    const bodies: [string, string, Uint8Array[], object][] = [
      ['short head', url, [bytes.slice(0, 200)], env],
      ['long head', url, [bytes, bytes.slice(0, 10)], env],
      [
        'short stream',
        bigUrl,
        [big.slice(0, 2000), big.slice(2000, 4000)],
        { ...env, MEDIA: reading },
      ],
      ['long stream', bigUrl, [big.slice(0, 2000), big.slice(2000), big.slice(0, 100)], env],
    ]
    for (const [label, target, chunks, bindings] of bodies) {
      const declared = target === url ? '300' : '5000'
      const headers = {
        'x-nilpress-ticket': target === url ? t.ticket : b.ticket,
        'content-length': declared,
      }
      const req = { method: 'PUT', body: chunked(chunks) as BodyInit, origin: false, headers }
      const res = await send(target, req, bindings)
      expect(res.status, label).toBe(400)
      expect(res.body.error.message, label).toBe(`The body must be exactly ${declared} bytes`)
      expect(res.body.error.code, label).toBe('bad_request')
    }
    expect(deleted).toEqual([`media/${b.id}/w480.webp`])
    expect(await env.MEDIA.head(`media/${t.id}/w480.webp`)).toBeNull()
    expect(await env.MEDIA.head(`media/${b.id}/w480.webp`)).toBeNull()
    expect((await put(bigUrl, b.ticket, big)).status).toBe(204)
  })

  it('refuses a bad ticket', async () => {
    const bytes = webp()
    const t = await granted(imageDecl([[480, bytes]]))
    const other = await granted(imageDecl([[480, bytes]]))
    const url = t.files[0]?.url as string
    const [body, sig] = t.ticket.split('.') as [string, string]
    const flip = (s: string) => `${s.startsWith('A') ? 'B' : 'A'}${s.slice(1)}`
    // The same MAC bytes spelled otherwise: the last character's two unused bits set.
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const last = B64.indexOf(sig.slice(-1))
    const respelled = `${sig.slice(0, -1)}${B64[last ^ 1]}`
    expect(b64urlDecode(respelled)).toEqual(b64urlDecode(sig))
    const { secret } = await batchWithSiteSecret(env.DB, [])
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)))
    const formScope = await signTicket(secret, { ...payload, scope: 'form:contact' })
    const cases: [string, string, string][] = [
      ['tampered payload', url, `${flip(body)}.${sig}`],
      ['tampered signature', url, `${body}.${flip(sig)}`],
      ['respelled signature', url, `${body}.${respelled}`],
      ['no signature', url, body],
      ['another id', other.files[0]?.url as string, t.ticket],
      ['another file', `/api/v1/media/uploads/${t.id}/w960.webp`, t.ticket],
      ['a form scope', url, formScope],
    ]
    for (const [label, target, ticket] of cases) {
      const res = await put(target, ticket, bytes)
      expect(res.status, label).toBe(403)
      expect(res.body.error.code, label).toBe('forbidden')
    }
    expect((await complete(t.id, formScope)).status).toBe(403)
    expect((await complete(other.id, t.ticket)).status).toBe(403)
    skew = 16 * 60_000
    const expired = await put(url, t.ticket, bytes)
    expect(expired.status).toBe(403)
    expect((await complete(t.id, t.ticket)).status).toBe(403)
    skew = 0
    expect(await env.MEDIA.head(`media/${t.id}/w480.webp`)).toBeNull()
    expect((await put(url, t.ticket, bytes)).status).toBe(204)
  })

  it('complete needs every file', async () => {
    const t = await granted(
      imageDecl([
        [480, webp()],
        [960, webp()],
      ]),
    )
    expect((await put(t.files[0]?.url as string, t.ticket, webp())).status).toBe(204)
    const res = await complete(t.id, t.ticket)
    expect(res.status).toBe(409)
    expect(res.body.error).toMatchObject({
      code: 'conflict',
      details: [{ path: 'w960.webp', code: 'missing' }],
    })
    expect(await pendingRows()).toEqual([{ id: t.id }])
    expect((await put(t.files[1]?.url as string, t.ticket, webp())).status).toBe(204)
    expect((await complete(t.id, t.ticket)).status).toBe(201)
  })

  it('names a stored file of the wrong size or type', async () => {
    const t = await granted(
      imageDecl([
        [480, webp()],
        [960, webp()],
      ]),
    )
    // Written behind the API's back: another size, and no recorded type.
    await env.MEDIA.put(`media/${t.id}/w480.webp`, webp(10), {
      customMetadata: { type: 'image/webp' },
    })
    await env.MEDIA.put(`media/${t.id}/w960.webp`, webp())
    const res = await complete(t.id, t.ticket)
    expect(res.status).toBe(409)
    expect(res.body.error.details).toEqual([
      { path: 'w480.webp', code: 'size' },
      { path: 'w960.webp', code: 'type' },
    ])
  })

  it('closes an upload once complete, and only its author completes it', async () => {
    await users().create({
      email: 'editor@example.test',
      credential: CREDENTIAL,
      roles: ['editor'],
    })
    const editor = await login('editor@example.test')
    const t = await granted(imageDecl([[480, webp()]]))
    const url = t.files[0]?.url as string
    // A PUT with a session cookie is authorised by its ticket alone.
    expect((await put(url, t.ticket, webp(), {}, editor)).status).toBe(204)
    const stranger = await complete(t.id, t.ticket, editor)
    expect(stranger.status).toBe(403)
    expect((await complete(t.id, t.ticket)).status).toBe(201)
    const again = await put(url, t.ticket, webp())
    expect(again.status).toBe(409)
    expect((await complete(t.id, t.ticket)).status).toBe(409)
  })

  it('sweeps expired uploads', async () => {
    const t = await granted(
      imageDecl([
        [480, webp()],
        [960, webp()],
      ]),
    )
    for (const f of t.files) await put(f.url, t.ticket, webp())
    const fresh = await granted(imageDecl([[480, webp()]]))
    const store = new MediaStore(env.DB, env.MEDIA, cfg, now)
    expect(await store.sweepExpired(now(), 10)).toEqual({ removed: 0, more: false })
    // Swept only once its ticket has expired, and before the one that expires later.
    const later = new Date(Date.now() + 15 * 60_000 + 1000).toISOString()
    expect(await store.sweepExpired(later, 1)).toEqual({ removed: 1, more: true })
    for (const w of [480, 960]) expect(await env.MEDIA.head(`media/${t.id}/w${w}.webp`)).toBeNull()
    expect(await pendingRows()).toEqual([{ id: fresh.id }])
    expect(await store.sweepExpired(later, 10)).toEqual({ removed: 1, more: false })
    expect(await pendingRows()).toEqual([])
    await expect(store.sweepExpired(later, 0)).rejects.toThrow(RangeError)
  })

  it('needs Content-Length and never reads a body it refuses', async () => {
    const t = await granted(imageDecl([[480, webp()]]))
    let pulled = false
    const body = new ReadableStream(
      {
        pull() {
          pulled = true
          throw new Error('the body must not be read')
        },
      },
      { highWaterMark: 0 },
    )
    const res = await put(t.files[0]?.url as string, t.ticket, body)
    expect(res.status).toBe(400)
    expect(pulled).toBe(false)
  })
})

describe('serving', () => {
  it('serves a variant with ETag, 304 and ranges', async () => {
    const id = (await uploadImage([[960, webp(2000)]])).body.id
    const got = await send(`/media/${id}/w960.webp`)
    expect(got.status).toBe(200)
    expect(got.bytes.length).toBe(2000)
    expect(got.headers.get('cache-control')).toContain('immutable')
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')
    expect(got.headers.get('content-type')).toBe('image/webp')
    const etag = got.headers.get('etag') as string
    expect(etag).toBeTruthy()

    const again = await send(`/media/${id}/w960.webp`, { headers: { 'if-none-match': etag } })
    expect(again.status).toBe(304)
    const part = await send(`/media/${id}/w960.webp`, { headers: { range: 'bytes=0-9' } })
    expect(part.status).toBe(206)
    expect(part.bytes.length).toBe(10)
    expect([...part.bytes]).toEqual([...webp(2000).slice(0, 10)])

    const head = await send(`/media/${id}/w960.webp`, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.bytes.length).toBe(0)
    expect(head.headers.get('etag')).toBeTruthy()
  })

  it('answers 304 and 206 on a cache miss too', async () => {
    const id = (await uploadImage([[480, webp(300)]])).body.id
    const etag = (await env.MEDIA.head(`media/${id}/w480.webp`))?.httpEtag as string
    const conditional = await send(`/media/${id}/w480.webp`, { headers: { 'if-none-match': etag } })
    expect(conditional.status).toBe(304)
    const part = await send(`/media/${id}/w480.webp`, { headers: { range: 'bytes=5-14' } })
    expect(part.status).toBe(206)
    expect(part.bytes.length).toBe(10)
    expect(part.headers.get('content-range')).toBe('bytes 5-14/300')
    const suffix = await send(`/media/${id}/w480.webp`, { headers: { range: 'bytes=-10' } })
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('content-range')).toBe('bytes 290-299/300')
    expect(await cache.match(`${SITE}/media/${id}/w480.webp`)).toBeUndefined()
    // A malformed range is ignored: the whole object, which is then cached.
    const whole = await send(`/media/${id}/w480.webp`, { headers: { range: 'bytes=abc' } })
    expect(whole.status).toBe(200)
    expect(whole.bytes.length).toBe(300)
    expect(whole.headers.get('content-range')).toBeNull()
    const cached = await cache.match(`${SITE}/media/${id}/w480.webp`)
    expect(cached?.headers.get('etag')).toBe(etag)
    expect(cached?.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('stores served objects for the short TTL without a purge client, serving them immutable', async () => {
    const id = (await uploadImage([[480, webp(300)]])).body.id
    const first = await send(`/media/${id}/w480.webp`)
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toBe(IMMUTABLE)
    const stored = await cache.match(`${SITE}/media/${id}/w480.webp`)
    expect(stored?.headers.get('cache-control')).toBe('public, s-maxage=60')
    const hit = await send(`/media/${id}/w480.webp`)
    expect(hit.status).toBe(200)
    expect(hit.bytes.length).toBe(300)
    expect(hit.headers.get('cache-control')).toBe(IMMUTABLE)
    const conditional = await send(`/media/${id}/w480.webp`, {
      headers: { 'if-none-match': first.headers.get('etag') as string },
    })
    expect(conditional.status).toBe(304)
    expect(conditional.headers.get('cache-control')).toBe(IMMUTABLE)
  })

  it('stores served objects for the configured max age with a purge client', async () => {
    app = createApp(input, { now, cache, purgeClient: { purgeTags: async () => ({ ok: true }) } })
    const id = (await uploadImage([[480, webp(300)]])).body.id
    const first = await send(`/media/${id}/w480.webp`)
    expect(first.headers.get('cache-control')).toBe(IMMUTABLE)
    const stored = await cache.match(`${SITE}/media/${id}/w480.webp`)
    expect(stored?.headers.get('cache-control')).toBe(`public, s-maxage=${cfg.cache.maxAgeSeconds}`)
    expect((await send(`/media/${id}/w480.webp`)).headers.get('cache-control')).toBe(IMMUTABLE)
  })

  it('answers the whole object when the bucket throws on a range', async () => {
    const id = (await uploadImage([[480, webp(300)]])).body.id
    const ranged: unknown[] = []
    const bucket = {
      get: (key: string, options?: R2GetOptions) => {
        const range = options?.range
        if (range instanceof Headers ? range.has('range') : range !== undefined) {
          ranged.push(range)
          throw new Error('InvalidRange')
        }
        return env.MEDIA.get(key, options)
      },
    }
    const res = await send(
      `/media/${id}/w480.webp`,
      { headers: { range: 'bytes=0-1,5-9' } },
      { ...env, MEDIA: bucket },
    )
    expect(ranged).toHaveLength(1)
    expect(res.status).toBe(200)
    expect(res.bytes.length).toBe(300)
    expect(res.headers.get('content-range')).toBeNull()
  })

  it('accepts an image whose name is too long to store whole: the stem is cut, not .webp', async () => {
    const filename = `${'a'.repeat(196)}.webp`
    const res = await uploadImage([[480, webp()]], { filename })
    expect(res.body.mime).toBe('image/webp')
    expect(res.body.filename).toBe(`${'a'.repeat(195)}.webp`)
  })

  it('stores a JPEG variant as w<width>.jpg with image/jpeg', async () => {
    const res = await uploadImage([[480, jpeg(100)]], { filename: 'photo.jpeg' })
    const key = `media/${res.body.id}/w480.jpg`
    expect((await env.MEDIA.head(key))?.httpMetadata?.contentType).toBe('image/jpeg')
    expect(res.body.mime).toBe('image/jpeg')
    expect(res.body.filename).toBe('photo.jpeg')
  })

  it('serves only media/<id>/<file> keys and 404s anything else', async () => {
    await env.MEDIA.put('forms/x/y.jpg', jpeg())
    await env.MEDIA.put('media/x/y.jpg', jpeg())
    const id = (await uploadImage([[480, webp()]])).body.id
    for (const path of [
      '/media/forms/x/y.jpg',
      '/media/x/y.jpg',
      `/media/${id}/..%2Fx`,
      '/media/%2e%2e/x',
      `/media/${id}/w999.webp`,
      `/media/${id}/W480.webp`,
    ]) {
      expect((await send(path)).status, path).toBe(404)
    }
  })
})

describe('ticket requests', () => {
  it('validates what it declares', async () => {
    const cases: [string, unknown][] = [
      [
        'five variants',
        imageDecl([
          [100, webp()],
          [200, webp()],
          [300, webp()],
          [400, webp()],
          [500, webp()],
        ]),
      ],
      ['width 8', imageDecl([[8, webp()]])],
      ['width mismatch', { ...imageDecl([[480, webp()]]), width: 960 }],
      [
        'a repeated width',
        imageDecl([
          [480, webp()],
          [480, webp()],
        ]),
      ],
      ['no variants', { ...imageDecl([[480, webp()]]), variants: [] }],
      ['variants not a list', { ...imageDecl([[480, webp()]]), variants: 'x' }],
      ['an empty variant', imageDecl([[480, new Uint8Array(0)]])],
      ['no height', { ...imageDecl([[480, webp()]]), height: undefined }],
      ['unknown alt locale', imageDecl([[480, webp()]], { alt: { fr: 'x' } })],
      ['no image extension', imageDecl([[480, webp()]], { filename: 'photo.svg' })],
      ['bad kind', { kind: 'video' }],
      ['an empty file', { kind: 'file', filename: 'a.pdf', size: 0 }],
      ['a file type that is not text', { kind: 'file', filename: 'a.pdf', size: 1, type: 3 }],
    ]
    for (const [label, body] of cases) {
      const res = await ticketReq(body)
      expect(res.status, label).toBe(422)
      expect(res.body.error.code, label).toBe('validation_failed')
    }
    const typeOnly = await ticketReq(imageDecl([[480, webp()]], { filename: 'photo.bmp' }))
    expect(typeOnly.body.error.details).toEqual([{ path: 'filename', code: 'type' }])
    expect(await pendingRows()).toEqual([])
  })

  it('refuses a file over 10 MB with 413', async () => {
    const big = 10 * 1024 * 1024 + 1
    const image = await ticketReq({
      ...imageDecl([[480, webp()]]),
      variants: [{ width: 480, size: big }],
    })
    expect(image.status).toBe(413)
    expect(image.body.error.code).toBe('payload_too_large')
    const file = await ticketReq({ kind: 'file', filename: 'a.pdf', size: big })
    expect(file.status).toBe(413)
    const max = await ticketReq({ kind: 'file', filename: 'a.pdf', size: big - 1 })
    expect(max.status).toBe(201)
  })
})

describe('file uploads', () => {
  it('stores a PDF under a safe name and serves it as an attachment', async () => {
    const res = await uploadFile('../../Báo giá "Q4".pdf', pdf(300), 'application/pdf')
    const id = res.body.id
    expect(res.body).toMatchObject({
      kind: 'file',
      mime: 'application/pdf',
      filename: '../../Báo giá "Q4".pdf',
      size: 300,
      width: null,
      height: null,
      url: `/media/${id}/bao-gia-q4.pdf`,
      variants: [],
    })
    const head = await env.MEDIA.head(`media/${id}/bao-gia-q4.pdf`)
    expect(head?.httpMetadata?.contentType).toBe('application/pdf')
    const got = await send(`/media/${id}/bao-gia-q4.pdf`)
    expect(got.status).toBe(200)
    expect(got.headers.get('content-disposition')).toMatch(
      /^attachment; filename="bao-gia-q4\.pdf"; filename\*=UTF-8''B%C3%A1o%20gi%C3%A1%20%22Q4%22\.pdf$/,
    )
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('rejects types outside fileTypes and unknown bytes of a disallowed type', async () => {
    const cases: [string, Uint8Array, string][] = [
      ['a.jpg', jpeg(), 'image/jpeg'],
      ['a.txt', bytesOf('plain text'), 'text/plain'],
      ['a.bin', bytesOf('plain text'), ''],
    ]
    for (const [name, bytes, type] of cases) {
      const t = await granted({ kind: 'file', filename: name, size: bytes.byteLength, type })
      const res = await put(t.files[0]?.url as string, t.ticket, bytes, { 'content-type': type })
      expect(res.status, name).toBe(422)
    }
  })

  it('names the download by the declared type, which the bytes must match', async () => {
    for (const [name, file, star] of [
      ['x.html', 'x.pdf', 'x.pdf'],
      ['Quote', 'quote.pdf', 'Quote.pdf'],
    ]) {
      const res = await uploadFile(name as string, pdf(), 'application/pdf')
      const id = res.body.id
      expect(res.body.url).toBe(`/media/${id}/${file}`)
      const got = await send(`/media/${id}/${file}`)
      expect(got.headers.get('content-disposition')).toBe(
        `attachment; filename="${file}"; filename*=UTF-8''${star}`,
      )
    }
  })

  it('never keeps a dangerous original extension for unrecognised bytes', async () => {
    const custom = defineConfig({
      ...input,
      media: { fileTypes: ['application/pdf', 'text/csv', 'application/x-custom'] },
    })
    app = createApp(custom, { now, cache: await caches.open(`test-media-${++cacheCount}`) })
    for (const [type, file] of [
      ['text/csv', 'evil.csv'],
      ['application/x-custom', 'evil'],
    ]) {
      const res = await uploadFile('evil.html', bytesOf('a,b\n1,2\n'), type as string)
      const id = res.body.id
      expect(res.body.url).toBe(`/media/${id}/${file}`)
      expect(res.body.mime).toBe(type)
      const got = await send(`/media/${id}/${file}`)
      expect(got.status).toBe(200)
      const header = got.headers.get('content-disposition') as string
      expect(header).toBe(`attachment; filename="${file}"; filename*=UTF-8''${file}`)
      expect(header).not.toContain('html')
    }
  })

  it('accepts unknown bytes when the declared type is in fileTypes', async () => {
    const custom = defineConfig({
      ...input,
      media: { fileTypes: ['application/pdf', 'text/csv'] },
    })
    app = createApp(custom, { now, cache: await caches.open(`test-media-${++cacheCount}`) })
    const res = await uploadFile('Data.CSV', bytesOf('a,b\n1,2\n'), 'text/csv; charset=utf-8')
    expect(res.body.mime).toBe('text/csv')
    expect(res.body.url).toBe(`/media/${res.body.id}/data.csv`)
  })
})

describe('media references', () => {
  it('builds MediaRefs with and without a media domain', async () => {
    const res = await uploadImage([
      [480, webp()],
      [960, webp()],
    ])
    const id = res.body.id
    const rec = await new MediaStore(env.DB, env.MEDIA, cfg, now).get(id)
    if (rec === null) throw new Error('missing record')
    const withDomain = resolveConfig({
      ...testConfig,
      media: { publicBaseUrl: 'https://media.example.test' },
    })
    expect(toMediaRef(rec, 'en', withDomain).url).toBe(
      `https://media.example.test/media/${id}/w960.webp`,
    )
    const ref = toMediaRef(rec, 'en', cfg)
    expect(ref).toEqual({
      url: `/media/${id}/w960.webp`,
      width: 960,
      height: 480,
      alt: null,
      variants: [
        { width: 480, url: `/media/${id}/w480.webp` },
        { width: 960, url: `/media/${id}/w960.webp` },
      ],
    })
    expect(toMediaItem(rec, cfg).url).toBe(`/media/${id}/w960.webp`)
  })
})

describe('media API', () => {
  async function uploadPdf(name: string): Promise<string> {
    return (await uploadFile(name, pdf(), 'application/pdf')).body.id
  }

  it('updates alt and filename; alt keys must be available locales', async () => {
    const id = (await uploadImage([[480, webp()]], { alt: { en: 'old' } })).body.id
    const patched = await send(`/api/v1/media/${id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      json: { alt: { en: 'A', vi: 'B' }, filename: 'Cat\u0007 photo.webp' },
    })
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ alt: { en: 'A', vi: 'B' }, filename: 'Cat photo.webp' })
    const rec = await new MediaStore(env.DB, env.MEDIA, cfg, now).get(id)
    if (rec === null) throw new Error('missing record')
    expect(toMediaRef(rec, 'vi', cfg).alt).toBe('B')
    const bad = await send(`/api/v1/media/${id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      json: { alt: { fr: 'x' } },
    })
    expect(bad.status).toBe(422)
    const missing = await send('/api/v1/media/zzzzzzzzzzzz', {
      method: 'PATCH',
      cookie: ownerCookie,
      json: { alt: { en: 'x' } },
    })
    expect(missing.status).toBe(404)
  })

  it('answers 200 and records the update when reading the purge tags fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const id = (await uploadImage([[480, webp()]])).body.id
    // The update itself only touches np_media; the purge tag read then fails.
    await env.DB.exec('DROP TABLE np_media_usage')
    const patched = await send(`/api/v1/media/${id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      json: { alt: { en: 'New' } },
    })
    expect(patched.status).toBe(200)
    expect(patched.body.alt).toEqual({ en: 'New' })
    expect(errors).toHaveBeenCalledTimes(1)
    const actions = await env.DB.prepare(
      "SELECT action FROM np_audit_log WHERE target_type = 'media' AND target_id = ? ORDER BY at",
    )
      .bind(id)
      .all<{ action: string }>()
    expect(actions.results.map((r) => r.action)).toEqual(['media.uploaded', 'media.updated'])
  })

  it('falls back to the default locale alt, then null', async () => {
    const res = await uploadImage([[480, webp()]], { alt: { en: 'Hello' } })
    const rec = await new MediaStore(env.DB, env.MEDIA, cfg, now).get(res.body.id)
    if (rec === null) throw new Error('missing record')
    expect(toMediaRef(rec, 'vi', cfg).alt).toBe('Hello')
    expect(toMediaRef({ ...rec, alt: {} }, 'vi', cfg).alt).toBeNull()
  })

  it('searches folded text, filters by kind and returns ids in the given order', async () => {
    const pdfId = await uploadPdf('Báo giá Q4.pdf')
    const img = await uploadImage([[480, webp()]], { alt: { vi: 'Mèo con' } })
    const found = await send('/api/v1/media?q=bao%20gia', { cookie: ownerCookie })
    expect(found.status).toBe(200)
    expect(found.body.items.map((i: { id: string }) => i.id)).toEqual([pdfId])
    const byAlt = await send('/api/v1/media?q=MEO', { cookie: ownerCookie })
    expect(byAlt.body.items.map((i: { id: string }) => i.id)).toEqual([img.body.id])
    const images = await send('/api/v1/media?kind=image', { cookie: ownerCookie })
    expect(images.body.items.map((i: { id: string }) => i.id)).toEqual([img.body.id])
    const ordered = await send(`/api/v1/media?ids=${img.body.id},zzzzzzzzzzzz,${pdfId}&kind=file`, {
      cookie: ownerCookie,
    })
    expect(ordered.body.items.map((i: { id: string }) => i.id)).toEqual([img.body.id, pdfId])
    expect(ordered.body.next).toBeNull()
    const reversed = await send(`/api/v1/media?ids=${pdfId},${img.body.id}`, {
      cookie: ownerCookie,
    })
    expect(reversed.body.items.map((i: { id: string }) => i.id)).toEqual([pdfId, img.body.id])
    const tooMany = Array.from({ length: 101 }, (_, i) => `id${i}`).join(',')
    expect((await send(`/api/v1/media?ids=${tooMany}`, { cookie: ownerCookie })).status).toBe(400)
    expect((await send('/api/v1/media?kind=video', { cookie: ownerCookie })).status).toBe(400)
    expect((await send('/api/v1/media?limit=0', { cookie: ownerCookie })).status).toBe(400)
  })

  it('pages without overlap when created_at is identical', async () => {
    const store = new MediaStore(env.DB, env.MEDIA, cfg, () => '2026-01-01T00:00:00.000Z')
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const rec = await store.upload(
        { kind: 'file', filename: `f${i}.pdf`, bytes: pdf(), declaredType: 'application/pdf' },
        owner,
      )
      ids.push(rec.id)
    }
    const seen: string[] = []
    let before: string | undefined
    for (let page = 0; page < 3; page++) {
      const res = await store.list({ limit: 2, ...(before === undefined ? {} : { before }) })
      seen.push(...res.items.map((r) => r.id))
      if (res.next === null) break
      before = res.next
    }
    expect(seen).toHaveLength(5)
    expect(new Set(seen)).toEqual(new Set(ids))
    expect(seen).toEqual([...ids].sort().reverse())
  })

  it('gets one item with its usage and deletes it, refusing while in use unless forced', async () => {
    const id = await uploadPdf('a.pdf')
    const got = await send(`/api/v1/media/${id}`, { cookie: ownerCookie })
    expect(got.status).toBe(200)
    expect(got.body).toMatchObject({ id, usage: [] })
    await env.DB.prepare(
      "INSERT INTO np_media_usage (media_id, collection, entry_id) VALUES (?, 'projects', 'e1')",
    )
      .bind(id)
      .run()
    const blocked = await send(`/api/v1/media/${id}`, { method: 'DELETE', cookie: ownerCookie })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.details.usage).toEqual([{ collection: 'projects', entryId: 'e1' }])
    const forced = await send(`/api/v1/media/${id}?force=1`, {
      method: 'DELETE',
      cookie: ownerCookie,
    })
    expect(forced.status).toBe(204)
    expect(await env.MEDIA.head(`media/${id}/a.pdf`)).toBeNull()
    const usage = await env.DB.prepare('SELECT * FROM np_media_usage WHERE media_id = ?')
      .bind(id)
      .all()
    expect(usage.results).toHaveLength(0)
    expect((await send(`/api/v1/media/${id}`, { cookie: ownerCookie })).status).toBe(404)
    const actions = await env.DB.prepare(
      "SELECT action, summary FROM np_audit_log WHERE target_type = 'media' AND target_id = ? ORDER BY at",
    )
      .bind(id)
      .all<{ action: string; summary: string }>()
    expect(actions.results.map((r) => r.action)).toEqual(['media.uploaded', 'media.deleted'])
    expect(JSON.parse(actions.results[1]?.summary as string)).toEqual({ force: true })
  })

  it('never deletes an item in use without force, even when the usage appears after a check', async () => {
    const id = await uploadPdf('b.pdf')
    const store = new MediaStore(env.DB, env.MEDIA, cfg, now)
    await env.DB.prepare(
      "INSERT INTO np_media_usage (media_id, collection, entry_id) VALUES (?, 'projects', 'e2')",
    )
      .bind(id)
      .run()
    // A usage check that ran before the row above was inserted.
    vi.spyOn(store, 'usage').mockResolvedValueOnce([])
    await expect(store.delete(id, { force: false })).rejects.toMatchObject({ code: 'conflict' })
    expect(await store.get(id)).not.toBeNull()
    expect(await env.MEDIA.head(`media/${id}/b.pdf`)).not.toBeNull()
    const usage = await env.DB.prepare('SELECT entry_id FROM np_media_usage WHERE media_id = ?')
      .bind(id)
      .all()
    expect(usage.results).toEqual([{ entry_id: 'e2' }])
  })

  it('keeps the pending upload when the insert fails, so that it can be completed again', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const t = await granted(imageDecl([[480, webp()]]))
    await put(t.files[0]?.url as string, t.ticket, webp())
    await env.DB.exec('DROP TABLE np_media')
    const res = await complete(t.id, t.ticket)
    // A missing table reads as a database behind the config.
    expect(res.status).toBe(503)
    expect(await pendingRows()).toEqual([{ id: t.id }])
    expect(await env.MEDIA.head(`media/${t.id}/w480.webp`)).not.toBeNull()
    expect(errors).toHaveBeenCalled()
  })
})

describe('permissions and bindings', () => {
  it('needs a signed-in user with media.upload; the viewer may read', async () => {
    const body = imageDecl([[480, webp()]])
    expect((await ticketReq(body, null)).status).toBe(401)
    const noOrigin = await send('/api/v1/media/uploads', {
      method: 'POST',
      cookie: ownerCookie,
      json: body,
      origin: false,
    })
    expect(noOrigin.status).toBe(403)
    expect(noOrigin.body.error.code).toBe('csrf_failed')
    await users().create({
      email: 'viewer@example.test',
      credential: CREDENTIAL,
      roles: ['viewer'],
    })
    const viewer = await login('viewer@example.test')
    const denied = await ticketReq(body, viewer)
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('forbidden')
    const t = await granted(body)
    expect((await complete(t.id, t.ticket, null)).status).toBe(401)
    expect((await complete(t.id, t.ticket, viewer)).status).toBe(403)
    expect((await send('/api/v1/media', { cookie: viewer })).status).toBe(200)
    expect((await send('/api/v1/media')).status).toBe(401)
    const del = await send('/api/v1/media/zzzzzzzzzzzz', { method: 'DELETE', cookie: viewer })
    expect(del.status).toBe(403)
  })

  it('answers 500 with one console.error naming MEDIA when the binding is missing', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await send('/media/abcdefghijkl/w480.webp', {}, { ...env, MEDIA: undefined })
    expect(res.status).toBe(500)
    expect(res.body.error.code).toBe('internal')
    expect(errors).toHaveBeenCalledTimes(1)
    expect(String(errors.mock.calls[0]?.[0])).toContain('MEDIA')
  })
})
