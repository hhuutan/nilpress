import { describe, expect, it, vi } from 'vitest'
import { checkPasswordPolicy, deriveClientKey } from '../src/auth/client-kdf'
import {
  b64urlDecode,
  b64urlEncode,
  randomBytes,
  sha256Hex,
  timingSafeEqual,
} from '../src/auth/encoding'
import {
  checkCredential,
  checkVerifier,
  DUMMY_VERIFIER,
  makeVerifier,
  needsPepper,
  resetPepperWarning,
  saltOf,
} from '../src/auth/password'
import { testKey } from './helpers/credentials'

const STORED = /^pbkdf2c-sha256\$600000\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/
const SALT = b64urlEncode(randomBytes(16))

/** HMAC-SHA256 of `message` keyed with the UTF-8 of `key`, in base64url. */
async function hmacOf(key: string, message: Uint8Array<ArrayBuffer>): Promise<string> {
  const k = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return b64urlEncode(new Uint8Array(await crypto.subtle.sign('HMAC', k, message)))
}

describe('encoding', () => {
  it('encodes and decodes base64url without padding', () => {
    expect(b64urlEncode(new Uint8Array([251, 255]))).toBe('-_8')
    expect(b64urlDecode('-_8')).toEqual(new Uint8Array([251, 255]))
    expect(b64urlDecode(b64urlEncode(randomBytes(32)))).toHaveLength(32)
  })

  it('rejects invalid base64url', () => {
    expect(() => b64urlDecode('a+b')).toThrow()
    expect(() => b64urlDecode('ab=')).toThrow()
    expect(() => b64urlDecode('abcde')).toThrow()
  })

  it('hashes with sha256', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe(await sha256Hex('abc'))
  })

  it('generates random bytes of the requested length', () => {
    expect(randomBytes(16)).toHaveLength(16)
    expect(randomBytes(16)).not.toEqual(randomBytes(16))
  })

  it('compares bytes', () => {
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false)
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false)
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true)
  })
})

describe('client-derived password keys', () => {
  it('stores an HMAC of the client key', async () => {
    const key = await testKey('correct horse battery', SALT)
    const stored = await makeVerifier(key, SALT)
    expect(stored).toMatch(STORED)
    expect(stored.split('$')[2]).toBe(SALT)
    expect(stored.split('$')[3]).toBe(await hmacOf('nilpress-client-key-v1', b64urlDecode(key)))
    expect(await checkVerifier(key, stored)).toBe('ok')
    expect(await checkVerifier(await testKey('correct horse batterY', SALT), stored)).toBe(
      'mismatch',
    )
    // The same key gives the same verifier: the salt is the client's.
    expect(await makeVerifier(key, SALT)).toBe(stored)
    expect(saltOf(stored)).toBe(SALT)
  })

  it('peppers with NILPRESS_PASSWORD_PEPPER', async () => {
    const key = await testKey('correct horse battery', SALT)
    const peppered = await makeVerifier(key, SALT, 'pepper')
    expect(peppered).toMatch(/^pbkdf2c-sha256-p\$600000\$/)
    expect(peppered.split('$')[3]).toBe(await hmacOf('pepper', b64urlDecode(key)))
    expect(await checkVerifier(key, peppered, 'pepper')).toBe('ok')
    expect(await checkVerifier(key, peppered, 'another')).toBe('mismatch')
    // An unpeppered verifier still checks with a pepper set, and is due for rewriting.
    const plain = await makeVerifier(key, SALT)
    expect(await checkVerifier(key, plain, 'pepper')).toBe('ok')
    expect(needsPepper(plain, 'pepper')).toBe(true)
    expect(needsPepper(plain, undefined)).toBe(false)
    expect(needsPepper(peppered, 'pepper')).toBe(false)
    expect(await makeVerifier(key, SALT, '')).toBe(plain)
  })

  it('fails closed on a peppered verifier without the pepper, logging once', async () => {
    resetPepperWarning()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const key = await testKey('correct horse battery', SALT)
    const peppered = await makeVerifier(key, SALT, 'pepper')
    expect(await checkVerifier(key, peppered)).toBe('pepper_missing')
    expect(await checkVerifier(key, peppered, '')).toBe('pepper_missing')
    expect(error).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })

  it('reports a pre-release hash as legacy, with its salt', async () => {
    const legacy = `pbkdf2-sha256$100000$${SALT}$${b64urlEncode(randomBytes(32))}`
    expect(await checkVerifier(await testKey('x', SALT), legacy)).toBe('legacy')
    expect(saltOf(legacy)).toBe(SALT)
  })

  it('computes exactly one HMAC whatever the outcome', async () => {
    resetPepperWarning()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const key = await testKey('correct horse battery', SALT)
    const stored = await makeVerifier(key, SALT)
    const peppered = await makeVerifier(key, SALT, 'pepper')
    const sign = vi.spyOn(crypto.subtle, 'sign')
    for (const [k, s] of [
      [key, stored],
      [await testKey('wrong', SALT), stored],
      ['not-a-key', stored],
      [key, DUMMY_VERIFIER],
      [key, 'garbage'],
      [key, `pbkdf2-sha256$100000$${SALT}$${key}`],
      [key, peppered],
    ] as const) {
      sign.mockClear()
      await checkVerifier(k, s)
      expect(sign, s.slice(0, 20)).toHaveBeenCalledTimes(1)
    }
    sign.mockRestore()
    error.mockRestore()
  })

  it('treats malformed stored values and keys as mismatches', async () => {
    const key = await testKey('x', SALT)
    const v = (await makeVerifier(key, SALT)).split('$')[3] as string
    for (const stored of [
      'garbage',
      `pbkdf2c-sha256$abc$${SALT}$${v}`,
      `pbkdf2c-sha256$600000$${'A'.repeat(21)}$${v}`,
      `pbkdf2c-sha256$600000$${SALT}$${'A'.repeat(42)}`,
      `pbkdf2c-sha256$600000$${SALT}$${v}$extra`,
      `pbkdf2c-sha1$600000$${SALT}$${v}`,
    ]) {
      expect(await checkVerifier(key, stored), stored).toBe('mismatch')
      expect(saltOf(stored), stored).toBeNull()
    }
    const stored = await makeVerifier(key, SALT)
    for (const bad of ['', 'x', `${key}A`, key.slice(0, 42), `${key.slice(0, 42)}+`]) {
      expect(await checkVerifier(bad, stored), bad).toBe('mismatch')
    }
    await expect(makeVerifier('short', SALT)).rejects.toThrow()
    await expect(makeVerifier(key, 'short')).rejects.toThrow()
  })

  it('rejects a key or salt of the wrong length without reading it', async () => {
    const stored = await makeVerifier(await testKey('x', SALT), SALT)
    let reads = 0
    // A value that counts every read of its content; only its length may be looked at.
    const counted = (length: number) =>
      ({
        length,
        toString() {
          reads++
          return 'A'.repeat(43)
        },
      }) as unknown as string
    expect(await checkVerifier(counted(1 << 20), stored)).toBe('mismatch')
    expect(await checkVerifier(counted(44), stored)).toBe('mismatch')
    await expect(makeVerifier(counted(1 << 20), SALT)).rejects.toThrow(/32 bytes/)
    await expect(makeVerifier(await testKey('x', SALT), counted(1 << 20))).rejects.toThrow()
    expect(reads).toBe(0)
  })

  it('never matches the dummy verifier with a real key', async () => {
    expect(DUMMY_VERIFIER).toMatch(STORED)
    expect(await checkVerifier(await testKey('anything', SALT), DUMMY_VERIFIER)).toBe('mismatch')
  })

  it('validates a credential', () => {
    const issues: { path: string; code: string }[] = []
    const key = b64urlEncode(randomBytes(32))
    expect(checkCredential({ salt: SALT, key }, 'credential', issues)).toEqual({ salt: SALT, key })
    expect(issues).toEqual([])
    expect(checkCredential('x', 'credential', issues)).toBeNull()
    expect(checkCredential({ salt: 1, key: `${key}=` }, 'credential', issues)).toBeNull()
    expect(checkCredential({ salt: key, key: SALT }, 'credential', issues)).toBeNull()
    expect(issues).toEqual([
      { path: 'credential', code: 'type' },
      { path: 'credential.salt', code: 'type' },
      { path: 'credential.key', code: 'format' },
      { path: 'credential.salt', code: 'format' },
      { path: 'credential.key', code: 'format' },
    ])
  })
})

describe('deriveClientKey', () => {
  it('is PBKDF2-SHA256 over the NFKC password', async () => {
    const key = await deriveClientKey('ﬁnal passphrase', SALT, 1000)
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await deriveClientKey('final passphrase', SALT, 1000)).toBe(key)
    expect(await deriveClientKey('final passphrase', b64urlEncode(randomBytes(16)), 1000)).not.toBe(
      key,
    )
  })

  it('enforces the password policy', () => {
    expect(checkPasswordPolicy('a'.repeat(11))).toBe('too_short')
    expect(checkPasswordPolicy('a'.repeat(257))).toBe('too_long')
    expect(checkPasswordPolicy('a'.repeat(12))).toBeNull()
    expect(checkPasswordPolicy('a'.repeat(256))).toBeNull()
  })
})
