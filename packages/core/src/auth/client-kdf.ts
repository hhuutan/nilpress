import { b64urlDecode, b64urlEncode } from './encoding'

/**
 * How clients (the admin in the browser, the CLI in Node) turn a password into the key the
 * server checks. The server never derives: it stores an HMAC of the key (`password.ts`).
 */
export const CLIENT_KDF = {
  algorithm: 'PBKDF2-SHA256',
  iterations: 600_000,
  saltBytes: 16,
  keyBytes: 32,
} as const

const MIN_LENGTH = 12
const MAX_LENGTH = 256

/**
 * The client key of a password: PBKDF2-SHA256 over the NFKC form of `password`, with the
 * base64url `salt`, as base64url of `CLIENT_KDF.keyBytes` bytes. WebCrypto only, so the browser,
 * Node and the CLI share it. Never called on the server.
 */
export async function deriveClientKey(
  password: string,
  salt: string,
  iterations: number = CLIENT_KDF.iterations,
): Promise<string> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password.normalize('NFKC')),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64urlDecode(salt), iterations },
    material,
    CLIENT_KDF.keyBytes * 8,
  )
  return b64urlEncode(new Uint8Array(bits))
}

/**
 * The password policy: 12 to 256 characters. The admin and the CLI enforce it, because the
 * server never sees the password.
 */
export function checkPasswordPolicy(password: string): 'too_short' | 'too_long' | null {
  if (password.length < MIN_LENGTH) return 'too_short'
  if (password.length > MAX_LENGTH) return 'too_long'
  return null
}
