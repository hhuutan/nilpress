import type { AuthConfig } from './config'
import { b64urlEncode, randomBytes, sha256Hex } from './encoding'

/**
 * The session cookie's name. The `__Host-` prefix makes browsers accept it only with `Secure`,
 * `Path=/` and no `Domain`, so a sibling subdomain cannot set or shadow it.
 */
export const SESSION_COOKIE = '__Host-np_session'

const DAY_MS = 86_400_000
const REFRESH_AFTER_MS = 3_600_000

/** A row of `SessionStore.resolveStatement`. */
export type SessionRow = {
  user_id: string
  last_seen_at: string
  expires_at: string
  absolute_expires_at: string
  /** The user's stored password, null without one: a re-authentication checks it. */
  password_hash: string | null
}

export class SessionStore {
  constructor(
    private db: D1Database,
    private auth: AuthConfig,
    private now: () => string,
  ) {}

  /** A new session: `expiresAt` is the idle expiry, `absoluteExpiresAt` the hard limit. */
  async create(
    userId: string,
  ): Promise<{ token: string; expiresAt: string; absoluteExpiresAt: string }> {
    const token = b64urlEncode(randomBytes(32))
    const now = this.now()
    const nowMs = Date.parse(now)
    const absolute = new Date(nowMs + this.auth.sessionMaxDays * DAY_MS).toISOString()
    const expiresAt = new Date(nowMs + this.auth.sessionIdleDays * DAY_MS).toISOString()
    await this.db
      .prepare(
        `INSERT INTO np_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, absolute_expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(await sha256Hex(token), userId, now, now, expiresAt, absolute)
      .run()
    return { token, expiresAt, absoluteExpiresAt: absolute }
  }

  /**
   * A new session of an enabled user as one statement, to share a batch: it inserts nothing
   * (`meta.changes` is 0) when the user is unknown or disabled.
   */
  async createStatement(userId: string): Promise<{
    token: string
    absoluteExpiresAt: string
    statement: D1PreparedStatement
  }> {
    const token = b64urlEncode(randomBytes(32))
    const now = this.now()
    const nowMs = Date.parse(now)
    const absolute = new Date(nowMs + this.auth.sessionMaxDays * DAY_MS).toISOString()
    const expiresAt = new Date(nowMs + this.auth.sessionIdleDays * DAY_MS).toISOString()
    const statement = this.db
      .prepare(
        `INSERT INTO np_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, absolute_expires_at)
         SELECT ?, id, ?, ?, ?, ? FROM np_users WHERE id = ? AND COALESCE(disabled, 0) = 0`,
      )
      .bind(await sha256Hex(token), now, now, expiresAt, absolute, userId)
    return { token, absoluteExpiresAt: absolute, statement }
  }

  /**
   * The statement that reads the session of `hash` (the SHA-256 hex of its token) with its user
   * and the user's stored password, when that user is enabled. `liveSession` reads its row.
   */
  resolveStatement(hash: string): D1PreparedStatement {
    return this.db
      .prepare(
        `SELECT s.user_id, s.last_seen_at, s.expires_at, s.absolute_expires_at, u.password_hash
         FROM np_sessions s JOIN np_users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND COALESCE(u.disabled, 0) = 0`,
      )
      .bind(hash)
  }

  /**
   * The session a `resolveStatement` row stands for: null without a row or once it expired.
   * `refresh` is the sliding refresh of its idle expiry, due at most hourly, else null.
   */
  liveSession(
    hash: string,
    row: SessionRow | null | undefined,
  ): { userId: string; refresh: D1PreparedStatement | null } | null {
    if (!row) return null
    const now = this.now()
    if (row.expires_at <= now || row.absolute_expires_at <= now) return null
    const due = Date.parse(now) - Date.parse(row.last_seen_at) > REFRESH_AFTER_MS
    return { userId: row.user_id, refresh: due ? this.refreshStatement(hash, row, now) : null }
  }

  /**
   * Marks the session `hash` seen at `now` and moves its idle expiry on from then, never past
   * its absolute limit.
   */
  refreshStatement(
    hash: string,
    row: Pick<SessionRow, 'absolute_expires_at'>,
    now: string = this.now(),
  ): D1PreparedStatement {
    const idleMs = Date.parse(now) + this.auth.sessionIdleDays * DAY_MS
    const expiresAt = new Date(Math.min(idleMs, Date.parse(row.absolute_expires_at))).toISOString()
    return this.db
      .prepare('UPDATE np_sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?')
      .bind(now, expiresAt, hash)
  }

  /** The user a live session belongs to, or null. Refreshes the idle expiry at most hourly. */
  async resolve(token: string): Promise<{ userId: string } | null> {
    const hash = await sha256Hex(token)
    const session = this.liveSession(hash, await this.resolveStatement(hash).first<SessionRow>())
    if (session === null) return null
    if (session.refresh !== null) await session.refresh.run()
    return { userId: session.userId }
  }

  async delete(token: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM np_sessions WHERE token_hash = ?')
      .bind(await sha256Hex(token))
      .run()
  }

  /** Deletes every session of a user, optionally keeping the one with this plaintext token. */
  async deleteForUser(userId: string, exceptToken?: string): Promise<void> {
    if (exceptToken === undefined) {
      await this.db.prepare('DELETE FROM np_sessions WHERE user_id = ?').bind(userId).run()
      return
    }
    await this.db
      .prepare('DELETE FROM np_sessions WHERE user_id = ? AND token_hash <> ?')
      .bind(userId, await sha256Hex(exceptToken))
      .run()
  }
}

const COOKIE_ATTRS = 'HttpOnly; Secure; SameSite=Lax; Path=/'

export function sessionCookie(token: string, expiresAt: string): string {
  return `${SESSION_COOKIE}=${token}; ${COOKIE_ATTRS}; Expires=${new Date(expiresAt).toUTCString()}`
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; ${COOKIE_ATTRS}; Max-Age=0`
}

export function readSessionCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === SESSION_COOKIE) return part.slice(eq + 1).trim() || null
  }
  return null
}
