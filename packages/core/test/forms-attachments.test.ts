import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineCollection, defineConfig } from '../src/content/define'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import type { DomainEvent, EventOf } from '../src/events/types'
import { text } from '../src/fields/builders'
import { attachments, defineForm, type FormDef, phone } from '../src/forms/define'
import { SubmissionStore } from '../src/forms/store'
import { definePlugin } from '../src/plugins/define'
import { allTablesFor } from '../src/schema/model'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'
const MB = 1024 * 1024
const enc = new TextEncoder()

const quote = defineForm('quote-request', {
  fields: {
    phone: phone({ required: true, label: 'Phone' }),
    photos: attachments({ max: 3, label: 'Photos' }),
  },
  turnstile: true,
  statuses: { new: 'New', done: 'Done' },
})

const survey = defineForm('roof-survey', {
  fields: { photos: attachments({ accept: ['image/heic'], max: 2 }) },
  turnstile: true,
  statuses: { new: 'New' },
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

const makeInput = (forms: FormDef[] = [quote, survey]) =>
  defineConfig({ ...testConfig, platform: 'paid', forms, plugins: [spyPlugin] })

const input = makeInput()
const cfg = resolveConfig(input)
const form = cfg.forms.get('quote-request') as NonNullable<ReturnType<typeof cfg.forms.get>>
const now = () => new Date().toISOString()

let principal: Principal = ANONYMOUS
let app: ReturnType<typeof createApp>

async function clearBucket(bucket: R2Bucket): Promise<void> {
  const { objects } = await bucket.list()
  if (objects.length > 0) await bucket.delete(objects.map((o) => o.key))
}

const keysIn = async (bucket: R2Bucket, prefix?: string): Promise<string[]> =>
  (await bucket.list(prefix === undefined ? {} : { prefix })).objects.map((o) => o.key)

beforeEach(async () => {
  principal = ANONYMOUS
  app = createApp(input, { now, resolvePrincipal: async () => principal })
  await resetContent(env.DB, cfg)
  await clearBucket(env.FORM_FILES)
  await clearBucket(env.MEDIA)
  submitted.length = 0
})

afterEach(() => vi.restoreAllMocks())

// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any; headers: Headers; bytes: Uint8Array }

async function read(res: Response, ctx: ExecutionContext): Promise<Res> {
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

function bytesOf(head: number[] | string, size = 64): Uint8Array {
  const start = typeof head === 'string' ? enc.encode(head) : Uint8Array.from(head)
  const out = new Uint8Array(Math.max(size, start.length))
  out.set(start)
  for (let i = start.length; i < out.length; i++) out[i] = (i * 7) % 251
  return out
}
const jpeg = (size = 64) => bytesOf([0xff, 0xd8, 0xff, 0xe0], size)
const heic = (size = 64) =>
  bytesOf([0, 0, 0, 24, ...enc.encode('ftypheic'), 0, 0, 0, 0, ...enc.encode('mif1heic')], size)
const svg = enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
const htmlBytes = enc.encode('<!doctype html><script>alert(1)</script>')

type PostOpts = { ip?: string; json?: boolean; bindings?: object }

async function postJson(path: string, body: unknown, opts: PostOpts = {}): Promise<Res> {
  const payload = JSON.stringify(body)
  const ctx = createExecutionContext()
  const res = await app.request(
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
    opts.bindings ?? env,
    ctx,
  )
  return read(res, ctx)
}

async function put(url: string, ticket: string, bytes: Uint8Array): Promise<Res> {
  const ctx = createExecutionContext()
  const res = await app.request(
    url,
    {
      method: 'PUT',
      body: bytes as BodyInit,
      headers: { 'x-nilpress-ticket': ticket, 'content-length': String(bytes.byteLength) },
    },
    env,
    ctx,
  )
  return read(res, ctx)
}

/** A file to attach: its bytes and the name it was chosen as. */
type Upload = [Uint8Array, string]
type Ticket = { ticket: string; submissionId: string; files: { url: string }[] }

/** A ticket for `files` (all in `photos`), each file PUT: the ticket and the PUT answers. */
async function upload(
  name: string,
  files: Upload[],
  opts: PostOpts = {},
): Promise<{ ticket: Res; t: Ticket; puts: Res[] }> {
  const declared = files.map(([bytes, filename]) => ({
    field: 'photos',
    filename,
    size: bytes.byteLength,
  }))
  const ticket = await postJson(`/forms/${name}/uploads`, { files: declared }, opts)
  const t = ticket.body as Ticket
  const puts: Res[] = []
  if (ticket.status === 201) {
    for (const [i, [bytes]] of files.entries()) {
      puts.push(await put(t.files[i]?.url as string, t.ticket, bytes))
    }
  }
  return { ticket, t, puts }
}

/**
 * A submission as the forms script sends it: the files uploaded with a ticket, then `fields`
 * with `_attachments` (as JSON, or urlencoded with `json: false`).
 */
async function submit(
  name: string,
  fields: Record<string, string>,
  files: Upload[] = [],
  opts: PostOpts = {},
): Promise<Res> {
  const body: Record<string, string> = { ...fields }
  if (files.length > 0) {
    const { ticket, t } = await upload(name, files, opts)
    expect(ticket.status).toBe(201)
    body._attachments = t.ticket
  }
  if (opts.json !== false) return postJson(`/forms/${name}`, body, opts)
  const payload = new URLSearchParams(body).toString()
  const ctx = createExecutionContext()
  const res = await app.request(
    `/forms/${name}`,
    {
      method: 'POST',
      body: payload,
      headers: {
        origin: SITE,
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(payload.length),
        'cf-connecting-ip': opts.ip ?? '203.0.113.1',
      },
    },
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

type Stored = { n: number; key: string; mime: string; size: number; filename: string }
const photosOf = (row: Row | undefined): Stored[] => JSON.parse(String(row?.photos)) as Stored[]

const PHONE = { phone: '0912.345.678' }
const user = (...permissions: string[]): Principal => ({
  kind: 'user',
  id: 'u1',
  permissions: new Set(permissions),
})
const fileUrl = (id: string, n: number, field = 'photos', name = 'quote-request') =>
  `/api/v1/forms/${name}/submissions/${id}/files/${field}/${n}`

describe('attachments config', () => {
  it('fills in the defaults', () => {
    expect(attachments()).toEqual({
      kind: 'attachments',
      max: 3,
      maxBytes: 5 * MB,
      accept: ['image/jpeg', 'image/png', 'image/webp'],
    })
  })

  it('refuses limits out of range and types the sniffer cannot recognise', () => {
    const resolveWith = (field: ReturnType<typeof attachments>) =>
      resolveConfig(
        makeInput([defineForm('f', { fields: { files: field }, statuses: { new: 'New' } })]),
      )
    for (const bad of [
      attachments({ max: 11 }),
      attachments({ max: 0 }),
      attachments({ max: 1.5 }),
      attachments({ maxBytes: 0 }),
      attachments({ maxBytes: 10 * MB + 1 }),
      attachments({ accept: ['image/svg+xml'] }),
      attachments({ accept: ['text/html'] }),
      attachments({ accept: [] }),
    ]) {
      expect(() => resolveWith(bad)).toThrow(ConfigError)
    }
    expect(() => resolveWith(attachments({ max: 10, maxBytes: 2 * MB }))).not.toThrow()
    expect(() => resolveWith(attachments({ max: 2, maxBytes: 10 * MB }))).not.toThrow()
    expect(() =>
      resolveWith(attachments({ accept: ['application/pdf', 'image/heif'] })),
    ).not.toThrow()
  })

  it('caps the total attachment budget of a form at 25 MB', () => {
    const resolveWith = (fields: Record<string, ReturnType<typeof attachments>>) =>
      resolveConfig(makeInput([defineForm('f', { fields, statuses: { new: 'New' } })]))
    const tooBig = (fields: Record<string, ReturnType<typeof attachments>>, total: number) => {
      const err = (() => {
        try {
          resolveWith(fields)
        } catch (e) {
          return e
        }
        return null
      })()
      expect(err).toBeInstanceOf(ConfigError)
      expect(String((err as Error).message)).toContain('Form "f"')
      expect(String((err as Error).message)).toContain(String(total))
    }
    tooBig({ files: attachments({ max: 5, maxBytes: 10 * MB }) }, 50 * MB)
    tooBig(
      {
        a: attachments({ max: 3, maxBytes: 5 * MB }),
        b: attachments({ max: 3, maxBytes: 5 * MB }),
      },
      30 * MB,
    )
    expect(() => resolveWith({ files: attachments({ max: 5, maxBytes: 5 * MB }) })).not.toThrow()
  })

  it('is not a collection field: a type error and a ConfigError', () => {
    const albums = defineCollection('albums', {
      fields: {
        title: text(),
        // @ts-expect-error attachments are form fields only
        photos: attachments(),
      },
    })
    const withAlbums = defineConfig({
      ...testConfig,
      collections: [...(testConfig.collections ?? []), albums],
    })
    expect(() => resolveConfig(withAlbums)).toThrow(ConfigError)
  })

  it('stores each attachments field in one TEXT column', () => {
    const spec = allTablesFor(cfg).find((t) => t.name === 'f_quote_request')
    if (spec?.kind !== 'table') throw new Error('missing f_quote_request')
    expect(spec.columns).toContainEqual({ name: 'photos', type: 'TEXT' })
  })

  it('warns once at createApp when a form with attachments has no turnstile', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const open = defineForm('open-upload', {
      fields: { files: attachments() },
      statuses: { new: 'New' },
    })
    const openInput = makeInput([open])
    createApp(openInput)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('open-upload')
    createApp(openInput)
    expect(warn).toHaveBeenCalledTimes(1)
    createApp(makeInput([quote]))
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('POST /forms/:name with attachments', () => {
  it('stores the files in FORM_FILES only and lists them in the row', async () => {
    const a = jpeg(100 * 1024)
    const b = jpeg(2000)
    const res = await submit('quote-request', PHONE, [
      [a, 'Site photo.JPG'],
      [b, 'roof.jpeg'],
    ])
    expect(res.status).toBe(201)
    const id = res.body.id as string
    const keys = await keysIn(env.FORM_FILES, `forms/quote-request/${id}/`)
    expect(keys.sort()).toEqual([
      `forms/quote-request/${id}/1-site-photo.jpg`,
      `forms/quote-request/${id}/2-roof.jpeg`,
    ])
    expect(await keysIn(env.MEDIA)).toEqual([])

    const [row] = await rows()
    expect(photosOf(row)).toEqual([
      {
        n: 1,
        key: `forms/quote-request/${id}/1-site-photo.jpg`,
        mime: 'image/jpeg',
        size: a.byteLength,
        filename: 'Site photo.JPG',
      },
      {
        n: 2,
        key: `forms/quote-request/${id}/2-roof.jpeg`,
        mime: 'image/jpeg',
        size: b.byteLength,
        filename: 'roof.jpeg',
      },
    ])
    const stored = await env.FORM_FILES.get(`forms/quote-request/${id}/2-roof.jpeg`)
    expect(new Uint8Array(await (stored as R2ObjectBody).arrayBuffer())).toEqual(b)
    expect((stored as R2ObjectBody).httpMetadata?.cacheControl).toBe('private, no-store')

    expect(submitted).toHaveLength(1)
    expect(submitted[0]?.attachments).toEqual([{ field: 'photos', count: 2 }])
    expect(submitted[0]?.data).toEqual({ phone: '0912.345.678' })
    expect(JSON.stringify(submitted[0])).not.toContain('forms/quote-request')
  })

  it('accepts a submission without files, as JSON or urlencoded', async () => {
    const res = await submit('quote-request', PHONE)
    expect(res.status).toBe(201)
    expect(res.body.redirect).toBeNull()
    const html = await submit('quote-request', { ...PHONE, photos: '' }, [], { json: false })
    expect(html.status).toBe(200)
    const all = await rows()
    expect(all.map((r) => r.photos)).toEqual([null, null])
    expect(await keysIn(env.FORM_FILES)).toEqual([])
    expect(submitted[0]?.attachments).toEqual([])
  })

  it('answers an urlencoded post with a ticket with the sent page', async () => {
    const res = await submit('quote-request', PHONE, [[jpeg(), 'a.jpg']], { json: false })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(photosOf((await rows())[0])).toHaveLength(1)
  })

  it('refuses too many files, or a file over maxBytes, before anything is stored', async () => {
    const many = await upload('quote-request', [
      [jpeg(), '1.jpg'],
      [jpeg(), '2.jpg'],
      [jpeg(), '3.jpg'],
      [jpeg(), '4.jpg'],
    ])
    expect(many.ticket.status).toBe(422)
    expect(many.ticket.body.error.details).toEqual([{ path: 'photos', code: 'too_many' }])
    const big = await upload('quote-request', [[jpeg(6 * MB), 'big.jpg']])
    expect(big.ticket.status).toBe(422)
    expect(big.ticket.body.error.details).toEqual([{ path: 'photos', code: 'max_length' }])
    expect(await keysIn(env.FORM_FILES)).toEqual([])
    expect(await rows()).toHaveLength(0)
  })

  it('refuses markup, whatever the file is called or declared as', async () => {
    for (const file of [
      [htmlBytes, 'photo.jpg'],
      [svg, 'logo.svg'],
      [svg, 'logo.jpg'],
    ] as Upload[]) {
      const { puts } = await upload('quote-request', [file])
      expect(puts[0]?.status).toBe(422)
      expect(puts[0]?.body.error.details[0].code).toBe('type')
    }
    expect(await keysIn(env.FORM_FILES)).toEqual([])
  })

  it('refuses HEIC by default, and accepts it when the field opts in', async () => {
    const refused = await upload('quote-request', [[heic(), 'IMG_1.HEIC']])
    expect(refused.puts[0]?.status).toBe(422)

    const ok = await submit('roof-survey', {}, [[heic(300), 'IMG_1.HEIC']])
    expect(ok.status).toBe(201)
    const id = ok.body.id as string
    expect(await keysIn(env.FORM_FILES)).toEqual([`forms/roof-survey/${id}/1-img-1.heic`])

    principal = user('forms.roof-survey.read')
    const file = await get(fileUrl(id, 1, 'photos', 'roof-survey'))
    expect(file.status).toBe(200)
    expect(file.bytes).toEqual(heic(300))
    expect(file.headers.get('content-disposition')).toBe(
      `attachment; filename="img-1.heic"; filename*=UTF-8''IMG_1.heic`,
    )
    expect(file.headers.get('content-security-policy')).toBe('sandbox')
    expect(file.headers.get('cache-control')).toBe('private, no-store')
  })

  it('names a download by the stored type, whatever the file was called', async () => {
    const pdfForm = defineForm('documents', {
      fields: { photos: attachments({ accept: ['application/pdf'], max: 1 }) },
      turnstile: true,
      statuses: { new: 'New' },
    })
    const docs = makeInput([pdfForm])
    await resetContent(env.DB, resolveConfig(docs))
    app = createApp(docs, { now, resolvePrincipal: async () => principal })
    const pdf = bytesOf('%PDF-1.7\n', 300)
    const res = await submit('documents', {}, [[pdf, 'Price list.txt']])
    expect(res.status).toBe(201)
    principal = user('forms.documents.read')
    const file = await get(fileUrl(res.body.id, 1, 'photos', 'documents'))
    expect(file.headers.get('content-type')).toBe('application/pdf')
    expect(file.headers.get('content-disposition')).toBe(
      `attachment; filename="price-list.pdf"; filename*=UTF-8''Price%20list.pdf`,
    )
  })

  it('gives the honeypot a fake success without storing the submission', async () => {
    const res = await submit('quote-request', { ...PHONE, _hp: 'x' }, [[jpeg(), 'a.jpg']])
    expect(res.status).toBe(201)
    expect(await rows()).toHaveLength(0)
    expect(submitted).toHaveLength(0)
  })

  it('counts ticket requests on the submission rate limit', async () => {
    const ip = '198.51.100.20'
    for (let i = 0; i < 10; i++) {
      expect((await upload('quote-request', [[jpeg(), 'a.jpg']], { ip })).ticket.status).toBe(201)
    }
    const limited = await upload('quote-request', [[jpeg(), 'a.jpg']], { ip })
    expect(limited.ticket.status).toBe(429)
    expect((await submit('quote-request', PHONE, [], { ip })).status).toBe(429)
  })

  it('answers 500 with one console.error naming FORM_FILES when the binding is missing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await upload('quote-request', [[jpeg(), 'a.jpg']], {
      bindings: { ...env, FORM_FILES: undefined },
    })
    expect(res.ticket.status).toBe(500)
    expect(res.ticket.body.error.code).toBe('internal')
    expect(error).toHaveBeenCalledTimes(1)
    expect(String(error.mock.calls[0]?.[0])).toContain('FORM_FILES')
    expect(await keysIn(env.MEDIA)).toEqual([])
    expect((await env.DB.prepare('SELECT * FROM np_form_uploads_pending').all()).results).toEqual(
      [],
    )
  })

  it('keeps the uploads and their ticket when the row cannot be stored', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { t } = await upload('quote-request', [[jpeg(), 'a.jpg']])
    await env.DB.prepare('DROP TABLE f_quote_request').run()
    const res = await postJson('/forms/quote-request', { ...PHONE, _attachments: t.ticket })
    // A missing table reads as a database behind the config.
    expect(res.status).toBe(503)
    expect(error).toHaveBeenCalled()
    // Nothing was claimed: the files wait for a retry, or for the expiry sweep.
    expect(await keysIn(env.FORM_FILES)).toHaveLength(1)
    expect(
      (await env.DB.prepare('SELECT * FROM np_form_uploads_pending').all()).results,
    ).toHaveLength(1)
  })
})

describe('GET /api/v1/forms/:name/submissions/:id/files/:field/:n', () => {
  async function submitTwo(): Promise<string> {
    const res = await submit('quote-request', PHONE, [
      [jpeg(500), 'a.jpg'],
      [jpeg(700), 'b.jpg'],
    ])
    expect(res.status).toBe(201)
    return res.body.id as string
  }

  it('needs the form read permission: 401 anonymous, 403 without it', async () => {
    const id = await submitTwo()
    const anon = await get(fileUrl(id, 1))
    expect(anon.status).toBe(401)
    expect(anon.body.error.code).toBe('unauthorized')
    principal = user('*.read', 'forms.contact.read', 'media.*')
    const denied = await get(fileUrl(id, 1))
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('forbidden')
  })

  it('serves images inline with a sandbox CSP, nosniff and no-store', async () => {
    const id = await submitTwo()
    principal = user('forms.quote-request.read')
    const res = await get(fileUrl(id, 2))
    expect(res.status).toBe(200)
    expect(res.bytes).toEqual(jpeg(700))
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('content-security-policy')).toBe('sandbox')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('content-disposition')).toBeNull()
  })

  it('answers 404 for an unknown form, submission, field or file number', async () => {
    const id = await submitTwo()
    principal = user('*')
    expect((await get(fileUrl(id, 1, 'photos', 'nope'))).status).toBe(404)
    expect((await get(fileUrl('zzzzzzzzzzzz', 1))).status).toBe(404)
    expect((await get(fileUrl(id, 1, 'phone'))).status).toBe(404)
    expect((await get(fileUrl(id, 1, 'nope'))).status).toBe(404)
    for (const n of ['3', '0', '01', '1.0', 'x']) {
      expect(
        (await get(`/api/v1/forms/quote-request/submissions/${id}/files/photos/${n}`)).status,
      ).toBe(404)
    }
  })

  it('is never reachable through the public /media route', async () => {
    const id = await submitTwo()
    expect((await get(`/media/${id}/1-a.jpg`)).status).toBe(404)
    expect((await get(`/media/forms/quote-request/${id}/1-a.jpg`)).status).toBe(404)
  })

  it('answers 500 with one console.error when FORM_FILES is missing', async () => {
    const id = await submitTwo()
    principal = user('forms.quote-request.read')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await get(fileUrl(id, 1), { ...env, FORM_FILES: undefined })
    expect(res.status).toBe(500)
    expect(error).toHaveBeenCalledTimes(1)
    expect(String(error.mock.calls[0]?.[0])).toContain('FORM_FILES')
  })
})

describe('SubmissionStore.delete with attachments', () => {
  const events: DomainEvent[] = []
  const store = () =>
    new SubmissionStore(env.DB, { now, emit: (e) => events.push(e), files: env.FORM_FILES })

  it('deletes the row and then the files by their stored keys', async () => {
    events.length = 0
    const res = await submit('quote-request', PHONE, [
      [jpeg(), 'a.jpg'],
      [jpeg(), 'b.jpg'],
    ])
    const id = res.body.id as string
    expect(await keysIn(env.FORM_FILES)).toHaveLength(2)
    expect(await store().delete(form, id, 'u1')).toBe(true)
    expect(await rows()).toHaveLength(0)
    expect(await keysIn(env.FORM_FILES)).toEqual([])
    expect(events).toEqual([{ type: 'form.deleted', form: 'quote-request', id, actor: 'u1' }])
    expect(await store().delete(form, id, 'u1')).toBe(false)
  })

  it('takes the keys from the row, never from a prefix', async () => {
    const res = await submit('quote-request', PHONE, [[jpeg(), 'a.jpg']])
    const id = res.body.id as string
    const [original] = await keysIn(env.FORM_FILES)
    await env.FORM_FILES.put('elsewhere/x/1-moved.jpg', jpeg())
    await env.FORM_FILES.put(`forms/quote-request/${id}/9-unlisted.jpg`, jpeg())
    const moved = [
      { n: 1, key: 'elsewhere/x/1-moved.jpg', mime: 'image/jpeg', size: 64, filename: 'a.jpg' },
    ]
    await env.DB.prepare('UPDATE f_quote_request SET photos = ? WHERE id = ?')
      .bind(JSON.stringify(moved), id)
      .run()
    expect(await store().delete(form, id, null)).toBe(true)
    expect((await keysIn(env.FORM_FILES)).sort()).toEqual(
      [original as string, `forms/quote-request/${id}/9-unlisted.jpg`].sort(),
    )
  })

  it('keeps the row when the FORM_FILES bucket is missing', async () => {
    const res = await submit('quote-request', PHONE, [[jpeg(), 'a.jpg']])
    const id = res.body.id as string
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bare = new SubmissionStore(env.DB, { now, emit: () => {} })
    await expect(bare.delete(form, id, null)).rejects.toThrow()
    expect(error).toHaveBeenCalledTimes(1)
    expect(await rows()).toHaveLength(1)
    expect(await keysIn(env.FORM_FILES)).toHaveLength(1)
  })
})
