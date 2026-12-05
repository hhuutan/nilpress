import { RepoError } from '../content/types'
import { newId } from '../util/id'
import { type Credential, checkCredential, makeVerifier } from './password'
import { BUILTIN_ROLES, seedBuiltinStatements } from './roles'
import { LOGIN_WINDOW_MS } from './throttle'
import { checkEmail } from './users'

type Statement = { sql: string; params: unknown[] }

/**
 * The statements that create a user with a password and roles, seeding the built-in roles
 * first. The credential is the client-derived key (`deriveClientKey`) and its salt; it is
 * stored unpeppered, as the pepper is a Worker secret (the first sign-in with a pepper set
 * rewrites it). Pure WebCrypto, no database access: run them through D1 or render them for
 * `wrangler d1 execute`. Throws before producing anything when the input is invalid.
 */
export async function buildCreateUserStatements(
  input: { email: string; name?: string; roles: string[]; credential: Credential },
  opts: { now: string },
): Promise<Statement[]> {
  const issues: { path: string; code: string }[] = []
  const email = checkEmail(input.email, issues)
  const credential = checkCredential(input.credential, 'credential', issues)
  if (input.name !== undefined && typeof input.name !== 'string') {
    issues.push({ path: 'name', code: 'type' })
  }
  const known = new Set<string>(BUILTIN_ROLES.map((r) => r.id))
  if (!Array.isArray(input.roles)) issues.push({ path: 'roles', code: 'type' })
  else {
    input.roles.forEach((r, i) => {
      if (!known.has(r)) issues.push({ path: `roles.${i}`, code: 'unknown_role' })
    })
  }
  if (issues.length > 0 || credential === null) {
    throw new RepoError('validation_failed', 'Invalid user', issues)
  }

  const id = newId()
  const hash = await makeVerifier(credential.key, credential.salt)
  const roles = [...new Set(input.roles)]
  return [
    ...seedBuiltinStatements(opts.now),
    {
      sql:
        'INSERT INTO np_users (id, email, name, password_hash, disabled, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, 0, ?, ?)',
      params: [id, email, input.name ?? null, hash, opts.now, opts.now],
    },
    // Each role row is inserted only if the user row exists, so when the statements run
    // without a transaction and the user insert fails (a duplicate email), no role row is
    // left dangling and the existing account gains nothing.
    ...roles.map((role) => ({
      sql: 'INSERT INTO np_user_roles (user_id, role_id) SELECT id, ? FROM np_users WHERE id = ?',
      params: [role, id],
    })),
  ]
}

/**
 * The statements that set a user's password from a client-derived credential (stored
 * unpeppered, as in `buildCreateUserStatements`) and end the user's sessions. API tokens and
 * passkeys are kept. Validates like `buildCreateUserStatements`; the statements change nothing
 * when no user has the email.
 */
export async function buildSetPasswordStatements(
  input: { email: string; credential: Credential },
  opts: { now: string },
): Promise<Statement[]> {
  const issues: { path: string; code: string }[] = []
  const email = checkEmail(input.email, issues)
  const credential = checkCredential(input.credential, 'credential', issues)
  if (issues.length > 0 || credential === null) {
    throw new RepoError('validation_failed', 'Invalid user', issues)
  }
  const hash = await makeVerifier(credential.key, credential.salt)
  return [
    {
      sql: 'DELETE FROM np_sessions WHERE user_id IN (SELECT id FROM np_users WHERE email = ?)',
      params: [email],
    },
    {
      sql: 'UPDATE np_users SET password_hash = ?, updated_at = ? WHERE email = ?',
      params: [hash, opts.now, email],
    },
  ]
}

/**
 * Delete at most `limit` expired sessions (in `main`), expired WebAuthn challenges and spent
 * login-attempt rows (in `aux`: `DB_AUX` with `auxDatabase`, else the same database as `main`):
 * one batch per database. `deleted` counts all three; `more` says a table's batch was full.
 *
 * With `record`, the sessions go first and the statement it returns (built from whether that
 * batch was full) rides in the `aux` batch, so the caller's bookkeeping costs no call of its own;
 * `recorded` says it was written.
 */
export async function cleanupExpired(
  dbs: { main: D1Database; aux: D1Database },
  at: string,
  limit: number,
  record?: (sessionsFull: boolean) => D1PreparedStatement,
): Promise<{ deleted: number; more: boolean; recorded?: true }> {
  const { main, aux } = dbs
  const windowEnd = new Date(Date.parse(at) - LOGIN_WINDOW_MS).toISOString()
  const sessions = main
    .prepare(
      'DELETE FROM np_sessions WHERE rowid IN (SELECT rowid FROM np_sessions ' +
        'WHERE expires_at < ?1 OR absolute_expires_at < ?1 LIMIT ?2)',
    )
    .bind(at, limit)
  const auxStatements = [
    aux
      .prepare(
        'DELETE FROM np_webauthn_challenges WHERE rowid IN (SELECT rowid FROM ' +
          'np_webauthn_challenges WHERE expires_at < ?1 LIMIT ?2)',
      )
      .bind(at, limit),
    aux
      .prepare(
        'DELETE FROM np_login_attempts WHERE rowid IN (SELECT rowid FROM np_login_attempts ' +
          'WHERE window_start < ?1 AND (locked_until IS NULL OR locked_until < ?2) LIMIT ?3)',
      )
      .bind(windowEnd, at, limit),
  ]
  let results: D1Result[]
  if (record !== undefined) {
    const first = await sessions.run()
    const rest = await aux.batch([...auxStatements, record(first.meta.changes >= limit)])
    results = [first, ...rest.slice(0, auxStatements.length)]
  } else if (aux === main) {
    results = await main.batch([sessions, ...auxStatements])
  } else {
    results = await Promise.all([sessions.run(), aux.batch(auxStatements)]).then(([a, b]) => [
      a,
      ...b,
    ])
  }
  const counts = results.map((r) => r.meta.changes)
  return {
    deleted: counts.reduce((a, b) => a + b, 0),
    more: counts.some((n) => n >= limit),
    ...(record === undefined ? {} : { recorded: true as const }),
  }
}
