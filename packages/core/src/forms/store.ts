import { ApiError } from '../api/errors'
import type { DomainEvent } from '../events/types'
import { newId } from '../util/id'
import { ident, idents } from '../util/ident'
import {
  attachmentFields,
  formFilesBucket,
  parseAttachments,
  removeAttachments,
} from './attachments'
import type { ResolvedForm } from './define'

/**
 * A stored form submission. `data` holds every field of the form, `null` when empty; an
 * attachments field holds its `StoredAttachment` list.
 */
export interface Submission {
  id: string
  createdAt: string
  status: string
  note: string | null
  page: string | null
  country: string | null
  data: Record<string, unknown>
}

export interface SubmissionQuery {
  status?: string | undefined
  /** `<created_at>,<id>`: only submissions older than this position. */
  before?: string | undefined
  limit?: number | undefined
}

export interface SubmissionStoreOptions {
  now: () => string
  /**
   * Receives `form.updated` and `form.deleted` (which also write their audit rows). Required, so
   * no store drops them; a store that only creates or reads may pass a no-op.
   */
  emit: (e: DomainEvent) => void
  /** The `FORM_FILES` bucket; needed to delete submissions of forms with attachments. */
  files?: R2Bucket | undefined
}

type Row = Record<string, unknown> & {
  id: string
  created_at: string
  status: string
  note: string | null
  page: string | null
  country: string | null
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
export const NOTE_MAX = 5000

const invalid = (path: string, code: string) =>
  new ApiError('validation_failed', 'The change is invalid', { details: [{ path, code }] })

/**
 * A field value as its column holds it: booleans as 0/1, attachment lists as JSON, absent
 * values and empty lists as NULL.
 */
function toColumn(value: unknown): unknown {
  if (value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (Array.isArray(value)) return value.length === 0 ? null : JSON.stringify(value)
  return value
}

function toSubmission(form: ResolvedForm, row: Row): Submission {
  const data: Record<string, unknown> = {}
  for (const [name, field] of Object.entries(form.fields)) {
    const value = row[name] ?? null
    if (value === null) data[name] = null
    else if (field.kind === 'boolean') data[name] = value === 1
    else if (field.kind === 'attachments') data[name] = parseAttachments(value)
    else data[name] = value
  }
  return {
    id: row.id,
    createdAt: row.created_at,
    status: row.status,
    note: row.note,
    page: row.page,
    country: row.country,
    data,
  }
}

/** The submissions of public forms, one `f_<name>` table per form. */
export class SubmissionStore {
  constructor(
    private readonly db: D1Database,
    private readonly opts: SubmissionStoreOptions,
  ) {}

  /**
   * Stores a validated submission in the form's first status, under `id` (a new one by
   * default).
   */
  async create(
    form: ResolvedForm,
    data: Record<string, unknown>,
    meta: { page: string | null; country: string | null },
    id: string = newId(),
  ): Promise<Submission> {
    const { sql, values } = this.insert(form, data, meta, id)
    const row = await this.db
      .prepare(`${sql} VALUES (${values.map(() => '?').join(', ')}) RETURNING *`)
      .bind(...values)
      .first<Row>()
    if (row === null) throw new Error(`Insert into ${form.table} returned no row`)
    return toSubmission(form, row)
  }

  /**
   * Stores a validated submission whose attachments came with a ticket, under the ticket's
   * submission `id`, and claims the ticket: one batch inserts the row only while the upload is
   * pending (`np_form_uploads_pending`, same database) for this form with this ticket hash,
   * then deletes that pending row. `null`, with nothing written, when there was no such row:
   * the ticket was used already (or swept).
   */
  async createClaimed(
    form: ResolvedForm,
    data: Record<string, unknown>,
    meta: { page: string | null; country: string | null },
    id: string,
    ticketHash: string,
  ): Promise<Submission | null> {
    const { sql, values } = this.insert(form, data, meta, id)
    const pending = 'submission_id = ? AND form = ? AND ticket_hash = ?'
    const claim = [id, form.name, ticketHash]
    const [inserted, deleted] = await this.db.batch<Row>([
      this.db
        .prepare(
          `${sql} SELECT ${values.map(() => '?').join(', ')} WHERE EXISTS ` +
            `(SELECT 1 FROM np_form_uploads_pending WHERE ${pending}) RETURNING *`,
        )
        .bind(...values, ...claim),
      this.db.prepare(`DELETE FROM np_form_uploads_pending WHERE ${pending}`).bind(...claim),
    ])
    const row = inserted?.results[0]
    if (row === undefined || deleted?.meta.changes !== 1) return null
    return toSubmission(form, row)
  }

  /** The `INSERT INTO <table> (<columns>)` of a submission, and its values in column order. */
  private insert(
    form: ResolvedForm,
    data: Record<string, unknown>,
    meta: { page: string | null; country: string | null },
    id: string,
  ): { sql: string; values: unknown[] } {
    const fields = Object.keys(form.fields)
    const columns = ['id', 'created_at', 'status', 'page', 'country', ...fields]
    const values = [
      id,
      this.opts.now(),
      form.initialStatus,
      meta.page,
      meta.country,
      ...fields.map((f) => toColumn(data[f])),
    ]
    return { sql: `INSERT INTO ${ident(form.table)} (${idents(columns)})`, values }
  }

  async get(form: ResolvedForm, id: string): Promise<Submission | null> {
    const row = await this.db
      .prepare(`SELECT * FROM ${ident(form.table)} WHERE id = ?`)
      .bind(id)
      .first<Row>()
    return row === null ? null : toSubmission(form, row)
  }

  /** Newest first, by `(created_at, id)`; `next` continues after the last item. */
  async list(
    form: ResolvedForm,
    q: SubmissionQuery = {},
  ): Promise<{ items: Submission[]; next: string | null }> {
    const limit = q.limit ?? DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new ApiError('bad_request', `limit must be an integer between 1 and ${MAX_LIMIT}`)
    }
    return this.page(form, q, limit)
  }

  /** One keyset page of at most `limit` submissions (no range check: for the CSV export). */
  async page(
    form: ResolvedForm,
    q: SubmissionQuery,
    limit: number,
  ): Promise<{ items: Submission[]; next: string | null }> {
    const where: string[] = []
    const params: unknown[] = []
    if (q.status !== undefined) {
      where.push('status = ?')
      params.push(q.status)
    }
    if (q.before !== undefined) {
      const at = q.before.indexOf(',')
      if (at < 1) throw new ApiError('bad_request', 'before must be "<created_at>,<id>"')
      const [ts, id] = [q.before.slice(0, at), q.before.slice(at + 1)]
      // A row value: SQLite seeks the (created_at, id) index to it, where the OR form scans.
      where.push('(created_at, id) < (?, ?)')
      params.push(ts, id)
    }
    const sql =
      `SELECT * FROM ${ident(form.table)}` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ' ORDER BY created_at DESC, id DESC LIMIT ?'
    const { results } = await this.db
      .prepare(sql)
      .bind(...params, limit + 1)
      .all<Row>()
    const page = results.slice(0, limit)
    const last = page[page.length - 1]
    return {
      items: page.map((r) => toSubmission(form, r)),
      next: results.length > limit && last !== undefined ? `${last.created_at},${last.id}` : null,
    }
  }

  /**
   * Changes the status (a declared one) and/or the internal note (at most 5000 characters,
   * `null` clears it); emits `form.updated`. `null` when there is no such submission.
   */
  async update(
    form: ResolvedForm,
    id: string,
    patch: { status?: string; note?: string | null },
    actor: string | null,
  ): Promise<Submission | null> {
    const sets: string[] = []
    const params: unknown[] = []
    if (patch.status !== undefined) {
      if (typeof patch.status !== 'string' || !Object.hasOwn(form.statuses, patch.status)) {
        throw invalid('status', 'enum')
      }
      sets.push('status = ?')
      params.push(patch.status)
    }
    if (patch.note !== undefined) {
      if (patch.note !== null && typeof patch.note !== 'string') throw invalid('note', 'type')
      if (patch.note !== null && patch.note.length > NOTE_MAX) throw invalid('note', 'max_length')
      sets.push('note = ?')
      params.push(patch.note)
    }
    if (sets.length === 0) return this.get(form, id)
    const row = await this.db
      .prepare(`UPDATE ${ident(form.table)} SET ${sets.join(', ')} WHERE id = ? RETURNING *`)
      .bind(...params, id)
      .first<Row>()
    if (row === null) return null
    this.opts.emit({ type: 'form.updated', form: form.name, id, actor })
    return toSubmission(form, row)
  }

  /**
   * Deletes a submission and emits `form.deleted`; `false` when there was none. Its attachments
   * are deleted from `FORM_FILES` by the keys the deleted row lists (never by prefix), after the
   * row: a crash in between leaves unreachable objects, never a row pointing at missing files.
   * A failed object delete is logged. A form with attachments needs the bucket: without it
   * nothing is deleted (one `console.error`, a 500).
   */
  async delete(form: ResolvedForm, id: string, actor: string | null): Promise<boolean> {
    const fields = attachmentFields(form)
    const bucket = fields.length === 0 ? null : formFilesBucket(this.opts.files)
    const row = await this.db
      .prepare(`DELETE FROM ${ident(form.table)} WHERE id = ? RETURNING *`)
      .bind(id)
      .first<Row>()
    if (row === null) return false
    if (bucket !== null) {
      await removeAttachments(
        bucket,
        fields.flatMap(([name]) => parseAttachments(row[name])),
      )
    }
    this.opts.emit({ type: 'form.deleted', form: form.name, id, actor })
    return true
  }

  /** The number of submissions in each declared status (0 when none), in one query. */
  async counts(form: ResolvedForm): Promise<Record<string, number>> {
    const out: Record<string, number> = {}
    for (const key of Object.keys(form.statuses)) out[key] = 0
    const { results } = await this.db
      .prepare(`SELECT status, count(*) AS n FROM ${ident(form.table)} GROUP BY status`)
      .all<{ status: string; n: number }>()
    for (const r of results) if (Object.hasOwn(out, r.status)) out[r.status] = r.n
    return out
  }
}
