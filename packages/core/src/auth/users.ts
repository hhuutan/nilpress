import { RepoError } from '../content/types'
import { newId } from '../util/id'
import type { AuthConfig } from './config'
import { sha256Hex } from './encoding'
import { type Credential, checkCredential, makeVerifier } from './password'
import type { User } from './user'

export type { User } from './user'

export type UserCreateInput = {
  email: string
  name?: string | null
  /** The client-derived password key and its salt; none for a passkey-only user. */
  credential?: Credential
  roles: string[]
}

/** The pepper (`NILPRESS_PASSWORD_PEPPER`) that keys a new password verifier; none for unpeppered. */
export type PepperOption = { pepper?: string | undefined }

export type UserUpdateInput = {
  email?: string
  name?: string | null
  disabled?: boolean
  roles?: string[]
}

type Issue = { path: string; code: string }
type UserRow = {
  id: string
  email: string
  name: string | null
  password_hash: string | null
  disabled: number | null
  created_at: string
  updated_at: string
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const EMAIL_MAX = 254
const USER_COLUMNS = 'id, email, name, password_hash, disabled, created_at, updated_at'

/**
 * Fails the batch it ends (and so rolls it back) when no enabled user holds `owner`:
 * `json('...')` on a non-JSON string raises "malformed JSON".
 */
const LAST_OWNER_GUARD = `SELECT CASE WHEN (SELECT count(*) FROM np_user_roles ur JOIN np_users u ON u.id = ur.user_id
  WHERE ur.role_id = 'owner' AND COALESCE(u.disabled, 0) = 0) = 0
  THEN json('last-owner-guard') ELSE 0 END`

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

export function checkEmail(email: unknown, issues: Issue[]): string {
  if (typeof email !== 'string') {
    issues.push({ path: 'email', code: 'type' })
    return ''
  }
  const normalized = normalizeEmail(email)
  if (normalized.length > EMAIL_MAX) issues.push({ path: 'email', code: 'max_length' })
  else if (!EMAIL.test(normalized)) issues.push({ path: 'email', code: 'pattern' })
  return normalized
}

function throwIfInvalid(issues: Issue[]): void {
  if (issues.length > 0) throw new RepoError('validation_failed', 'Invalid user', issues)
}

/** A user's password hash; null for a user without a password (passkey-only) or an unknown id. */
export async function passwordHashOf(db: D1Database, userId: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT password_hash FROM np_users WHERE id = ?')
    .bind(userId)
    .first<{ password_hash: string | null }>()
  return row?.password_hash ?? null
}

/**
 * Users and their role assignments (`np_users`, `np_user_roles`). The auth config is not read
 * since passwords are derived by clients; the parameter keeps the constructor's signature.
 */
export class UserStore {
  constructor(
    private readonly db: D1Database,
    _auth: AuthConfig,
    private readonly now: () => string,
  ) {}

  async create(input: UserCreateInput, { pepper }: PepperOption = {}): Promise<User> {
    const issues: Issue[] = []
    const email = checkEmail(input.email, issues)
    if (input.name !== undefined && input.name !== null && typeof input.name !== 'string') {
      issues.push({ path: 'name', code: 'type' })
    }
    const credential =
      input.credential === undefined
        ? null
        : checkCredential(input.credential, 'credential', issues)
    const roles = await this.checkRoles(input.roles, issues)
    throwIfInvalid(issues)

    const id = newId()
    const ts = this.now()
    const name = input.name ?? null
    const hash =
      credential === null ? null : await makeVerifier(credential.key, credential.salt, pepper)
    await this.commit([
      this.db
        .prepare(`INSERT INTO np_users (${USER_COLUMNS}) VALUES (?, ?, ?, ?, 0, ?, ?)`)
        .bind(id, email, name, hash, ts, ts),
      ...this.roleInserts(id, roles),
    ])
    return { id, email, name, disabled: false, roles, createdAt: ts, updatedAt: ts }
  }

  async get(id: string): Promise<User | null> {
    const found = await this.find('id', id)
    return found ? toUser(found.row, found.roles) : null
  }

  /** Look a user up by email (normalized like `create`), including the password hash. */
  async getByEmail(email: string): Promise<(User & { passwordHash: string | null }) | null> {
    const found = await this.find('email', normalizeEmail(email))
    return found
      ? { ...toUser(found.row, found.roles), passwordHash: found.row.password_hash }
      : null
  }

  async list(): Promise<User[]> {
    const [users, roles] = await this.db.batch([
      this.db.prepare(`SELECT ${USER_COLUMNS} FROM np_users ORDER BY email`),
      this.db.prepare('SELECT user_id, role_id FROM np_user_roles ORDER BY role_id'),
    ])
    const byUser = new Map<string, string[]>()
    for (const r of (roles?.results ?? []) as { user_id: string; role_id: string }[]) {
      const list = byUser.get(r.user_id) ?? []
      list.push(r.role_id)
      byUser.set(r.user_id, list)
    }
    return ((users?.results ?? []) as UserRow[]).map((u) => toUser(u, byUser.get(u.id) ?? []))
  }

  /**
   * Update a user. A change of roles or a disable fails with `conflict` if it would leave no
   * enabled owner.
   */
  async update(id: string, input: UserUpdateInput): Promise<User> {
    const current = await this.get(id)
    if (!current) throw new RepoError('not_found', 'User not found')

    const issues: Issue[] = []
    const email = input.email === undefined ? current.email : checkEmail(input.email, issues)
    if (input.name !== undefined && input.name !== null && typeof input.name !== 'string') {
      issues.push({ path: 'name', code: 'type' })
    }
    if (input.disabled !== undefined && typeof input.disabled !== 'boolean') {
      issues.push({ path: 'disabled', code: 'type' })
    }
    const roles = input.roles === undefined ? null : await this.checkRoles(input.roles, issues)
    throwIfInvalid(issues)

    const name = input.name === undefined ? current.name : input.name
    const disabled = input.disabled ?? current.disabled
    const stmts = [
      this.db
        .prepare(
          'UPDATE np_users SET email = ?, name = ?, disabled = ?, updated_at = ? WHERE id = ?',
        )
        .bind(email, name, disabled ? 1 : 0, this.now(), id),
    ]
    if (roles !== null) {
      stmts.push(
        this.db.prepare('DELETE FROM np_user_roles WHERE user_id = ?').bind(id),
        ...this.roleInserts(id, roles),
      )
    }
    if ((roles !== null || input.disabled === true) && (await this.hasEnabledOwner())) {
      stmts.push(this.db.prepare(LAST_OWNER_GUARD))
    }
    await this.commit(stmts)
    return (await this.get(id)) as User
  }

  /**
   * Sets a user's password from a client-derived credential. With `keepSession` (the plaintext
   * token of the session making a self-service change), every other session of the user ends
   * in the same batch; API tokens and passkeys are kept.
   */
  async setPassword(
    id: string,
    credential: Credential,
    { pepper, keepSession }: PepperOption & { keepSession?: string } = {},
  ): Promise<void> {
    const hash = await this.verifierOf(credential, pepper)
    const update = this.db
      .prepare('UPDATE np_users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .bind(hash, this.now(), id)
    const [result] = await this.db.batch(
      keepSession === undefined
        ? [update]
        : [
            update,
            this.db
              .prepare('DELETE FROM np_sessions WHERE user_id = ? AND token_hash <> ?')
              .bind(id, await sha256Hex(keepSession)),
          ],
    )
    if ((result?.meta.changes ?? 0) === 0) throw new RepoError('not_found', 'User not found')
  }

  /**
   * An admin password reset, for account recovery: sets the password and, in the same batch,
   * deletes every session, revokes every API token and deletes every passkey of the user, so
   * nothing an attacker may have added survives. A self-service change uses `setPassword`.
   */
  async resetPassword(
    id: string,
    credential: Credential,
    { pepper }: PepperOption = {},
  ): Promise<void> {
    const hash = await this.verifierOf(credential, pepper)
    const ts = this.now()
    const [result] = await this.db.batch([
      this.db
        .prepare('UPDATE np_users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .bind(hash, ts, id),
      this.db.prepare('DELETE FROM np_sessions WHERE user_id = ?').bind(id),
      this.db
        .prepare('UPDATE np_api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?')
        .bind(ts, id),
      this.db.prepare('DELETE FROM np_passkeys WHERE user_id = ?').bind(id),
    ])
    if ((result?.meta.changes ?? 0) === 0) throw new RepoError('not_found', 'User not found')
  }

  /**
   * The statement that replaces the stored password `from` with `to` (the same password, now
   * peppered), unless it changed meanwhile. Leaves `updated_at` alone.
   */
  rehashStatement(id: string, from: string, to: string): D1PreparedStatement {
    return this.db
      .prepare('UPDATE np_users SET password_hash = ? WHERE id = ? AND password_hash = ?')
      .bind(to, id, from)
  }

  /** The stored verifier of a credential, or a `validation_failed` error naming `credential`. */
  private async verifierOf(credential: Credential, pepper: string | undefined): Promise<string> {
    const issues: Issue[] = []
    const checked = checkCredential(credential, 'credential', issues)
    throwIfInvalid(issues)
    const { key, salt } = checked as Credential
    return makeVerifier(key, salt, pepper)
  }

  /** Delete a user with their role assignments, sessions, API tokens and passkeys. */
  async delete(id: string): Promise<void> {
    const current = await this.get(id)
    if (!current) throw new RepoError('not_found', 'User not found')
    const stmts = ['np_user_roles', 'np_sessions', 'np_api_tokens', 'np_passkeys'].map((table) =>
      this.db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(id),
    )
    stmts.push(this.db.prepare('DELETE FROM np_users WHERE id = ?').bind(id))
    if (await this.hasEnabledOwner()) stmts.push(this.db.prepare(LAST_OWNER_GUARD))
    await this.commit(stmts)
  }

  /** The union of the user's role permissions; empty for a disabled or unknown user. */
  async permissionsOf(id: string): Promise<Set<string>> {
    const { results } = await this.permissionsStatement({ id }).all<{ permission: string }>()
    return permissionSet(results)
  }

  /**
   * The statement that reads what `permissionsOf` returns, of the user with this id, or of the
   * owner of a session (by the SHA-256 hex of its token) or of an API token (by its id), so it
   * can share a batch with the read of that session or token. `permissionSet` reads its rows.
   */
  permissionsStatement(
    user: { id: string } | { sessionHash: string } | { tokenId: string },
  ): D1PreparedStatement {
    const [who, value] =
      'id' in user
        ? ['?', user.id]
        : 'sessionHash' in user
          ? ['(SELECT user_id FROM np_sessions WHERE token_hash = ?)', user.sessionHash]
          : ['(SELECT user_id FROM np_api_tokens WHERE id = ?)', user.tokenId]
    return this.db
      .prepare(
        'SELECT DISTINCT rp.permission FROM np_users u ' +
          'JOIN np_user_roles ur ON ur.user_id = u.id ' +
          'JOIN np_role_permissions rp ON rp.role_id = ur.role_id ' +
          `WHERE u.id = ${who} AND COALESCE(u.disabled, 0) = 0`,
      )
      .bind(value)
  }

  /**
   * The two statements that read a user by id with their roles, so they can share a batch;
   * `readUser` turns their results into the user, or null.
   */
  getStatements(id: string): D1PreparedStatement[] {
    return this.findStatements('id', id)
  }

  readUser(results: D1Result[]): User | null {
    const found = foundOf(results)
    return found ? toUser(found.row, found.roles) : null
  }

  private findStatements(by: 'id' | 'email', value: string): D1PreparedStatement[] {
    return [
      this.db.prepare(`SELECT ${USER_COLUMNS} FROM np_users WHERE ${by} = ?`).bind(value),
      this.db
        .prepare(
          'SELECT ur.role_id FROM np_user_roles ur JOIN np_users u ON u.id = ur.user_id ' +
            `WHERE u.${by} = ? ORDER BY ur.role_id`,
        )
        .bind(value),
    ]
  }

  private async find(
    by: 'id' | 'email',
    value: string,
  ): Promise<{ row: UserRow; roles: string[] } | null> {
    return foundOf(await this.db.batch(this.findStatements(by, value)))
  }

  /**
   * Whether the database holds an enabled owner. A write that could lower the owner count
   * carries `LAST_OWNER_GUARD` whenever it does, whoever the target is: the target's roles may
   * have changed since they were read, and a database without owners is never blocked.
   */
  private async hasEnabledOwner(): Promise<boolean> {
    const row = await this.db
      .prepare(
        'SELECT 1 AS found FROM np_user_roles ur JOIN np_users u ON u.id = ur.user_id ' +
          "WHERE ur.role_id = 'owner' AND COALESCE(u.disabled, 0) = 0 LIMIT 1",
      )
      .first<{ found: number }>()
    return row !== null
  }

  /** Validate role ids against `np_roles`; returns them deduplicated and sorted. */
  private async checkRoles(roles: unknown, issues: Issue[]): Promise<string[]> {
    if (!Array.isArray(roles) || roles.some((r) => typeof r !== 'string')) {
      issues.push({ path: 'roles', code: 'type' })
      return []
    }
    if (roles.length === 0) return []
    const { results } = await this.db.prepare('SELECT id FROM np_roles').all<{ id: string }>()
    const known = new Set(results.map((r) => r.id))
    roles.forEach((r, i) => {
      if (!known.has(r)) issues.push({ path: `roles.${i}`, code: 'unknown_role' })
    })
    return [...new Set(roles as string[])].sort()
  }

  /** Assign roles; a role deleted since validation is skipped rather than left dangling. */
  private roleInserts(userId: string, roles: string[]): D1PreparedStatement[] {
    return roles.map((r) =>
      this.db
        .prepare(
          'INSERT INTO np_user_roles (user_id, role_id) SELECT ?, id FROM np_roles WHERE id = ?',
        )
        .bind(userId, r),
    )
  }

  /** Run one write batch, mapping the last-owner guard and email uniqueness to `conflict`. */
  private async commit(stmts: D1PreparedStatement[]): Promise<void> {
    try {
      await this.db.batch(stmts)
    } catch (e) {
      if (e instanceof Error && e.message.includes('malformed JSON')) {
        throw new RepoError('conflict', 'At least one enabled owner is required', {
          reason: 'last_owner',
        })
      }
      if (e instanceof Error && e.message.includes('UNIQUE constraint failed: np_users.email')) {
        throw new RepoError('conflict', 'Email is already in use', { reason: 'email_taken' })
      }
      throw e
    }
  }
}

/** The permissions in the rows of `UserStore.permissionsStatement`. */
export function permissionSet(rows: Iterable<Record<string, unknown>>): Set<string> {
  const out = new Set<string>()
  for (const row of rows) out.add(String(row.permission))
  return out
}

function foundOf(results: D1Result[]): { row: UserRow; roles: string[] } | null {
  const [users, roles] = results
  const row = (users?.results ?? [])[0] as UserRow | undefined
  if (!row) return null
  return { row, roles: ((roles?.results ?? []) as { role_id: string }[]).map((r) => r.role_id) }
}

function toUser(row: UserRow, roles: string[]): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    disabled: row.disabled === 1,
    roles,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}
