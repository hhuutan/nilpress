import { unmetered } from '../system/d1-rows'
import { b64urlEncode } from './encoding'

/**
 * The per-site secret: 32 random bytes in `np_secrets` (`id = 'site'`, main database), created
 * by the first request that needs it. It keys the fake salts of unknown emails, so that they
 * are stable and cannot be told apart from real ones, and signs upload tickets.
 *
 * Once read it is kept for the isolate's lifetime, per database binding, so it costs one D1
 * statement set per isolate, sent in the batch of the request that first needs it.
 */

const CREATE =
  "INSERT OR IGNORE INTO np_secrets (id, value) VALUES ('site', lower(hex(randomblob(32))))"
const READ = "SELECT value FROM np_secrets WHERE id = 'site'"

/**
 * Secrets already read, by the database binding they were read from (`unmetered`: a bench
 * request's metered view of the binding shares its entry).
 */
let secrets = new WeakMap<D1Database, Uint8Array>()
/** The imported HMAC key of each secret. */
let hmacKeys = new WeakMap<Uint8Array, Promise<CryptoKey>>()

function fromHex(hex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('np_secrets holds a malformed site secret')
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

/**
 * Runs `statements` in one batch on `db` and returns their results with the site secret. On
 * the isolate's first use the secret is created (when missing) and read in that same batch,
 * so this costs one D1 call either way (none when the secret is cached and `statements` is
 * empty).
 */
export async function batchWithSiteSecret<T = Record<string, unknown>>(
  db: D1Database,
  statements: D1PreparedStatement[],
): Promise<{ secret: Uint8Array; results: D1Result<T>[] }> {
  const cached = secrets.get(unmetered(db))
  if (cached !== undefined) {
    return { secret: cached, results: statements.length === 0 ? [] : await db.batch<T>(statements) }
  }
  const all = await db.batch<T>([db.prepare(CREATE), db.prepare(READ), ...statements])
  const row = all[1]?.results[0] as { value?: unknown } | undefined
  if (typeof row?.value !== 'string') throw new Error('np_secrets has no site secret')
  const secret = fromHex(row.value)
  secrets.set(unmetered(db), secret)
  return { secret, results: all.slice(2) }
}

/** The site secret of `db` (one D1 call on the isolate's first use, none after). */
export async function siteSecret(db: D1Database): Promise<Uint8Array> {
  return (await batchWithSiteSecret(db, [])).secret
}

/**
 * `HMAC-SHA256(secret, message)`. The key imported for a secret is kept with it, so each
 * secret is imported once per isolate. Callers prefix `message` with their purpose and a NUL
 * (`salt\0`, `ticket\0`), so that one purpose's MAC never serves another.
 */
export async function siteHmac(secret: Uint8Array, message: string): Promise<Uint8Array> {
  let key = hmacKeys.get(secret)
  if (key === undefined) {
    key = crypto.subtle.importKey('raw', secret.slice(), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
    ])
    hmacKeys.set(secret, key)
  }
  return new Uint8Array(
    await crypto.subtle.sign('HMAC', await key, new TextEncoder().encode(message)),
  )
}

/**
 * The fake salt of an email no password belongs to: the first 16 bytes of
 * `HMAC-SHA256(secret, "salt\0" + email)`, in base64url. Stable for an email, different for
 * every email and every site.
 */
export async function fakeSalt(secret: Uint8Array, normalizedEmail: string): Promise<string> {
  const mac = await siteHmac(secret, `salt\0${normalizedEmail}`)
  return b64urlEncode(mac.subarray(0, 16))
}

/** For tests: forget every cached secret, as a fresh isolate would. */
export function resetSiteSecretCache(): void {
  secrets = new WeakMap()
  hmacKeys = new WeakMap()
}
