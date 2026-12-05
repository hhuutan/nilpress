import { RepoError } from '../content/types'
import { newId } from '../util/id'
import { b64urlDecode, b64urlEncode, randomBytes, sha256Hex, timingSafeEqual } from './encoding'
import { permissionSet, type UserStore } from './users'

/** An API token as the API sees it. Never carries the secret or its hash. */
export type ApiToken = {
  id: string
  name: string
  permissions: string[]
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
}

type TokenRow = {
  id: string
  name: string | null
  permissions: string | null
  created_at: string
  expires_at: string | null
  revoked_at: string | null
}

type TokenSecretRow = {
  user_id: string
  secret_hash: string
  permissions: string | null
  expires_at: string | null
  revoked_at: string | null
}

const TOKEN_COLUMNS = 'id, name, permissions, created_at, expires_at, revoked_at'
const SECRET_BYTES = 32
/** `np_<id>_<secret>`: the id is `newId()`, the secret 32 random bytes in base64url. */
const TOKEN = /^np_([0-9a-z]{12})_([A-Za-z0-9_-]+)$/

const encoder = new TextEncoder()

/** The id and secret of a well-formed token, or null. */
function parseToken(plaintext: string): { id: string; secret: string } | null {
  const match = TOKEN.exec(plaintext)
  if (!match) return null
  const id = match[1] as string
  const secret = match[2] as string
  try {
    if (b64urlDecode(secret).length !== SECRET_BYTES) return null
  } catch {
    return null
  }
  return { id, secret }
}

/** API tokens (`np_api_tokens`). Only the SHA-256 hex of the secret is stored. */
export class TokenStore {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => string,
  ) {}

  /** Create a token. The plaintext is returned once and cannot be recovered later. */
  async create(
    userId: string,
    input: { name: string; permissions: string[]; expiresAt?: string | null },
  ): Promise<{ token: string; record: ApiToken }> {
    const id = newId()
    const secret = b64urlEncode(randomBytes(SECRET_BYTES))
    const record: ApiToken = {
      id,
      name: input.name,
      permissions: [...input.permissions],
      createdAt: this.now(),
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
    }
    await this.db
      .prepare(
        'INSERT INTO np_api_tokens (id, user_id, name, secret_hash, permissions, created_at, expires_at, revoked_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
      )
      .bind(
        id,
        userId,
        record.name,
        await sha256Hex(secret),
        JSON.stringify(record.permissions),
        record.createdAt,
        record.expiresAt,
      )
      .run()
    return { token: `np_${id}_${secret}`, record }
  }

  /** A user's tokens, revoked and expired ones included, newest first. */
  async list(userId: string): Promise<ApiToken[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${TOKEN_COLUMNS} FROM np_api_tokens WHERE user_id = ? ORDER BY created_at DESC, id`,
      )
      .bind(userId)
      .all<TokenRow>()
    return results.map(toApiToken)
  }

  /** Revoke one of the user's tokens; `not_found` if the user has no such token. */
  async revoke(userId: string, id: string): Promise<void> {
    const result = await this.db
      .prepare(
        'UPDATE np_api_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND user_id = ?',
      )
      .bind(this.now(), id, userId)
      .run()
    if (result.meta.changes === 0) throw new RepoError('not_found', 'Token not found')
  }

  /**
   * The owner and stored permissions of a live token, or null for a malformed, unknown,
   * mismatched, revoked or expired one. The owner's state is not checked here.
   */
  async resolve(
    plaintext: string,
  ): Promise<{ userId: string; tokenId: string; permissions: string[] } | null> {
    const parsed = parseToken(plaintext)
    if (!parsed) return null
    const row = await this.tokenStatement(parsed.id).first<TokenSecretRow>()
    return this.liveToken(parsed.id, await sha256Hex(parsed.secret), row)
  }

  /**
   * One batch's statements that resolve a token with its owner: the token row, the owner's row
   * and the owner's permissions (`users.permissionsStatement`). `read` turns the batch's
   * results into the live token with its enabled owner's permissions, or null (also for an
   * owner that is disabled or gone). Null instead of statements for a malformed token.
   */
  async resolveWithOwnerStatements(
    plaintext: string,
    users: UserStore,
  ): Promise<{
    statements: D1PreparedStatement[]
    read: (results: D1Result[]) => {
      userId: string
      tokenId: string
      permissions: string[]
      ownerPermissions: Set<string>
    } | null
  } | null> {
    const parsed = parseToken(plaintext)
    if (!parsed) return null
    const hash = await sha256Hex(parsed.secret)
    const statements = [
      this.tokenStatement(parsed.id),
      this.db
        .prepare(
          'SELECT u.id FROM np_users u JOIN np_api_tokens t ON t.user_id = u.id ' +
            'WHERE t.id = ? AND COALESCE(u.disabled, 0) = 0',
        )
        .bind(parsed.id),
      users.permissionsStatement({ tokenId: parsed.id }),
    ]
    return {
      statements,
      read: ([token, owner, permissions]) => {
        const live = this.liveToken(
          parsed.id,
          hash,
          (token?.results[0] ?? null) as TokenSecretRow | null,
        )
        if (live === null || (owner?.results.length ?? 0) === 0) return null
        return {
          ...live,
          ownerPermissions: permissionSet(
            (permissions?.results ?? []) as Record<string, unknown>[],
          ),
        }
      },
    }
  }

  private tokenStatement(id: string): D1PreparedStatement {
    return this.db
      .prepare(
        'SELECT user_id, secret_hash, permissions, expires_at, revoked_at FROM np_api_tokens WHERE id = ?',
      )
      .bind(id)
  }

  /** The token of a row read by `tokenStatement` when `hash` matches and it is still live. */
  private liveToken(
    tokenId: string,
    hash: string,
    row: TokenSecretRow | null,
  ): { userId: string; tokenId: string; permissions: string[] } | null {
    if (!row) return null
    if (!timingSafeEqual(encoder.encode(hash), encoder.encode(row.secret_hash))) return null
    if (row.revoked_at !== null) return null
    if (row.expires_at !== null && row.expires_at <= this.now()) return null
    return { userId: row.user_id, tokenId, permissions: parsePermissions(row.permissions) }
  }
}

function parsePermissions(json: string | null): string[] {
  const value: unknown = json === null ? [] : JSON.parse(json)
  return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : []
}

function toApiToken(row: TokenRow): ApiToken {
  return {
    id: row.id,
    name: row.name ?? '',
    permissions: parsePermissions(row.permissions),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  }
}
