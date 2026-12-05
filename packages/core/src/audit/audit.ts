import { ApiError } from '../api/errors'
import { ConfigError } from '../content/resolve'
import type { DomainEvent } from '../events/types'
import { newId } from '../util/id'

/** One row of `np_audit_log`, before it is written. */
export interface AuditRow {
  id: string
  at: string
  actor: string | null
  action: string
  targetType: string
  targetId: string | null
  /** Never holds passwords, secrets, tokens or form field values. */
  summary: Record<string, unknown>
}

/** An audit row as the API returns it. */
export interface AuditEntry {
  id: string
  at: string
  actor: string | null
  action: string
  targetType: string
  targetId: string | null
  summary: Record<string, unknown>
}

const row = (
  at: string,
  actor: string | null,
  e: DomainEvent,
  targetType: string,
  targetId: string | null,
  summary: Record<string, unknown>,
): AuditRow => ({ id: newId(), at, actor, action: e.type, targetType, targetId, summary })

/** The audit row of an event, or `null` for events that are not audited. */
export function auditRowFor(e: DomainEvent, at: string): AuditRow | null {
  switch (e.type) {
    case 'entry.afterSave':
      return row(at, e.actor, e, `entry:${e.collection}`, e.id, {
        locales: e.locales,
        ...(e.fields === undefined ? {} : { fields: e.fields }),
      })
    case 'entry.reviewRequested':
    case 'entry.afterPublish':
    case 'entry.afterUnpublish':
    case 'entry.afterDelete':
      return row(at, e.actor, e, `entry:${e.collection}`, e.id, { locales: e.locales })
    case 'media.uploaded':
    case 'media.updated':
      return row(at, e.actor, e, 'media', e.id, {})
    case 'media.deleted':
      return row(at, e.actor, e, 'media', e.id, { force: e.force === true })
    case 'form.submitted':
      return row(at, null, e, `form:${e.form}`, e.id, {})
    case 'form.updated':
    case 'form.deleted':
      return row(at, e.actor, e, `form:${e.form}`, e.id, {})
    case 'auth.login':
      return row(at, e.userId, e, 'auth', e.userId, { method: e.method })
    case 'auth.logout':
      return row(at, e.userId, e, 'auth', e.userId, {})
    case 'user.changed':
      return row(at, e.actor, e, 'user', e.id, { action: e.action })
    case 'role.changed':
      return row(at, e.actor, e, 'role', e.id, { action: e.action })
    case 'token.changed':
      return row(at, e.actor, e, 'token', e.id, { action: e.action })
    case 'redirect.changed':
      return row(at, e.actor, e, 'redirect', e.from, { action: e.action })
    case 'site.pathsChanged':
      return null
  }
}

const INSERT =
  'INSERT INTO np_audit_log (id, at, actor, action, target_type, target_id, summary) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?)'

/** The statement that inserts `r`. */
export function auditStatement(db: D1Database, r: AuditRow): D1PreparedStatement {
  return db
    .prepare(INSERT)
    .bind(r.id, r.at, r.actor, r.action, r.targetType, r.targetId, JSON.stringify(r.summary))
}

export interface AuditQuery {
  targetType?: string | undefined
  targetId?: string | undefined
  actor?: string | undefined
  /** `<at>,<id>`: only rows older than this position. */
  before?: string | undefined
  limit?: number | undefined
}

type DbRow = {
  id: string
  at: string
  actor: string | null
  action: string
  target_type: string
  target_id: string | null
  summary: string | null
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

/** Reads the audit log, newest first. */
export class AuditStore {
  constructor(private readonly db: D1Database) {}

  async list(q: AuditQuery): Promise<{ items: AuditEntry[]; next: string | null }> {
    const limit = q.limit ?? DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new ApiError('bad_request', `limit must be an integer between 1 and ${MAX_LIMIT}`)
    }
    const where: string[] = []
    const params: unknown[] = []
    if (q.targetType !== undefined) {
      where.push('target_type = ?')
      params.push(q.targetType)
    }
    if (q.targetId !== undefined) {
      where.push('target_id = ?')
      params.push(q.targetId)
    }
    if (q.actor !== undefined) {
      where.push('actor = ?')
      params.push(q.actor)
    }
    if (q.before !== undefined) {
      const at = q.before.indexOf(',')
      if (at < 1) throw new ApiError('bad_request', 'before must be "<at>,<id>"')
      // A row value: SQLite seeks the (at, id) index to it, where the OR form scans.
      where.push('(at, id) < (?, ?)')
      const [ts, id] = [q.before.slice(0, at), q.before.slice(at + 1)]
      params.push(ts, id)
    }
    const sql =
      'SELECT * FROM np_audit_log' +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ' ORDER BY at DESC, id DESC LIMIT ?'
    const { results } = await this.db
      .prepare(sql)
      .bind(...params, limit + 1)
      .all<DbRow>()
    const page = results.slice(0, limit)
    const last = page[page.length - 1]
    return {
      items: page.map((r) => ({
        id: r.id,
        at: r.at,
        actor: r.actor,
        action: r.action,
        targetType: r.target_type,
        targetId: r.target_id,
        summary: r.summary === null ? {} : JSON.parse(r.summary),
      })),
      next: results.length > limit && last !== undefined ? `${last.at},${last.id}` : null,
    }
  }
}

const DAY_MS = 86_400_000

/**
 * Delete at most `limit` audit rows older than `retentionDays` before `at` (an ISO timestamp),
 * in one statement. `more` says the batch was full, so older rows may remain.
 */
export async function pruneAuditLog(
  db: D1Database,
  at: string,
  retentionDays: number,
  limit: number,
): Promise<{ deleted: number; more: boolean }> {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new ConfigError(['retentionDays must be a positive integer'])
  }
  const cutoff = new Date(Date.parse(at) - retentionDays * DAY_MS).toISOString()
  const res = await db
    .prepare(
      'DELETE FROM np_audit_log WHERE rowid IN ' +
        '(SELECT rowid FROM np_audit_log WHERE at < ? LIMIT ?)',
    )
    .bind(cutoff, limit)
    .run()
  const deleted = res.meta.changes
  return { deleted, more: deleted >= limit }
}
