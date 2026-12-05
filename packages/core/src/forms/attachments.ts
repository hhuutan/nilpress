import { ApiError } from '../api/errors'
import type { FieldError } from '../fields/types'
import { extensionFor } from '../media/sniff'
import type { TicketFile, TicketPayload } from '../media/tickets'
import { cleanFilename, contentDisposition, safeFilename } from '../media/urls'
import type { AttachmentsField, FormFieldDef, ResolvedForm } from './define'

/** A stored attachment, as the attachments field's JSON column lists it. */
export interface StoredAttachment {
  /** 1-based and unique within the submission (across its attachments fields). */
  n: number
  /** The `FORM_FILES` key: `forms/<form>/<submissionId>/<n>-<safe-filename>`. */
  key: string
  /** The sniffed type. */
  mime: string
  size: number
  /** The original file name, cleaned. */
  filename: string
}

/** Every type an attachments field may accept: the types `sniffType` recognises. */
export const ATTACHMENT_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/heic',
  'image/heif',
  'application/pdf',
])
/** Types served inline (sandboxed); every other attachment downloads. */
const INLINE_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp'])

export const ATTACHMENTS_MAX = 10
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
/**
 * The largest attachment budget of a form, Σ max × maxBytes over its attachments fields: what
 * one submission may store in `FORM_FILES`.
 */
export const FORM_ATTACHMENT_BUDGET = 25 * 1024 * 1024

export const isAttachments = (f: FormFieldDef): f is AttachmentsField => f.kind === 'attachments'

/** The attachments fields of a form, in field order. */
export function attachmentFields(form: ResolvedForm): [string, AttachmentsField][] {
  return Object.entries(form.fields).filter((e): e is [string, AttachmentsField] =>
    isAttachments(e[1]),
  )
}

/** The configuration problems of an attachments field. */
export function checkAttachmentsField(f: AttachmentsField, path: string, problems: string[]): void {
  if (!Number.isInteger(f.max) || f.max < 1 || f.max > ATTACHMENTS_MAX) {
    problems.push(`${path}: max must be an integer from 1 to ${ATTACHMENTS_MAX}`)
  }
  if (!Number.isInteger(f.maxBytes) || f.maxBytes < 1 || f.maxBytes > ATTACHMENT_MAX_BYTES) {
    problems.push(`${path}: maxBytes must be an integer from 1 to ${ATTACHMENT_MAX_BYTES}`)
  }
  if (!Array.isArray(f.accept) || f.accept.length === 0) {
    problems.push(`${path}: accept must list at least one type`)
    return
  }
  for (const type of f.accept) {
    if (!ATTACHMENT_TYPES.has(type)) {
      problems.push(`${path}: "${type}" cannot be accepted (one of ${[...ATTACHMENT_TYPES]})`)
    }
  }
}

/** A problem when the attachments fields of a form allow more than 25 MB in total. */
export function checkAttachmentBudget(
  fields: Record<string, FormFieldDef>,
  at: string,
  problems: string[],
): void {
  let total = 0
  for (const f of Object.values(fields)) if (isAttachments(f)) total += f.max * f.maxBytes
  if (total > FORM_ATTACHMENT_BUDGET) {
    problems.push(
      `${at}: its attachments allow ${total} bytes (Σ max × maxBytes), more than ` +
        `${FORM_ATTACHMENT_BUDGET}`,
    )
  }
}

/**
 * The `FORM_FILES` bucket, the private bucket of form attachments (never `MEDIA`); without the
 * binding, one `console.error` and a 500.
 */
export function formFilesBucket(bucket: R2Bucket | undefined): R2Bucket {
  if (bucket === undefined) {
    console.error(
      'Nilpress: the FORM_FILES R2 bucket binding is missing; form attachments cannot be ' +
        'stored, served or deleted',
    )
    throw new ApiError('internal', 'Internal error')
  }
  return bucket
}

const invalidUpload = (details: FieldError[]) =>
  new ApiError('validation_failed', 'The attachments are invalid', { details })

/**
 * The files of a ticket request, `[{ field, filename, size }]`, as the ticket lists them:
 * numbered from 1 in order, each named `<n>-<safe filename>` (the last segment of its key).
 * A `validation_failed` (422) names each field with a problem, once: an unknown field
 * (`unknown_field`), more than its `max` files (`too_many`), a size that is not a whole number
 * of bytes from 1 (`type`) or over its `maxBytes` (`max_length`). No file at all is a 422 on
 * `files` (`required`).
 */
export function ticketFiles(form: ResolvedForm, declared: unknown): TicketFile[] {
  if (!Array.isArray(declared) || declared.length === 0) {
    throw invalidUpload([{ path: 'files', code: Array.isArray(declared) ? 'required' : 'type' }])
  }
  const fields = new Map(attachmentFields(form))
  const counts = new Map<string, number>()
  const errors = new Map<string, FieldError['code']>()
  const fail = (path: string, code: FieldError['code']) => {
    if (!errors.has(path)) errors.set(path, code)
  }
  const files: TicketFile[] = []
  for (const item of declared) {
    const o = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
    const name = typeof o.field === 'string' ? o.field : ''
    const field = fields.get(name)
    if (field === undefined) {
      fail(name === '' ? 'files' : name, 'unknown_field')
      continue
    }
    const count = (counts.get(name) ?? 0) + 1
    counts.set(name, count)
    if (count > field.max) fail(name, 'too_many')
    const size = o.size
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1) fail(name, 'type')
    else if (size > field.maxBytes) fail(name, 'max_length')
    const filename = cleanFilename(typeof o.filename === 'string' ? o.filename : '')
    const n = files.length + 1
    files.push({
      name: `${n}-${safeFilename(filename, null)}`,
      size: size as number,
      kind: 'file',
      field: name,
      filename,
    })
  }
  if (errors.size > 0) {
    throw invalidUpload([...errors].map(([path, code]) => ({ path, code })))
  }
  return files
}

/** The `FORM_FILES` prefix of the files of submission `id` of form `form`. */
export const attachmentPrefix = (form: string, id: string) => `forms/${form}/${id}/`

/**
 * The stored attachments of a ticket's files, from one listing of the submission's prefix
 * (`customMetadata` included), for each attachments field's column; with a field error each:
 * a file of a field the form does not have (`unknown_field`), none when required (`required`),
 * more than `max` (`too_many`), a file that was not sent (`required`), whose size is not the
 * declared one (`max_length`), or whose stored type (as the upload sniffed it) the field does
 * not accept (`type`).
 */
export function checkAttachments(
  form: ResolvedForm,
  ticket: TicketPayload | null,
  listed: readonly R2Object[],
): { stored: Record<string, StoredAttachment[]>; errors: FieldError[] } {
  const prefix = ticket === null ? '' : attachmentPrefix(form.name, ticket.id)
  const objects = new Map(listed.map((o) => [o.key, o]))
  const stored: Record<string, StoredAttachment[]> = {}
  const errors: FieldError[] = []
  const fields = attachmentFields(form)
  // A file of a field the form no longer has (its config changed since the ticket).
  for (const file of ticket?.files ?? []) {
    if (!fields.some(([name]) => name === file.field)) {
      errors.push({ path: file.field ?? file.name, code: 'unknown_field' })
      break
    }
  }
  for (const [name, field] of fields) {
    const files = (ticket?.files ?? []).filter((f) => f.field === name)
    const error = checkField(field, files)
    if (error !== null) {
      errors.push({ path: name, code: error })
      continue
    }
    const list: StoredAttachment[] = []
    for (const file of files) {
      const key = prefix + file.name
      const object = objects.get(key)
      const mime = object?.customMetadata?.type ?? ''
      const code =
        object === undefined
          ? 'required'
          : object.size !== file.size
            ? 'max_length'
            : !field.accept.includes(mime)
              ? 'type'
              : null
      if (code !== null) {
        errors.push({ path: name, code })
        break
      }
      list.push({
        n: Number.parseInt(file.name, 10),
        key,
        mime,
        size: file.size,
        filename: file.filename || file.name.replace(/^\d+-/, ''),
      })
    }
    if (list.length === files.length && list.length > 0) stored[name] = list
  }
  return { stored, errors }
}

function checkField(field: AttachmentsField, files: TicketFile[]): FieldError['code'] | null {
  if (files.length === 0) return field.required ? 'required' : null
  if (files.length > field.max) return 'too_many'
  if (files.some((f) => f.size > field.maxBytes)) return 'max_length'
  return null
}

/**
 * The R2 metadata of an attachment stored as `type`: never cached, and the type again in
 * `customMetadata.type`, which the submission reads back from its listing.
 */
export function attachmentMetadata(type: string): {
  httpMetadata: R2HTTPMetadata
  customMetadata: Record<string, string>
} {
  return {
    httpMetadata: { contentType: type, cacheControl: 'private, no-store' },
    customMetadata: { type },
  }
}

/** Uploads swept per call at most (each costs one R2 listing). */
const MAX_SWEEP = 100
/** Keys `R2Bucket.delete` takes per call. */
const DELETE_BATCH = 1000

/**
 * Removes up to `limit` (1 to 100) form uploads whose pending row expired by `now`, oldest
 * first: the objects under each one's prefix (one R2 listing per upload, then the deletes),
 * then the rows. `more` is true when others are left. Objects go first: when that fails the
 * rows stay, and the next sweep tries again.
 *
 * `record(more)` is a statement for `aux` that rides in the batch deleting the rows (nothing is
 * written when no upload is due); `recorded` says it was written.
 */
export async function sweepExpiredFormUploads(
  aux: D1Database,
  bucket: R2Bucket,
  now: string,
  limit: number,
  record?: (more: boolean) => D1PreparedStatement,
): Promise<{ removed: number; more: boolean; recorded?: true }> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SWEEP) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_SWEEP}`)
  }
  const { results } = await aux
    .prepare(
      'SELECT submission_id, form FROM np_form_uploads_pending WHERE expires_at <= ? ' +
        'ORDER BY expires_at, submission_id LIMIT ?',
    )
    .bind(now, limit + 1)
    .all<{ submission_id: string; form: string }>()
  const due = results.slice(0, limit)
  if (due.length === 0) return { removed: 0, more: false }
  const listings = await Promise.all(
    due.map((r) => bucket.list({ prefix: attachmentPrefix(r.form, r.submission_id) })),
  )
  const keys = listings.flatMap((l) => l.objects.map((o) => o.key))
  for (let i = 0; i < keys.length; i += DELETE_BATCH) {
    await bucket.delete(keys.slice(i, i + DELETE_BATCH))
  }
  const more = results.length > limit
  const remove = aux
    .prepare(
      'DELETE FROM np_form_uploads_pending WHERE submission_id IN (SELECT value FROM json_each(?))',
    )
    .bind(JSON.stringify(due.map((r) => r.submission_id)))
  if (record === undefined) await remove.run()
  else await aux.batch([remove, record(more)])
  return { removed: due.length, more, ...(record === undefined ? {} : { recorded: true as const }) }
}

/** Deletes the objects of `stored` by their keys; a failure is logged, never thrown. */
export async function removeAttachments(
  bucket: R2Bucket,
  stored: readonly StoredAttachment[],
): Promise<void> {
  const keys = stored.map((s) => s.key)
  if (keys.length === 0) return
  try {
    await bucket.delete(keys)
  } catch (err) {
    console.error(`Nilpress: could not delete form attachments ${keys.join(', ')}`, err)
  }
}

/** The stored attachments of a column value: the JSON list, else none. */
export function parseAttachments(value: unknown): StoredAttachment[] {
  if (typeof value !== 'string') return []
  try {
    const list: unknown = JSON.parse(value)
    return Array.isArray(list) ? (list as StoredAttachment[]) : []
  } catch {
    return []
  }
}

/**
 * The response for an attachment: JPEG, PNG and WebP inline with their stored type, anything
 * else as a download; always sandboxed, `nosniff` and never cached.
 */
export function attachmentResponse(stored: StoredAttachment, object: R2ObjectBody): Response {
  const headers = new Headers({
    'Content-Type': stored.mime,
    'Content-Length': String(object.size),
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  })
  if (!INLINE_TYPES.has(stored.mime)) {
    // The key's file name without its `<n>-`, with the extension of the stored (sniffed) type.
    const name = stored.key.slice(stored.key.lastIndexOf('/') + 1).replace(/^\d+-/, '')
    const file = safeFilename(name, extensionFor(stored.mime))
    headers.set('Content-Disposition', contentDisposition(stored.filename, file))
  }
  return new Response(object.body, { status: 200, headers })
}
