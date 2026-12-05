import { CLIENT_KDF } from './client-kdf'
import { b64urlDecode, b64urlEncode, timingSafeEqual } from './encoding'

/**
 * Stored passwords. Clients derive a key from the password (`deriveClientKey`, PBKDF2-SHA256 at
 * 600,000 iterations); the server stores and checks an HMAC of that key, so no request ever runs
 * PBKDF2. The stored form is `pbkdf2c-sha256$600000$<salt>$<verifier>`, or
 * `pbkdf2c-sha256-p$…` when the HMAC is keyed with `NILPRESS_PASSWORD_PEPPER`. A
 * `pbkdf2-sha256$…` hash of a pre-release build cannot be checked without PBKDF2: its owner
 * resets the password with the CLI.
 */

const PLAIN = 'pbkdf2c-sha256'
const PEPPERED = 'pbkdf2c-sha256-p'
const LEGACY = 'pbkdf2-sha256'
/** The HMAC key of an unpeppered verifier. */
const DEFAULT_KEY = 'nilpress-client-key-v1'
const VERIFIER_BYTES = 32

/** A password as a client sends it: the salt it derived with and the derived key, base64url. */
export type Credential = { salt: string; key: string }

/** The outcome of `checkVerifier`. */
export type VerifierCheck = 'ok' | 'mismatch' | 'legacy' | 'pepper_missing'

/**
 * A valid stored verifier of a random, discarded key. An unknown email (or a user without a
 * password) is checked against it, so that it costs the same as a real check.
 */
export const DUMMY_VERIFIER =
  'pbkdf2c-sha256$600000$pUNyZKi0cfn4Gr2cBHcjnA$REZ39O4biud_H17dRSPsTFh_aRoYzZguRlUoxE-i7sE'

export const PEPPER_MISSING_LOG =
  'Nilpress: NILPRESS_PASSWORD_PEPPER is not set but the password of a user needs it'

/** The pepper of the Worker, or undefined when `NILPRESS_PASSWORD_PEPPER` is unset or empty. */
export function pepperOf(env: { NILPRESS_PASSWORD_PEPPER?: string }): string | undefined {
  const pepper = env.NILPRESS_PASSWORD_PEPPER
  return pepper === undefined || pepper === '' ? undefined : pepper
}

/** Imported HMAC keys, by their text (the default key and the pepper), kept per isolate. */
const hmacKeys = new Map<string, Promise<CryptoKey>>()

async function hmac(keyText: string, message: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  let key = hmacKeys.get(keyText)
  if (key === undefined) {
    key = crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(keyText),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    )
    hmacKeys.set(keyText, key)
  }
  return new Uint8Array(await crypto.subtle.sign('HMAC', await key, message))
}

/**
 * The bytes of base64url `s` when it decodes to exactly `length` bytes, else null. The length
 * is checked before anything is decoded, so an oversized value costs nothing.
 */
function decodeExact(s: string, length: number): Uint8Array<ArrayBuffer> | null {
  if (s.length !== Math.ceil((length * 4) / 3)) return null
  try {
    const bytes = b64urlDecode(s)
    return bytes.length === length && b64urlEncode(bytes) === s ? bytes : null
  } catch {
    return null
  }
}

type Parsed = { kind: 'plain' | 'peppered' | 'legacy'; salt: string; verifier: Uint8Array }

function parse(stored: string): Parsed | null {
  const parts = stored.split('$')
  if (parts.length !== 4) return null
  const [prefix, iterations, salt, verifier] = parts as [string, string, string, string]
  const kind =
    prefix === PLAIN
      ? 'plain'
      : prefix === PEPPERED
        ? 'peppered'
        : prefix === LEGACY
          ? 'legacy'
          : null
  if (kind === null || !/^\d+$/.test(iterations)) return null
  if (decodeExact(salt, CLIENT_KDF.saltBytes) === null) return null
  const bytes = decodeExact(verifier, VERIFIER_BYTES)
  return bytes === null ? null : { kind, salt, verifier: bytes }
}

const DUMMY_BYTES = (parse(DUMMY_VERIFIER) as Parsed).verifier
const ZERO_KEY = new Uint8Array(CLIENT_KDF.keyBytes)

/** The salt of a stored password (a pre-release one included), or null. */
export function saltOf(stored: string | null | undefined): string | null {
  return stored === null || stored === undefined ? null : (parse(stored)?.salt ?? null)
}

/** Whether a stored password should be rewritten peppered: it is not, and a pepper is set. */
export function needsPepper(stored: string, pepper: string | undefined): boolean {
  return pepper !== undefined && parse(stored)?.kind === 'plain'
}

/**
 * The stored form of a client key derived with `salt`: its HMAC-SHA256 keyed with `pepper`
 * (`pbkdf2c-sha256-p$…`), or with the fixed default key without one (`pbkdf2c-sha256$…`).
 * Throws on a key or salt of the wrong shape; `checkCredential` validates input first.
 */
export async function makeVerifier(
  clientKey: string,
  salt: string,
  pepper?: string,
): Promise<string> {
  const key = decodeExact(clientKey, CLIENT_KDF.keyBytes)
  if (key === null || decodeExact(salt, CLIENT_KDF.saltBytes) === null) {
    throw new Error('A client key is 32 bytes and a salt 16 bytes, in base64url')
  }
  const peppered = pepper !== undefined && pepper !== ''
  const verifier = await hmac(peppered ? pepper : DEFAULT_KEY, key)
  return `${peppered ? PEPPERED : PLAIN}$${CLIENT_KDF.iterations}$${salt}$${b64urlEncode(verifier)}`
}

let pepperMissingLogged = false

/**
 * Checks a client key against a stored password, in constant time: `ok`, `mismatch` (also for
 * a stored value or a key of the wrong shape), `legacy` (a pre-release `pbkdf2-sha256$…` hash,
 * which cannot be checked without PBKDF2) or `pepper_missing` (a peppered verifier and no
 * pepper; logged once per isolate). Every call computes exactly one HMAC whatever the outcome,
 * so the outcome is not told apart by timing.
 */
export async function checkVerifier(
  clientKey: string,
  stored: string,
  pepper?: string,
): Promise<VerifierCheck> {
  const parsed = parse(stored)
  const peppered = pepper !== undefined && pepper !== ''
  const usable =
    parsed !== null && (parsed.kind === 'plain' || (parsed.kind === 'peppered' && peppered))
  const key = decodeExact(clientKey, CLIENT_KDF.keyBytes)
  const actual = await hmac(
    usable && parsed.kind === 'peppered' && peppered ? pepper : DEFAULT_KEY,
    key ?? ZERO_KEY,
  )
  const match = timingSafeEqual(actual, usable ? parsed.verifier : DUMMY_BYTES)
  if (parsed === null) return 'mismatch'
  if (parsed.kind === 'legacy') return 'legacy'
  if (!usable) {
    if (!pepperMissingLogged) {
      pepperMissingLogged = true
      console.error(PEPPER_MISSING_LOG)
    }
    return 'pepper_missing'
  }
  return match && key !== null ? 'ok' : 'mismatch'
}

/** For tests: log the next missing pepper again. */
export function resetPepperWarning(): void {
  pepperMissingLogged = false
}

/**
 * Validates a `{ salt, key }` credential of a request body, adding issues under `path`
 * (`type`, or `format` for a salt that is not 16 bytes or a key that is not 32, in base64url).
 */
export function checkCredential(
  value: unknown,
  path: string,
  issues: { path: string; code: string }[],
): Credential | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    issues.push({ path, code: 'type' })
    return null
  }
  const { salt, key } = value as Record<string, unknown>
  return checkCredentialParts(salt, key, { salt: `${path}.salt`, key: `${path}.key` }, issues)
}

/** `checkCredential` of a salt and a key sent apart, with the issue path of each. */
export function checkCredentialParts(
  salt: unknown,
  key: unknown,
  paths: { salt: string; key: string },
  issues: { path: string; code: string }[],
): Credential | null {
  const before = issues.length
  for (const [part, path, bytes] of [
    [salt, paths.salt, CLIENT_KDF.saltBytes],
    [key, paths.key, CLIENT_KDF.keyBytes],
  ] as const) {
    if (typeof part !== 'string') issues.push({ path, code: 'type' })
    else if (decodeExact(part, bytes) === null) issues.push({ path, code: 'format' })
  }
  return issues.length === before ? { salt: salt as string, key: key as string } : null
}
