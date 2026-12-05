import { type Context, Hono } from 'hono'
import { jsonBody } from '../api/body'
import { ApiError } from '../api/errors'
import { requirePermission } from '../api/permissions'
import type { NilpressAppEnv, NilpressEnv } from '../app'
import { auditRowFor, auditStatement } from '../audit/audit'
import type { ResolvedConfig } from '../content/resolve'
import type { DomainEvent } from '../events/types'
import { defaultCache, edgeTtlSeconds, isShortTtl } from '../site/cache'
import type { PurgeClient } from '../site/purge'
import { afterResponse } from '../util/after-response'
import { bareType, MediaStore, toMediaItem, type UploadDeclaration } from './store'
import { streamToBucket } from './stream'
import { signTicket, TICKET_TTL_MS, type TicketPayload, verifyTicket } from './tickets'
import { mediaCacheTag, mediaPurgeTags } from './usage'

/** The largest file of an upload (each image variant, or the file). */
export const MAX_PART_BYTES = 10 * 1024 * 1024
const MAX_IDS = 100
const TICKET_HEADER = 'x-nilpress-ticket'

const ID_RE = /^[0-9a-z]{12}$/
const FILE_RE = /^[a-z0-9][a-z0-9.-]{0,120}$/

type MediaContext = Context<NilpressAppEnv>

/** The `MEDIA` bucket; without the binding, one `console.error` and a 500. */
function mediaBucket(c: MediaContext): R2Bucket {
  const bucket = c.env.MEDIA
  if (bucket === undefined) {
    console.error(
      'Nilpress: the MEDIA R2 bucket binding is missing; media cannot be stored or served',
    )
    throw new ApiError('internal', 'Internal error')
  }
  return bucket
}

const invalid = (path: string, code: string) =>
  new ApiError('validation_failed', 'The upload is invalid', { details: [{ path, code }] })

/** A number as sent, else `NaN` (the store reports it as out of range). */
const num = (v: unknown) => (typeof v === 'number' ? v : Number.NaN)

const tooLarge = (path: string) =>
  new ApiError('payload_too_large', `The file "${path}" is larger than 10 MB`)

/**
 * The upload a `POST /media/uploads` body declares: `{ kind: 'image', width, height, filename,
 * alt?, variants: [{ width, size }] }` or `{ kind: 'file', filename, size, type? }`. A file
 * over 10 MB is a 413; the store validates the rest.
 */
function declarationOf(body: Record<string, unknown>): UploadDeclaration {
  const filename = typeof body.filename === 'string' ? body.filename : ''
  if (body.kind === 'file') {
    const size = num(body.size)
    if (size > MAX_PART_BYTES) throw tooLarge(filename)
    if (body.type !== undefined && body.type !== null && typeof body.type !== 'string') {
      throw invalid('type', 'type')
    }
    return { kind: 'file', filename, size, type: body.type ?? null }
  }
  if (body.kind !== 'image') throw invalid('kind', 'type')
  if (!Array.isArray(body.variants)) throw invalid('variants', 'count')
  const variants = body.variants.map((v: unknown) => {
    const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>
    const variant = { width: num(o.width), size: num(o.size) }
    if (variant.size > MAX_PART_BYTES) throw tooLarge(`variant_${variant.width}`)
    return variant
  })
  const alt = body.alt
  if (alt !== undefined && (typeof alt !== 'object' || alt === null || Array.isArray(alt))) {
    throw invalid('alt', 'type')
  }
  return {
    kind: 'image',
    width: num(body.width),
    height: num(body.height),
    filename,
    ...(alt === undefined ? {} : { alt: alt as Record<string, unknown> }),
    variants,
  }
}

const forbidden = () => new ApiError('forbidden', 'The upload ticket is not valid for this request')

/**
 * The payload of the ticket `token` when it is a media ticket for upload `id`, valid at `nowMs`,
 * else a 403. The `secret` is the site secret.
 */
async function mediaTicket(
  secret: Uint8Array,
  token: string | undefined,
  id: string,
  nowMs: number,
): Promise<TicketPayload> {
  const ticket = token === undefined ? null : await verifyTicket(secret, token, nowMs)
  if (ticket === null || ticket.scope !== 'media' || ticket.id !== id) throw forbidden()
  return ticket
}

/** A pending upload that is gone: completed, expired or swept. */
const closed = () =>
  new ApiError('conflict', 'This upload is complete or has expired; start a new one')

/** The media library API: upload, list, read, update and delete (`media.*` permissions). */
export function mediaRoutes(
  config: ResolvedConfig,
  opts: { now: () => string },
): Hono<NilpressAppEnv> {
  const app = new Hono<NilpressAppEnv>()
  const storeFor = (c: MediaContext) => new MediaStore(c.env.DB, mediaBucket(c), config, opts.now)
  const nowMs = () => Date.parse(opts.now())

  // A new upload: its ticket, and where to PUT each file (an image's variants by width).
  app.post('/media/uploads', async (c) => {
    const principal = c.get('principal')
    requirePermission(principal, 'media.upload')
    const store = storeFor(c)
    const declaration = declarationOf(await jsonBody(c))
    const exp = nowMs() + TICKET_TTL_MS
    const { upload, files, secret } = await store.createPending(
      declaration,
      principal.id,
      new Date(exp).toISOString(),
    )
    const ticket = await signTicket(secret, {
      v: 1,
      scope: 'media',
      id: upload.id,
      actor: principal.id,
      exp,
      files,
    })
    const targets = files.map((f) => ({
      name: f.name,
      url: `/api/v1/media/uploads/${upload.id}/${f.name}`,
    }))
    return c.json({ id: upload.id, ticket, files: targets }, 201)
  })

  // One file of an upload, as the raw body: authorised by its ticket alone (`isTicketRoute`).
  app.put('/media/uploads/:id/:name', async (c) => {
    const id = c.req.param('id')
    const name = c.req.param('name')
    const store = storeFor(c)
    const { upload, secret } = await store.openPending(id)
    const ticket = await mediaTicket(secret, c.req.header(TICKET_HEADER), id, nowMs())
    const file = ticket.files.find((f) => f.name === name)
    if (file === undefined) throw forbidden()
    if (upload === null) throw closed()
    if (c.req.header('content-length') !== String(file.size)) {
      throw new ApiError(
        'bad_request',
        `Content-Length must equal the size declared for this file (${file.size} bytes)`,
      )
    }
    // A file the bytes do not identify may be one of `media.fileTypes` by its declared type.
    const declared = bareType(c.req.header('content-type'))
    const { type } = await streamToBucket(c.req.raw, mediaBucket(c), `media/${id}/${name}`, {
      size: file.size,
      accept: (sniffed) => {
        const type = sniffed ?? (file.kind === 'file' ? declared : '')
        return type !== '' && store.accepts(file, type) ? type : null
      },
      metadata: (type) => store.objectMetadata(upload, file, type),
    })
    c.header('x-nilpress-type', type)
    return c.body(null, 204)
  })

  // The end of an upload: every file stored, the item created.
  app.post('/media/uploads/:id/complete', async (c) => {
    const principal = c.get('principal')
    requirePermission(principal, 'media.upload')
    const id = c.req.param('id')
    const body = await jsonBody(c)
    const store = storeFor(c)
    const { upload, secret } = await store.openPending(id)
    const token = typeof body.ticket === 'string' ? body.ticket : undefined
    const ticket = await mediaTicket(secret, token, id, nowMs())
    if (ticket.actor !== principal.id) throw forbidden()
    if (upload === null) throw closed()
    // The audit row joins the completing batch; the hooks get the event after the response.
    const event: DomainEvent = { type: 'media.uploaded', id, actor: principal.id }
    const row = auditRowFor(event, opts.now())
    const rec = await store.completeUpload(
      upload,
      row === null ? [] : [auditStatement(c.env.DB, row)],
    )
    c.get('emit')(event, { audited: true })
    return c.json(toMediaItem(rec, config), 201)
  })

  app.get('/media', async (c) => {
    requirePermission(c.get('principal'), 'media.read')
    const store = storeFor(c)
    const q = c.req.query()
    if (q.ids !== undefined) {
      const ids = q.ids.split(',').filter((id) => id !== '')
      if (ids.length > MAX_IDS)
        throw new ApiError('bad_request', `ids takes at most ${MAX_IDS} ids`)
      const items = await store.getMany(ids)
      return c.json({ items: items.map((r) => toMediaItem(r, config)), next: null })
    }
    if (q.kind !== undefined && q.kind !== 'image' && q.kind !== 'file') {
      throw new ApiError('bad_request', 'kind must be "image" or "file"')
    }
    let limit: number | undefined
    if (q.limit !== undefined) {
      limit = /^\d{1,3}$/.test(q.limit) ? Number(q.limit) : Number.NaN
    }
    const page = await store.list({ kind: q.kind, q: q.q, before: q.before, limit })
    return c.json({ items: page.items.map((r) => toMediaItem(r, config)), next: page.next })
  })

  app.get('/media/:id', async (c) => {
    requirePermission(c.get('principal'), 'media.read')
    const store = storeFor(c)
    const rec = await store.get(c.req.param('id'))
    if (rec === null) throw new ApiError('not_found', 'Media not found')
    return c.json({ ...toMediaItem(rec, config), usage: await store.usage(rec.id) })
  })

  app.patch('/media/:id', async (c) => {
    const principal = c.get('principal')
    requirePermission(principal, 'media.update')
    const store = storeFor(c)
    const body = await jsonBody(c)
    const patch: { alt?: Record<string, string>; filename?: string } = {}
    if (body.alt !== undefined) {
      if (typeof body.alt !== 'object' || body.alt === null || Array.isArray(body.alt)) {
        throw new ApiError('validation_failed', 'alt must be an object', {
          details: [{ path: 'alt', code: 'type' }],
        })
      }
      patch.alt = body.alt as Record<string, string>
    }
    if (body.filename !== undefined) {
      if (typeof body.filename !== 'string') {
        throw new ApiError('validation_failed', 'filename must be a string', {
          details: [{ path: 'filename', code: 'type' }],
        })
      }
      patch.filename = body.filename
    }
    const rec = await store.update(c.req.param('id'), patch)
    // The update is committed: the event (and its audit row) must not depend on what follows.
    c.get('emit')({ type: 'media.updated', id: rec.id, actor: principal.id })
    // The pages showing the item (its alt text or name may be on them).
    try {
      c.get('purge')(await mediaPurgeTags(c.env.DB, config, rec.id))
    } catch (err) {
      console.error(`Nilpress: could not read the purge tags of media ${rec.id}`, err)
    }
    return c.json(toMediaItem(rec, config))
  })

  app.delete('/media/:id', async (c) => {
    const principal = c.get('principal')
    requirePermission(principal, 'media.delete')
    const force = c.req.query('force') === '1'
    const id = c.req.param('id')
    const store = storeFor(c)
    // Read before the delete batch removes the usage rows.
    const tags = await mediaPurgeTags(c.env.DB, config, id)
    await store.delete(id, { force })
    // The pages showing the item, and the Worker's cached copies of its objects.
    c.get('purge')([...tags, mediaCacheTag(config, id)])
    c.get('emit')({ type: 'media.deleted', id, actor: principal.id, force })
    return c.body(null, 204)
  })

  return app
}

/** Request headers the Cache API and R2 answer conditionally or partially. */
const CONDITIONAL_HEADERS = [
  'range',
  'if-range',
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
]

/**
 * Where a cached object keeps its own `Cache-Control` while the stored copy carries the edge
 * TTL; a hit is served with the object's header again.
 */
const OBJECT_CACHE_CONTROL = 'x-nilpress-object-cache-control'

/**
 * The stored copy of a full 200: `Cache-Control: public, s-maxage=<ttl>` (so the Worker cache
 * drops it on its own when no purge would reach it), the object's own header kept aside.
 */
function storedCopy(res: Response, ttl: number): Response {
  const headers = new Headers(res.headers)
  const own = res.headers.get('Cache-Control')
  if (own !== null) headers.set(OBJECT_CACHE_CONTROL, own)
  headers.set('Cache-Control', `public, s-maxage=${ttl}`)
  return new Response(res.clone().body, { status: res.status, headers })
}

/** A cache hit as served: the object's own `Cache-Control` instead of the edge TTL. */
function servedCopy(hit: Response): Response {
  const headers = new Headers(hit.headers)
  const own = headers.get(OBJECT_CACHE_CONTROL)
  headers.delete(OBJECT_CACHE_CONTROL)
  if (own === null) headers.delete('Cache-Control')
  else headers.set('Cache-Control', own)
  return new Response(hit.body, { status: hit.status, headers })
}

/**
 * An object read with the request's conditions and range. Production R2 may throw on a range
 * it cannot serve (unsatisfiable, or several ranges) where local R2 answers the whole object,
 * so a ranged read that throws is tried once more without the range: the whole object then.
 */
async function getObject(
  bucket: R2Bucket,
  key: string,
  lookup: Headers,
): Promise<R2Object | R2ObjectBody | null> {
  if (!lookup.has('range')) return bucket.get(key, { onlyIf: lookup })
  try {
    return await bucket.get(key, { onlyIf: lookup, range: lookup })
  } catch {
    return bucket.get(key, { onlyIf: lookup })
  }
}

/** The first and last byte of an R2 range of an object of `size` bytes. */
function byteRange(range: R2Range, size: number): [number, number] {
  // The runtime's ranges may carry every key, some undefined: read them all as optional.
  const r = range as { offset?: number; length?: number; suffix?: number }
  if (r.suffix !== undefined) return [Math.max(0, size - r.suffix), size - 1]
  const start = r.offset ?? 0
  const length = r.length ?? size - start
  return [start, Math.min(size, start + length) - 1]
}

/**
 * `GET /media/:id/:file` (and `HEAD`): a media object, when no media domain serves the bucket.
 * Only keys `media/<id>/<file>` are read. Responses go through the edge cache (only full 200s
 * are stored) and support ETags, conditional requests and byte ranges. Stored copies live for
 * the edge TTL of pages (the short TTL without a purge client), while clients get the object's
 * own immutable `Cache-Control`.
 */
export function serveMedia(
  config: ResolvedConfig,
  opts: {
    cache?: Cache | undefined
    /** The purge client of a request's bindings; without one, copies get the short TTL. */
    purgeClientFor: (env: NilpressEnv) => PurgeClient | null
  },
): (c: MediaContext) => Promise<Response> {
  return async (c) => {
    const id = c.req.param('id') ?? ''
    const file = c.req.param('file') ?? ''
    if (!ID_RE.test(id) || !FILE_RE.test(file) || file.includes('..')) {
      throw new ApiError('not_found', 'Not found')
    }
    const bucket = mediaBucket(c)
    const cache = opts.cache ?? defaultCache()
    const cacheKey = `${config.site.origin}/media/${id}/${file}`
    const lookup = new Headers()
    for (const name of CONDITIONAL_HEADERS) {
      const v = c.req.header(name)
      if (v !== undefined) lookup.set(name, v)
    }
    const hit = await cache.match(new Request(cacheKey, { headers: lookup }))
    if (hit !== undefined) return servedCopy(hit)

    const object = await getObject(bucket, `media/${id}/${file}`, lookup)
    if (object === null) throw new ApiError('not_found', 'Not found')
    const headers = new Headers()
    object.writeHttpMetadata(headers)
    headers.set('ETag', object.httpEtag)
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('Accept-Ranges', 'bytes')
    if (!('body' in object)) {
      // A precondition failed: If-None-Match / If-Modified-Since → 304, If-Match → 412.
      const notModified = lookup.has('if-none-match') || lookup.has('if-modified-since')
      return new Response(null, { status: notModified ? 304 : 412, headers })
    }
    const body = (object as R2ObjectBody).body
    const [start, end] =
      lookup.has('range') && object.range !== undefined
        ? byteRange(object.range, object.size)
        : [0, object.size - 1]
    // R2 answers a malformed or unsatisfiable range with the whole object: a plain 200 then.
    if (start > 0 || end < object.size - 1) {
      headers.set('Content-Range', `bytes ${start}-${end}/${object.size}`)
      headers.set('Content-Length', String(end - start + 1))
      return new Response(body, { status: 206, headers })
    }
    headers.set('Content-Length', String(object.size))
    // Purged when the item is deleted.
    headers.set('Cache-Tag', mediaCacheTag(config, id))
    const res = new Response(body, { status: 200, headers })
    if (c.req.method !== 'GET') return res
    const shortTtl = isShortTtl(opts.purgeClientFor(c.env), new URL(c.req.url))
    const ttl = edgeTtlSeconds(config.cache.maxAgeSeconds, shortTtl)
    const stored = cache
      .put(cacheKey, storedCopy(res, ttl))
      .catch((err) => console.error(`Edge cache put failed for ${cacheKey}`, err))
    await afterResponse(c, stored)
    return res
  }
}
