import { RepoError } from '../content/types'
import { b64urlEncode, randomBytes } from './encoding'

/** A passkey as the API sees it. Never carries the public key. */
export type Passkey = {
  id: string
  name: string
  createdAt: string
  lastUsedAt: string | null
}

/** A stored passkey credential, for verifying an assertion. */
export type StoredPasskey = {
  id: string
  userId: string
  publicKey: string
  alg: number
  counter: number
}

export type ChallengeKind = 'register' | 'login'

const CHALLENGE_BYTES = 32
/** How long a WebAuthn challenge stays valid. */
export const CHALLENGE_TTL_MS = 5 * 60_000
/** The most unexpired login challenges that may exist site-wide. */
export const LOGIN_CHALLENGE_CAP = 200

/** WebAuthn credentials (`np_passkeys`), keyed by the credential id in base64url. */
export class PasskeyStore {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => string,
  ) {}

  /** Stores a verified credential; `conflict` if the credential id is already registered. */
  async add(
    userId: string,
    rec: { credentialId: string; publicKey: string; alg: number; counter: number },
    name: string,
  ): Promise<void> {
    try {
      await this.db
        .prepare(
          'INSERT INTO np_passkeys (id, user_id, public_key, alg, counter, name, created_at, last_used_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
        )
        .bind(rec.credentialId, userId, rec.publicKey, rec.alg, rec.counter, name, this.now())
        .run()
    } catch (e) {
      if (e instanceof Error && e.message.includes('UNIQUE constraint failed: np_passkeys.id')) {
        throw new RepoError('conflict', 'This passkey is already registered')
      }
      throw e
    }
  }

  /** A user's passkeys, newest first. */
  async listForUser(userId: string): Promise<Passkey[]> {
    const { results } = await this.db
      .prepare(
        'SELECT id, name, created_at, last_used_at FROM np_passkeys WHERE user_id = ? ' +
          'ORDER BY created_at DESC, id',
      )
      .bind(userId)
      .all<{ id: string; name: string | null; created_at: string; last_used_at: string | null }>()
    return results.map((r) => ({
      id: r.id,
      name: r.name ?? '',
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }))
  }

  async get(credentialId: string): Promise<StoredPasskey | null> {
    const row = await this.db
      .prepare('SELECT id, user_id, public_key, alg, counter FROM np_passkeys WHERE id = ?')
      .bind(credentialId)
      .first<{ id: string; user_id: string; public_key: string; alg: number; counter: number }>()
    if (!row) return null
    return {
      id: row.id,
      userId: row.user_id,
      publicKey: row.public_key,
      alg: row.alg,
      counter: row.counter,
    }
  }

  /**
   * Records a successful sign-in: the new signature counter and `last_used_at`, as a
   * compare-and-swap from the counter `expected` that was read and verified against. False
   * when the stored counter changed in between (a concurrent sign-in with the same
   * credential, so a possible clone) or the passkey is gone.
   */
  async updateCounter(id: string, expected: number, counter: number): Promise<boolean> {
    const result = await this.db
      .prepare('UPDATE np_passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND counter = ?')
      .bind(counter, this.now(), id, expected)
      .run()
    return result.meta.changes > 0
  }

  /** Removes one of the user's passkeys; `not_found` if the user has no such passkey. */
  async delete(userId: string, id: string): Promise<void> {
    const result = await this.db
      .prepare('DELETE FROM np_passkeys WHERE id = ? AND user_id = ?')
      .bind(id, userId)
      .run()
    if (result.meta.changes === 0) throw new RepoError('not_found', 'Passkey not found')
  }
}

/** Single-use WebAuthn challenges (`np_webauthn_challenges`), valid for 5 minutes. */
export class ChallengeStore {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => string,
  ) {}

  /**
   * Issues a 32-byte random challenge, in base64url, or null when `kind` is `login` and
   * `LOGIN_CHALLENGE_CAP` unexpired login challenges already exist site-wide (anonymous
   * callers ask for those, so their number is bounded). Expired challenges are swept here.
   */
  async issue(kind: ChallengeKind, userId: string | null): Promise<string | null> {
    const challenge = b64urlEncode(randomBytes(CHALLENGE_BYTES))
    const now = this.now()
    const expiresAt = new Date(Date.parse(now) + CHALLENGE_TTL_MS).toISOString()
    const [, inserted] = await this.db.batch([
      this.db.prepare('DELETE FROM np_webauthn_challenges WHERE expires_at <= ?').bind(now),
      // One statement, so concurrent requests cannot pass the cap between a count and a write.
      this.db
        .prepare(
          'INSERT INTO np_webauthn_challenges (challenge, user_id, kind, expires_at) ' +
            "SELECT ?1, ?2, ?3, ?4 WHERE ?3 <> 'login' OR (SELECT count(*) " +
            "FROM np_webauthn_challenges WHERE kind = 'login' AND expires_at > ?5) < ?6",
        )
        .bind(challenge, userId, kind, expiresAt, now, LOGIN_CHALLENGE_CAP),
    ])
    return (inserted?.meta.changes ?? 0) > 0 ? challenge : null
  }

  /**
   * Deletes the challenge and returns who it was issued for, or null when it is unknown,
   * already used, expired or of another kind. A challenge is gone after its first use.
   */
  async consume(challenge: string, kind: ChallengeKind): Promise<{ userId: string | null } | null> {
    const row = await this.db
      .prepare(
        'DELETE FROM np_webauthn_challenges WHERE challenge = ? RETURNING user_id, kind, expires_at',
      )
      .bind(challenge)
      .first<{ user_id: string | null; kind: string; expires_at: string }>()
    if (!row || row.kind !== kind || row.expires_at <= this.now()) return null
    return { userId: row.user_id }
  }
}
