import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CLIENT_KDF, deriveClientKey } from '../../core/src/auth/client-kdf.ts'

const b64urlDecode = (s: string) => Buffer.from(s, 'base64url')

describe('deriveClientKey (Node WebCrypto, as the CLI runs it)', () => {
  it('deriveClientKey matches PBKDF2-SHA256 at 600,000', async () => {
    const salt = randomBytes(CLIENT_KDF.saltBytes).toString('base64url')
    const expected = pbkdf2Sync(
      'correct horse battery'.normalize('NFKC'),
      b64urlDecode(salt),
      600000,
      32,
      'sha256',
    ).toString('base64url')
    expect(await deriveClientKey('correct horse battery', salt)).toBe(expected)
    expect(CLIENT_KDF).toEqual({
      algorithm: 'PBKDF2-SHA256',
      iterations: 600_000,
      saltBytes: 16,
      keyBytes: 32,
    })
  })

  it('normalizes NFKC', async () => {
    const salt = randomBytes(16).toString('base64url')
    expect(await deriveClientKey('ｐａｓｓｗｏｒｄ１２３４', salt)).toBe(
      await deriveClientKey('password1234', salt),
    )
  })
})
