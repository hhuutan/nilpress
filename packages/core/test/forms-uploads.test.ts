import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { resetSiteSecretCache } from '../src/auth/site-secret'
import type { verifyTurnstile } from '../src/auth/turnstile'
import { defineConfig } from '../src/content/define'
import { resolveConfig } from '../src/content/resolve'
import { sweepExpiredFormUploads } from '../src/forms/attachments'
import { attachments, defineForm, phone } from '../src/forms/define'
import type { TicketFile, TicketPayload } from '../src/media/tickets'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'
const MB = 1024 * 1024
const enc = new TextEncoder()
const FILES_NEED_JS =
  'Files can only be sent with JavaScript turned on. Send the form without them, or turn ' +
  'JavaScript on and try again.'

const quote = defineForm('quote-request', {
  fields: {
    phone: phone({ required: true, label: 'Phone' }),
    photos: attachments({ max: 3, label: 'Photos' }),
  },
  turnstile: true,
  statuses: { new: 'New', done: 'Done' },
})
const survey = defineForm('roof-survey', {
  fields: { photos: attachments({ max: 2 }) },
  statuses: { new: 'New' },
})

const input = defineConfig({ ...testConfig, forms: [quote, survey] })
const cfg = resolveConfig(input)
const now = () => new Date().toISOString()
const turnstile = vi.fn<typeof verifyTurnstile>()

let principal: Principal = ANONYMOUS
let app: ReturnType<typeof createApp>

async function clearBucket(bucket: R2Bucket): Promise<void> {
  const { objects } = await bucket.list()
  if (objects.length > 0) await bucket.delete(objects.map((o) => o.key))
}
const keysIn = async (prefix?: string): Promise<string[]> =>
  (await env.FORM_FILES.list(prefix === undefined ? {} : { prefix })).objects.map((o) => o.key)

beforeEach(async () => {
  principal = ANONYMOUS
  turnstile.mockReset()
  app = createApp(input, {
    now,
    resolvePrincipal: async () => principal,
    verifyTurnstile: turnstile,
  })
  await resetContent(env.DB, cfg)
  await clearBucket(env.FORM_FILES)
})

afterEach(() => vi.restoreAllMocks())

// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any; text: string; headers: Headers; bytes: Uint8Array }

async function send(path: string, init: RequestInit, bindings: object = env): Promise<Res> {
  const ctx = createExecutionContext()
  const res = await app.request(`${SITE}${path}`, init, bindings, ctx)
  const bytes = new Uint8Array(await res.arrayBuffer())
  await waitOnExecutionContext(ctx)
  const text = new TextDecoder().decode(bytes)
  const isJson = res.headers.get('content-type')?.startsWith('application/json') ?? false
  return {
    status: res.status,
    body: isJson && text !== '' ? JSON.parse(text) : text,
    text,
    headers: res.headers,
    bytes,
  }
}

type Opts = { ip?: string; bindings?: object }

function postJson(path: string, body: unknown, opts: Opts = {}): Promise<Res> {
  const payload = JSON.stringify(body)
  return send(
    path,
    {
      method: 'POST',
      body: payload,
      headers: {
        origin: SITE,
        'content-type': 'application/json',
        'content-length': String(enc.encode(payload).byteLength),
        'cf-connecting-ip': opts.ip ?? '203.0.113.1',
      },
    },
    opts.bindings,
  )
}

type Declared = { field: string; filename: string; size: number }
type Ticket = {
  ticket: string
  submissionId: string
  files: { field: string; n: number; url: string }[]
}

const askTicket = (form: string, files: Declared[], extra: object = {}, opts: Opts = {}) =>
  postJson(`/forms/${form}/uploads`, { files, ...extra }, opts)

function put(url: string, ticket: string | null, bytes: Uint8Array, bindings?: object) {
  return send(
    url,
    {
      method: 'PUT',
      body: bytes as BodyInit,
      headers: {
        ...(ticket === null ? {} : { 'x-nilpress-ticket': ticket }),
        'content-length': String(bytes.byteLength),
      },
    },
    bindings,
  )
}

/** A ticket for `files`, each PUT: the ticket. */
async function upload(form: string, files: [string, Uint8Array][]): Promise<Ticket> {
  const res = await askTicket(
    form,
    files.map(([filename, bytes]) => ({ field: 'photos', filename, size: bytes.byteLength })),
  )
  expect(res.status).toBe(201)
  const t = res.body as Ticket
  for (const [i, [, bytes]] of files.entries()) {
    const sent = await put(t.files[i]?.url as string, t.ticket, bytes)
    expect(sent.status).toBe(204)
  }
  return t
}

function filled(head: number[], size: number): Uint8Array {
  const out = new Uint8Array(size)
  out.set(head)
  for (let i = head.length; i < size; i++) out[i] = (i * 7) % 251
  return out
}
const jpeg = (size = 2048) => filled([0xff, 0xd8, 0xff, 0xe0], size)
const png = (size = 2048) => filled([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], size)

const rows = async () =>
  (
    await env.DB.prepare('SELECT * FROM f_quote_request ORDER BY created_at, id').all<
      Record<string, unknown>
    >()
  ).results
const pendingRows = async () =>
  (await env.DB.prepare('SELECT * FROM np_form_uploads_pending').all()).results

describe('form attachments as ticketed uploads', () => {
  it('submits with two photos', async () => {
    const a = jpeg(5000)
    const b = png(3000)
    const ticket = await askTicket('quote-request', [
      { field: 'photos', filename: 'Site photo.JPG', size: a.byteLength },
      // Named .jpg, but a PNG: the sniffed type is what counts.
      { field: 'photos', filename: 'roof.jpg', size: b.byteLength },
    ])
    expect(ticket.status).toBe(201)
    expect(ticket.headers.get('cache-control')).toBe('no-store')
    const t = ticket.body as Ticket
    const id = t.submissionId
    expect(id).toMatch(/^[0-9a-z]{12}$/)
    expect(t.files).toEqual([
      { field: 'photos', n: 1, url: `/forms/quote-request/uploads/${id}/1` },
      { field: 'photos', n: 2, url: `/forms/quote-request/uploads/${id}/2` },
    ])
    expect(await pendingRows()).toHaveLength(1)

    const first = await put(t.files[0]?.url as string, t.ticket, a)
    expect(first.status).toBe(204)
    expect(first.headers.get('x-nilpress-type')).toBe('image/jpeg')
    const second = await put(t.files[1]?.url as string, t.ticket, b)
    expect(second.headers.get('x-nilpress-type')).toBe('image/png')

    const res = await postJson('/forms/quote-request', {
      phone: '0912.345.678',
      _attachments: t.ticket,
    })
    expect(res.status).toBe(201)
    expect(res.body).toEqual({ id, redirect: null })
    const [row] = await rows()
    expect(JSON.parse(String(row?.photos))).toEqual([
      {
        n: 1,
        key: `forms/quote-request/${id}/1-site-photo.jpg`,
        mime: 'image/jpeg',
        size: a.byteLength,
        filename: 'Site photo.JPG',
      },
      {
        n: 2,
        key: `forms/quote-request/${id}/2-roof.jpg`,
        mime: 'image/png',
        size: b.byteLength,
        filename: 'roof.jpg',
      },
    ])
    expect(await pendingRows()).toHaveLength(0)

    principal = { kind: 'user', id: 'u1', permissions: new Set(['forms.quote-request.read']) }
    const base = `/api/v1/forms/quote-request/submissions/${id}/files/photos`
    const served = await send(`${base}/2`, {})
    expect(served.status).toBe(200)
    expect(served.headers.get('content-type')).toBe('image/png')
    expect(served.bytes).toEqual(b)
    expect((await send(`${base}/1`, {})).bytes).toEqual(a)
  })

  it('a ticket works once', async () => {
    const t = await upload('quote-request', [['a.jpg', jpeg()]])
    const body = { phone: '0912.345.678', _attachments: t.ticket }
    expect((await postJson('/forms/quote-request', body)).status).toBe(201)
    const again = await postJson('/forms/quote-request', body)
    expect(again.status).toBe(403)
    expect(again.body.error.code).toBe('forbidden')
    expect(await rows()).toHaveLength(1)
    // Nor can its files be replaced once the submission is stored.
    expect((await put(t.files[0]?.url as string, t.ticket, jpeg())).status).toBe(403)
  })

  it('a ticket for another form → 403', async () => {
    const t = await upload('roof-survey', [['a.jpg', jpeg()]])
    const res = await postJson('/forms/quote-request', {
      phone: '0912.345.678',
      _attachments: t.ticket,
    })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('forbidden')
    const elsewhere = `/forms/quote-request/uploads/${t.submissionId}/1`
    expect((await put(elsewhere, t.ticket, jpeg())).status).toBe(403)
    expect(await rows()).toHaveLength(0)
    // A forged or tampered ticket is no ticket either.
    const [body, sig] = t.ticket.split('.')
    const forged = `${body}.${(sig as string).replace(/^./, (c) => (c === 'A' ? 'B' : 'A'))}`
    const tampered = await postJson('/forms/roof-survey', { _attachments: forged })
    expect(tampered.status).toBe(403)
  })

  it('sweeps abandoned uploads', async () => {
    const t = await upload('quote-request', [['a.jpg', jpeg()]])
    await env.FORM_FILES.put('forms/quote-request/other/1-kept.jpg', jpeg())
    const later = new Date(Date.now() + 16 * 60_000).toISOString()
    expect(await sweepExpiredFormUploads(env.DB, env.FORM_FILES, now(), 10)).toEqual({
      removed: 0,
      more: false,
    })
    expect(await sweepExpiredFormUploads(env.DB, env.FORM_FILES, later, 10)).toEqual({
      removed: 1,
      more: false,
    })
    expect(await keysIn(`forms/quote-request/${t.submissionId}/`)).toEqual([])
    expect(await keysIn()).toEqual(['forms/quote-request/other/1-kept.jpg'])
    expect(await pendingRows()).toHaveLength(0)
    await expect(sweepExpiredFormUploads(env.DB, env.FORM_FILES, later, 0)).rejects.toThrow(
      RangeError,
    )
  })

  it('too many files or too large → 422', async () => {
    const file = { field: 'photos', filename: 'a.jpg', size: 1000 }
    const many = await askTicket('quote-request', [file, file, file, file])
    expect(many.status).toBe(422)
    expect(many.body.error.details).toEqual([{ path: 'photos', code: 'too_many' }])
    const big = await askTicket('quote-request', [{ ...file, size: 5 * MB + 1 }])
    expect(big.status).toBe(422)
    expect(big.body.error.details).toEqual([{ path: 'photos', code: 'max_length' }])
    const unknown = await askTicket('quote-request', [{ ...file, field: 'phone' }])
    expect(unknown.body.error.details).toEqual([{ path: 'phone', code: 'unknown_field' }])
    expect((await askTicket('quote-request', [])).body.error.details).toEqual([
      { path: 'files', code: 'required' },
    ])
    expect(await pendingRows()).toHaveLength(0)
  })

  it('Turnstile is checked when the ticket is issued', async () => {
    const keys = { ...env, TURNSTILE_SECRET_KEY: 'secret', TURNSTILE_SITE_KEY: 'site' }
    const files = [{ field: 'photos', filename: 'a.jpg', size: 2048 }]
    const without = await askTicket('quote-request', files, {}, { bindings: keys })
    expect(without.status).toBe(403)
    expect(without.body.error.code).toBe('turnstile_required')
    expect(turnstile).not.toHaveBeenCalled()

    turnstile.mockResolvedValue(true)
    const res = await askTicket(
      'quote-request',
      files,
      { turnstileToken: 'tok' },
      { bindings: keys },
    )
    expect(res.status).toBe(201)
    const t = res.body as Ticket
    expect((await put(t.files[0]?.url as string, t.ticket, jpeg(), keys)).status).toBe(204)
    const sent = await postJson(
      '/forms/quote-request',
      { phone: '0912.345.678', _attachments: t.ticket },
      { bindings: keys },
    )
    expect(sent.status).toBe(201)
    expect(turnstile).toHaveBeenCalledTimes(1)
    expect(turnstile).toHaveBeenCalledWith('secret', 'tok', '203.0.113.1')
  })

  it('no formData on large bodies', async () => {
    const requestFormData = vi.spyOn(Request.prototype, 'formData')
    const responseFormData = vi.spyOn(Response.prototype, 'formData')
    const fd = new FormData()
    fd.append('phone', '0912.345.678')
    fd.append('photos', new File([jpeg(70 * 1024) as Uint8Array<ArrayBuffer>], 'a.jpg'))
    const probe = new Request(SITE, { method: 'POST', body: fd })
    const body = await probe.arrayBuffer()
    requestFormData.mockClear()
    responseFormData.mockClear()
    const res = await send('/forms/quote-request', {
      method: 'POST',
      body,
      headers: {
        origin: SITE,
        referer: `${SITE}/contact`,
        'content-type': probe.headers.get('content-type') as string,
        'content-length': String(body.byteLength),
      },
    })
    expect(res.status).toBe(413)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.text).toContain(FILES_NEED_JS)
    expect(res.text).toContain('href="/contact"')
    expect(requestFormData).not.toHaveBeenCalled()
    expect(responseFormData).not.toHaveBeenCalled()
    expect(await rows()).toHaveLength(0)
  })

  it('refuses a small multipart post that holds a file: files need the forms script', async () => {
    const fd = new FormData()
    fd.append('phone', '0912.345.678')
    fd.append('photos', new File([jpeg(500) as Uint8Array<ArrayBuffer>], 'a.jpg'))
    const probe = new Request(SITE, { method: 'POST', body: fd })
    const body = await probe.arrayBuffer()
    const headers = {
      origin: SITE,
      'content-type': probe.headers.get('content-type') as string,
      'content-length': String(body.byteLength),
    }
    const page = await send('/forms/quote-request', { method: 'POST', body, headers })
    expect(page.status).toBe(413)
    expect(page.text).toContain(FILES_NEED_JS)
    const asJson = await send('/forms/quote-request', {
      method: 'POST',
      body,
      headers: { ...headers, accept: 'application/json' },
    })
    expect(asJson.status).toBe(413)
    expect(asJson.body.error.code).toBe('payload_too_large')
    expect(await rows()).toHaveLength(0)
  })
})

describe('PUT /forms/:name/uploads/:submissionId/:n', () => {
  async function ticketFor(size = 2048): Promise<Ticket> {
    const res = await askTicket('quote-request', [{ field: 'photos', filename: 'a.jpg', size }])
    expect(res.status).toBe(201)
    return res.body as Ticket
  }

  it('needs the ticket of that submission and file', async () => {
    const t = await ticketFor()
    const url = t.files[0]?.url as string
    expect((await put(url, null, jpeg())).status).toBe(403)
    expect((await put(url, 'nope', jpeg())).status).toBe(403)
    const other = await ticketFor()
    expect((await put(url, other.ticket, jpeg())).status).toBe(403)
    expect((await put(url.replace(/1$/, '2'), t.ticket, jpeg())).status).toBe(403)
    expect(await keysIn()).toEqual([])
  })

  /** `ticket` with its payload changed by `edit`, its signature part kept as it was. */
  function forged(ticket: string, edit: (payload: TicketPayload) => void): string {
    const [body, sig] = ticket.split('.') as [string, string]
    const b64 = body.replace(/-/g, '+').replace(/_/g, '/')
    const payload = JSON.parse(atob(b64)) as TicketPayload
    edit(payload)
    const encoded = btoa(JSON.stringify(payload))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    return `${encoded}.${sig}`
  }

  it('refuses a forged payload for its own pending upload: the ticket hash must match', async () => {
    const t = await ticketFor(2048)
    const url = t.files[0]?.url as string
    // Same id, scope and file, a larger size within maxBytes: only the hash tells it apart.
    const bigger = forged(t.ticket, (p) => {
      ;(p.files[0] as TicketFile).size = 4096
    })
    const res = await put(url, bigger, jpeg(4096))
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('forbidden')
    // Past maxBytes it is refused before the pending row is read.
    const huge = forged(t.ticket, (p) => {
      ;(p.files[0] as TicketFile).size = 5 * MB + 1
    })
    const tooBig = await send(url, {
      method: 'PUT',
      body: jpeg(16) as BodyInit,
      headers: { 'x-nilpress-ticket': huge, 'content-length': String(5 * MB + 1) },
    })
    expect(tooBig.status).toBe(403)
    expect(await keysIn()).toEqual([])
    // The genuine ticket still works.
    expect((await put(url, t.ticket, jpeg(2048))).status).toBe(204)
  })

  it('refuses a PUT once the upload has expired', async () => {
    let clock = Date.parse('2026-11-29T10:00:00.000Z')
    app = createApp(input, {
      now: () => new Date(clock).toISOString(),
      resolvePrincipal: async () => principal,
      verifyTurnstile: turnstile,
    })
    const t = await ticketFor()
    const url = t.files[0]?.url as string
    clock += 15 * 60_000
    expect((await put(url, t.ticket, jpeg())).status).toBe(403)
    // A pending row that expired while the ticket still reads as valid (the row decides).
    clock -= 60_000
    await env.DB.prepare('UPDATE np_form_uploads_pending SET expires_at = ?')
      .bind(new Date(clock - 1).toISOString())
      .run()
    const res = await put(url, t.ticket, jpeg())
    expect(res.status).toBe(403)
    expect(res.body.error.message).toContain('expired')
    expect(await keysIn()).toEqual([])
  })

  it('resolves no principal and checks no Origin, even with a session cookie', async () => {
    const t = await ticketFor()
    resetSiteSecretCache()
    const resolve = vi.fn(async () => principal)
    app = createApp(input, { now, resolvePrincipal: resolve, verifyTurnstile: turnstile })
    const res = await send(t.files[0]?.url as string, {
      method: 'PUT',
      body: jpeg() as BodyInit,
      headers: {
        'x-nilpress-ticket': t.ticket,
        'content-length': '2048',
        cookie: '__Host-np_session=abc',
        // No Origin: a ticket is no ambient credential, so no CSRF check applies.
      },
    })
    expect(res.status).toBe(204)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('refuses a body of another length, and markup or a type the field does not accept', async () => {
    const t = await ticketFor()
    const url = t.files[0]?.url as string
    const short = await send(url, {
      method: 'PUT',
      body: jpeg(1000) as BodyInit,
      headers: { 'x-nilpress-ticket': t.ticket, 'content-length': '1000' },
    })
    expect(short.status).toBe(400)
    const svg = filled([...enc.encode('<svg xmlns="http://www.w3.org/2000/svg">')], 2048)
    const markup = await put(url, t.ticket, svg)
    expect(markup.status).toBe(422)
    expect(markup.body.error.details[0].code).toBe('type')
    const pdf = filled([...enc.encode('%PDF-1.7\n')], 2048)
    expect((await put(url, t.ticket, pdf)).status).toBe(422)
    expect(await keysIn()).toEqual([])
  })

  it('a missing upload fails the submission with 422 and leaves the ticket usable', async () => {
    const res = await askTicket('quote-request', [
      { field: 'photos', filename: 'a.jpg', size: 2048 },
      { field: 'photos', filename: 'b.jpg', size: 2048 },
    ])
    const t = res.body as Ticket
    await put(t.files[0]?.url as string, t.ticket, jpeg())
    const body = { phone: '0912.345.678', _attachments: t.ticket }
    const missing = await postJson('/forms/quote-request', body)
    expect(missing.status).toBe(422)
    expect(missing.body.error.details).toEqual([{ path: 'photos', code: 'required' }])
    const badPhone = await postJson('/forms/quote-request', { ...body, phone: 'x' })
    expect(badPhone.body.error.details).toEqual([{ path: 'phone', code: 'pattern' }])
    await put(t.files[1]?.url as string, t.ticket, jpeg())
    expect((await postJson('/forms/quote-request', body)).status).toBe(201)
  })

  it('answers 404 for a form without attachments fields or an unknown form', async () => {
    const contactInput = defineConfig({
      ...testConfig,
      forms: [defineForm('contact', { fields: { email: phone() }, statuses: { new: 'New' } })],
    })
    app = createApp(contactInput, { now })
    const files = [{ field: 'photos', filename: 'a.jpg', size: 10 }]
    expect((await askTicket('contact', files)).status).toBe(404)
    expect((await askTicket('nope', files)).status).toBe(404)
  })
})
