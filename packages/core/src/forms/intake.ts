import type { Context, Handler, MiddlewareHandler } from 'hono'
import { html } from 'hono/html'
import { ApiError } from '../api/errors'
import type { NilpressAppEnv, NilpressEnv } from '../app'
import { sha256Hex } from '../auth/encoding'
import { siteSecret } from '../auth/site-secret'
import { ipKey, LoginThrottle } from '../auth/throttle'
import type { verifyTurnstile } from '../auth/turnstile'
import type { ResolvedConfig } from '../content/resolve'
import type { FieldDef, FieldError } from '../fields/types'
import { validateFields } from '../fields/validate'
import { streamToBucket } from '../media/stream'
import {
  MAX_TOKEN_LENGTH,
  signTicket,
  TICKET_TTL_MS,
  type TicketPayload,
  unverifiedTicket,
  verifyTicket,
} from '../media/tickets'
import { localeOfPath, type RouteDef, urlFor } from '../site/router'
import { newId } from '../util/id'
import {
  attachmentFields,
  attachmentMetadata,
  attachmentPrefix,
  checkAttachments,
  formFilesBucket,
  isAttachments,
  ticketFiles,
} from './attachments'
import { boundedBody } from './body'
import type { ResolvedForm } from './define'
import { SubmissionStore } from './store'

/** The hidden field that must stay empty; bots that fill it get a fake success. */
export const HONEYPOT = '_hp'
/** The field the Turnstile widget posts its token in. */
export const TURNSTILE_FIELD = 'cf-turnstile-response'
/** The largest form post (text fields only: attachments come as ticketed uploads). */
export const FORM_BODY_CAP = 64 * 1024
/** The field of a form post that carries the ticket of its uploaded attachments. */
export const ATTACHMENTS_FIELD = '_attachments'
/** The request header of a form upload's ticket. */
const TICKET_HEADER = 'x-nilpress-ticket'

const SAFE_PATH = /^\/(?![/\\])/
const NUMERIC = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const TRUE_VALUES = new Set(['on', 'true', '1'])
const HTML_TYPE = 'text/html; charset=utf-8'

const DEFAULT_STRINGS: Record<string, string> = {
  'form.sent': 'Sent. Thank you!',
  'form.invalid': 'Please check these fields:',
  'form.back': 'Back',
  'form.files_need_js':
    'Files can only be sent with JavaScript turned on. Send the form without them, or turn ' +
    'JavaScript on and try again.',
}

type FormContext = Context<NilpressAppEnv>

export interface FormIntakeOptions {
  now: () => string
  verifyTurnstile: typeof verifyTurnstile
  /** The route table, for `redirect` route keys. */
  table: RouteDef[]
}

/** The Turnstile site key themes get: only when both Turnstile keys are set. */
export function turnstileSiteKey(env: NilpressEnv): string | null {
  return env.TURNSTILE_SECRET_KEY && env.TURNSTILE_SITE_KEY ? env.TURNSTILE_SITE_KEY : null
}

const warned = new WeakSet<ResolvedConfig>()

/** Whether `warnTurnstileKeys` has checked `config` already. */
export const turnstileKeysChecked = (config: ResolvedConfig): boolean => warned.has(config)

/**
 * Makes `warnTurnstileKeys` check `config` again on its next call. For the startup warm-up,
 * whose stand-in bindings are not the real ones.
 */
export function forgetTurnstileKeysCheck(config: ResolvedConfig): void {
  warned.delete(config)
}

/**
 * On the first request of a config in this isolate: one `console.warn` when a form uses
 * Turnstile and only one of the two Turnstile keys is set.
 */
export function warnTurnstileKeys(config: ResolvedConfig, env: NilpressEnv): void {
  if (warned.has(config)) return
  warned.add(config)
  if (![...config.forms.values()].some((f) => f.turnstile)) return
  const secret = Boolean(env.TURNSTILE_SECRET_KEY)
  if (secret === Boolean(env.TURNSTILE_SITE_KEY)) return
  console.warn(
    secret
      ? 'Nilpress: TURNSTILE_SECRET_KEY is set but TURNSTILE_SITE_KEY is not: forms with ' +
          'turnstile require a token that themes cannot render, so they cannot be submitted'
      : 'Nilpress: TURNSTILE_SITE_KEY is set but TURNSTILE_SECRET_KEY is not: forms with ' +
          'turnstile are accepted without a Turnstile check',
  )
}

const warnedAttachments = new WeakSet<ResolvedConfig>()

/**
 * Once per config: one `console.warn` naming the forms that accept attachments without
 * Turnstile (anyone could fill the private bucket up to the rate limit).
 */
export function warnAttachmentsWithoutTurnstile(config: ResolvedConfig): void {
  if (warnedAttachments.has(config)) return
  warnedAttachments.add(config)
  const open = [...config.forms.values()]
    .filter((f) => !f.turnstile && attachmentFields(f).length > 0)
    .map((f) => `"${f.name}"`)
  if (open.length === 0) return
  console.warn(
    `Nilpress: form ${open.join(', ')} accepts file attachments without turnstile: true; ` +
      'set it so bots cannot fill the FORM_FILES bucket',
  )
}

/** `X-Robots-Tag: noindex` and `Cache-Control: no-store` on every form post or upload response. */
export const formResponseHeaders: MiddlewareHandler<NilpressAppEnv> = async (c, next) => {
  await next()
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return
  c.res.headers.set('X-Robots-Tag', 'noindex')
  c.res.headers.set('Cache-Control', 'no-store')
}

/** Form posts and ticket requests per address and form: 10 in 10 minutes. */
async function reserveSubmission(c: FormContext, form: ResolvedForm, now: () => string) {
  const throttle = new LoginThrottle(c.get('aux'), now, {
    windowMinutes: 10,
    turnstileAt: Number.POSITIVE_INFINITY,
    lockAt: 10,
    lockMinutes: 10,
  })
  const ip = c.req.header('cf-connecting-ip') ?? null
  const state = await throttle.reserve([`form:${form.name}:${ipKey(ip)}`])
  if (state.locked) {
    throw new ApiError('too_many_attempts', 'Too many submissions; try again later', {
      retryAfterSeconds: state.retryAfterSeconds,
    })
  }
}

/** A 403 `turnstile_required` unless the form has no Turnstile (or no secret) or `token` passes. */
async function checkTurnstile(
  c: FormContext,
  form: ResolvedForm,
  token: unknown,
  verify: typeof verifyTurnstile,
): Promise<void> {
  const secret = c.env.TURNSTILE_SECRET_KEY
  if (!form.turnstile || !secret) return
  const ip = c.req.header('cf-connecting-ip') ?? null
  const ok = typeof token === 'string' && token !== '' && (await verify(secret, token, ip))
  if (!ok) throw new ApiError('turnstile_required', 'Turnstile verification failed')
}

/** The form named in the path when it takes attachments; any other name is a 404. */
function attachmentsForm(config: ResolvedConfig, c: FormContext): ResolvedForm {
  const form = config.forms.get(c.req.param('name') ?? '')
  if (form === undefined || attachmentFields(form).length === 0) {
    throw new ApiError('not_found', 'Not found')
  }
  return form
}

const badTicket = () => new ApiError('forbidden', 'The upload ticket is not valid for this request')

/**
 * `POST /forms/:name/uploads`: a ticket for the attachments of one submission. The JSON body
 * (at most 64 KB) is `{ files: [{ field, filename, size }], turnstileToken? }`; the files are
 * checked against their fields (`ticketFiles`, 422) before the attempt is counted on the
 * submission rate limit (429) and Turnstile is checked (403). The upload is recorded as pending
 * in `DB_AUX` with the SHA-256 of its ticket until the ticket expires (15 minutes). Answers 201
 * `{ ticket, submissionId, files: [{ field, n, url }] }`: PUT each file's bytes to its `url`.
 */
export function formUploadTicket(
  config: ResolvedConfig,
  opts: Omit<FormIntakeOptions, 'table'>,
): Handler<NilpressAppEnv> {
  return async (c) => {
    const form = attachmentsForm(config, c)
    const body = jsonObject(await boundedBody(c.req.raw, FORM_BODY_CAP))
    const files = ticketFiles(form, body.files)
    await reserveSubmission(c, form, opts.now)
    await checkTurnstile(c, form, body.turnstileToken, opts.verifyTurnstile)
    // Never a ticket for files that could not be stored.
    formFilesBucket(c.env.FORM_FILES)

    const id = newId()
    const exp = Date.parse(opts.now()) + TICKET_TTL_MS
    const payload: TicketPayload = { v: 1, scope: `form:${form.name}`, id, actor: null, exp, files }
    const ticket = await signTicket(await siteSecret(c.env.DB), payload)
    if (ticket.length > MAX_TOKEN_LENGTH) {
      throw new ApiError('validation_failed', 'The attachments are invalid', {
        details: [{ path: 'files', code: 'max_length' }],
      })
    }
    await c
      .get('aux')
      .prepare(
        'INSERT INTO np_form_uploads_pending (submission_id, form, ticket_hash, expires_at) ' +
          'VALUES (?, ?, ?, ?)',
      )
      .bind(id, form.name, await sha256Hex(ticket), new Date(exp).toISOString())
      .run()
    const targets = files.map((f) => {
      const n = Number.parseInt(f.name, 10)
      return { field: f.field, n, url: `/forms/${form.name}/uploads/${id}/${n}` }
    })
    return c.json({ ticket, submissionId: id, files: targets }, 201)
  }
}

/**
 * `PUT /forms/:name/uploads/:submissionId/:n`: file `n` of a ticket, as the raw body, with the
 * ticket in `x-nilpress-ticket` (no session: `isTicketRoute`). The ticket is authenticated by
 * its SHA-256 against the pending row, read in one D1 call to `DB_AUX` that also proves the
 * upload still open (no site secret is read, so this holds whichever database holds it).
 * `Content-Length` must be the declared size (400). The body streams to `FORM_FILES` under
 * `forms/<form>/<submissionId>/<n>-<safe filename>`, refused unless its sniffed type is one
 * the field accepts (422). Answers 204 with `x-nilpress-type`.
 */
export function formUploadPut(
  config: ResolvedConfig,
  opts: { now: () => string },
): Handler<NilpressAppEnv> {
  return async (c) => {
    const form = attachmentsForm(config, c)
    const id = c.req.param('submissionId') ?? ''
    const n = c.req.param('n') ?? ''
    const token = c.req.header(TICKET_HEADER)
    const now = opts.now()
    const ticket = token === undefined ? null : unverifiedTicket(token, Date.parse(now))
    if (ticket === null || ticket.scope !== `form:${form.name}` || ticket.id !== id) {
      throw badTicket()
    }
    const file = /^[1-9]\d*$/.test(n)
      ? ticket.files.find((f) => f.name.startsWith(`${n}-`))
      : undefined
    const field = attachmentFields(form).find(([name]) => name === file?.field)?.[1]
    // The ticket was checked against the field when it was issued; the pending row (below)
    // proves this is that ticket. Checked again all the same, before any D1 call.
    if (file === undefined || field === undefined || file.size > field.maxBytes) throw badTicket()
    if (c.req.header('content-length') !== String(file.size)) {
      throw new ApiError(
        'bad_request',
        `Content-Length must equal the size declared for this file (${file.size} bytes)`,
      )
    }
    const bucket = formFilesBucket(c.env.FORM_FILES)
    const open = await c
      .get('aux')
      .prepare(
        'SELECT 1 AS open FROM np_form_uploads_pending ' +
          'WHERE submission_id = ? AND form = ? AND ticket_hash = ? AND expires_at > ?',
      )
      .bind(id, form.name, await sha256Hex(token as string), now)
      .first()
    if (open === null) {
      throw new ApiError(
        'forbidden',
        'The upload ticket is not valid, or its submission is complete or has expired',
      )
    }
    const { type } = await streamToBucket(
      c.req.raw,
      bucket,
      attachmentPrefix(form.name, id) + file.name,
      {
        size: file.size,
        accept: (sniffed) => (sniffed !== null && field.accept.includes(sniffed) ? sniffed : null),
        metadata: attachmentMetadata,
      },
    )
    c.header('x-nilpress-type', type)
    return c.body(null, 204)
  }
}

/**
 * `POST /forms/:name`: the public intake, for text fields only (JSON, urlencoded, or multipart
 * without files). After the CSRF guard: unknown form → 404; a body over 64 KB by
 * `Content-Length` is refused before it is read (413: an HTML post gets a page saying that
 * files need JavaScript). A post carrying `_attachments` (the ticket of its uploads, verified
 * with the site secret) was counted and Turnstile-checked when the ticket was issued; any other
 * post is counted on the per-IP rate limit and checked by Turnstile here. Then the honeypot,
 * field validation, and the uploaded files (one R2 listing of the submission's prefix). A valid
 * submission's row goes to D1; with a ticket, in one batch that also deletes the pending upload,
 * so that a ticket works once (403 the second time). It fires `form.submitted`.
 */
export function formIntake(
  config: ResolvedConfig,
  opts: FormIntakeOptions,
): Handler<NilpressAppEnv> {
  const siteOrigin = new URL(config.site.url).origin

  /** The `Referer` path when it is a page of this site, else null. */
  function refererPath(c: FormContext): string | null {
    const raw = c.req.header('referer')
    if (raw === undefined || !URL.canParse(raw)) return null
    const url = new URL(raw)
    const sameOrigin = url.origin === siteOrigin || url.origin === new URL(c.req.url).origin
    return sameOrigin && SAFE_PATH.test(url.pathname) ? url.pathname : null
  }

  function t(key: string, locale: string): string {
    const strings = config.theme?.strings
    return (
      strings?.[locale]?.[key] ??
      strings?.[config.locales.default]?.[key] ??
      (DEFAULT_STRINGS[key] as string)
    )
  }

  function label(
    value: string | Record<string, string> | undefined,
    locale: string,
  ): string | null {
    if (value === undefined) return null
    if (typeof value === 'string') return value
    return value[locale] ?? value[config.locales.default] ?? null
  }

  async function page(
    status: 200 | 413 | 422,
    locale: string,
    title: string,
    items: string[],
    back: string,
  ): Promise<Response> {
    const list = items.length === 0 ? '' : html`<ul>${items.map((i) => html`<li>${i}</li>`)}</ul>`
    const body = await html`<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>
<body><main><h1>${title}</h1>${list}<p><a href="${back}">${t('form.back', locale)}</a></p></main></body></html>`
    return new Response(String(body), {
      status,
      headers: { 'Content-Type': HTML_TYPE, 'X-Content-Type-Options': 'nosniff' },
    })
  }

  function redirectTarget(form: ResolvedForm, locale: string): string | null {
    if (form.redirect === null) return null
    if (form.redirect.startsWith('/')) return form.redirect
    return urlFor(opts.table, config, form.redirect, locale)
  }

  return async (c) => {
    const form = config.forms.get(c.req.param('name') ?? '')
    if (form === undefined) throw new ApiError('not_found', 'Not found')
    const req = c.req.raw
    const contentType = c.req.header('content-type') ?? ''
    const wantsJson =
      mimeOf(contentType) === 'application/json' ||
      (c.req.header('accept') ?? '').includes('application/json')
    const path = refererPath(c)
    const locale = localeOfPath(config, path ?? '/')
    const filesNeedJs = () => page(413, locale, t('form.files_need_js', locale), [], path ?? '/')

    let values: Record<string, unknown>
    try {
      values = await parseBody(contentType, await boundedBody(req, FORM_BODY_CAP))
    } catch (err) {
      const tooLarge = err instanceof ApiError && err.code === 'payload_too_large'
      if (tooLarge && !wantsJson) return filesNeedJs()
      throw err
    }

    const accepted = async (id: string): Promise<Response> => {
      const target = redirectTarget(form, locale)
      if (wantsJson) return c.json({ id, redirect: target }, 201)
      if (target !== null) return c.redirect(target, 303)
      return page(200, locale, t('form.sent', locale), [], path ?? '/')
    }

    // The ticket of the uploaded attachments: it stands for the rate limit and Turnstile.
    const token = values[ATTACHMENTS_FIELD]
    const hasAttachments = attachmentFields(form).length > 0
    let ticket: TicketPayload | null = null
    if (hasAttachments && token !== undefined && token !== '') {
      const secret = await siteSecret(c.env.DB)
      ticket =
        typeof token === 'string' ? await verifyTicket(secret, token, Date.parse(opts.now())) : null
      if (ticket === null || ticket.scope !== `form:${form.name}`) throw badTicket()
    } else {
      await reserveSubmission(c, form, opts.now)
    }

    const hp = values[HONEYPOT]
    if (hp !== undefined && hp !== null && hp !== '') return accepted(newId())

    if (ticket === null) {
      await checkTurnstile(c, form, values[TURNSTILE_FIELD], opts.verifyTurnstile)
    }

    const fields = plainFields(form)
    const data = normalize(fields, values)
    const invalid = (list: FieldError[]) => {
      if (wantsJson) {
        throw new ApiError('validation_failed', 'The submission is invalid', { details: list })
      }
      const labels = list.map((e) => label(form.fields[e.path]?.label, locale) ?? e.path)
      return page(422, locale, t('form.invalid', locale), labels, path ?? '/')
    }
    // Without a ticket there are no files: only a required attachments field fails.
    let files = checkAttachments(form, null, [])
    const errors = validate(fields, data)
    if (ticket === null) errors.push(...files.errors)
    if (errors.length > 0) return invalid(errors)
    if (ticket !== null) {
      // One listing of the submission's uploads.
      const { objects } = await formFilesBucket(c.env.FORM_FILES).list({
        prefix: attachmentPrefix(form.name, ticket.id),
        include: ['customMetadata'],
      })
      files = checkAttachments(form, ticket, objects)
      if (files.errors.length > 0) return invalid(files.errors)
    }

    const country = (req.cf as { country?: unknown } | undefined)?.country
    const meta = { page: path, country: typeof country === 'string' ? country : null }
    const store = new SubmissionStore(c.get('aux'), { now: opts.now, emit: c.get('emit') })
    const row = { ...data, ...files.stored }
    let id: string
    if (ticket === null) {
      id = (await store.create(form, row, meta)).id
    } else {
      const hash = await sha256Hex(token as string)
      const created = await store.createClaimed(form, row, meta, ticket.id, hash)
      if (created === null) {
        throw new ApiError('forbidden', 'This upload ticket has been used already')
      }
      id = created.id
    }
    c.get('emit')({
      type: 'form.submitted',
      form: form.name,
      id,
      data,
      meta: { path: meta.page, country: meta.country },
      attachments: Object.entries(files.stored).map(([field, list]) => ({
        field,
        count: list.length,
      })),
    })
    return accepted(id)
  }
}

const mimeOf = (contentType: string) => (contentType.split(';')[0] ?? '').trim().toLowerCase()

/** The fields of a form other than attachments. */
function plainFields(form: ResolvedForm): Record<string, FieldDef> {
  const out: Record<string, FieldDef> = {}
  for (const [name, f] of Object.entries(form.fields)) if (!isAttachments(f)) out[name] = f
  return out
}

/** A JSON object body; anything else is a 400. */
function jsonObject(bytes: Uint8Array): Record<string, unknown> {
  let body: unknown
  try {
    body = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new ApiError('bad_request', 'The request body is not valid JSON')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ApiError('bad_request', 'The request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

/**
 * The posted values: a JSON object, or the first value of each urlencoded or multipart field.
 * A multipart post (at most 64 KB) that holds a file is a 413: files come as ticketed uploads.
 */
async function parseBody(
  contentType: string,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<Record<string, unknown>> {
  const mime = mimeOf(contentType)
  if (mime === 'application/json') return jsonObject(bytes)
  const out: Record<string, unknown> = {}
  if (mime === 'application/x-www-form-urlencoded') {
    for (const [key, value] of new URLSearchParams(new TextDecoder().decode(bytes))) {
      if (!Object.hasOwn(out, key)) out[key] = value
    }
    return out
  }
  if (mime === 'multipart/form-data') {
    let form: FormData
    try {
      form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData()
    } catch {
      throw new ApiError('bad_request', 'The request body is not valid multipart/form-data')
    }
    for (const [key, value] of form) {
      if (typeof value !== 'string') {
        // An empty file input (no file chosen) is no file.
        if (value.size === 0 && value.name === '') continue
        throw new ApiError(
          'payload_too_large',
          'Form posts carry text fields only: send files as ticketed uploads',
        )
      }
      if (!Object.hasOwn(out, key)) out[key] = value
    }
    return out
  }
  throw new ApiError('bad_request', 'Form posts must be urlencoded, multipart or JSON')
}

/**
 * The declared fields only: strings trimmed and dropped when empty, numbers parsed from numeric
 * strings (anything else stays a string and fails as `type`), booleans true for `on`, `true`
 * and `1` and false otherwise or when absent.
 */
function normalize(
  fields: Record<string, FieldDef>,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, def] of Object.entries(fields)) {
    let value = Object.hasOwn(values, name) ? values[name] : undefined
    if (typeof value === 'string') value = value.trim()
    if (def.kind === 'boolean') {
      out[name] =
        value === true ||
        value === 1 ||
        (typeof value === 'string' && TRUE_VALUES.has(value.toLowerCase()))
      continue
    }
    if (value === undefined || value === null || value === '') continue
    if (def.kind === 'number' && typeof value === 'string' && NUMERIC.test(value)) {
      const n = Number(value)
      if (Number.isFinite(n)) value = n
    }
    out[name] = value
  }
  return out
}

/** Field validation with required fields enforced; a required checkbox must be checked. */
function validate(fields: Record<string, FieldDef>, data: Record<string, unknown>): FieldError[] {
  const errors = validateFields(fields, data, { enforceRequired: true })
  for (const [name, def] of Object.entries(fields)) {
    if (def.kind === 'boolean' && def.required && data[name] === false) {
      errors.push({ path: name, code: 'required' })
    }
  }
  return errors
}
