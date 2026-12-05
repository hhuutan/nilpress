import { describe, expect, it } from 'vitest'
import {
  b64urlToBuffer,
  bufferToB64url,
  credentialToJson,
  toCreateOptions,
  toGetOptions,
} from '../src/lib/webauthn'

const bytes = (...n: number[]) => new Uint8Array(n).buffer

describe('base64url', () => {
  it('round-trips known vectors without padding', () => {
    expect(bufferToB64url(bytes())).toBe('')
    expect(bufferToB64url(bytes(0, 1, 2, 255, 239))).toBe('AAEC_-8')
    expect(bufferToB64url(bytes(102))).toBe('Zg')
    expect(bufferToB64url(bytes(102, 111))).toBe('Zm8')
    expect(bufferToB64url(bytes(102, 111, 111))).toBe('Zm9v')
    expect([...new Uint8Array(b64urlToBuffer('AAEC_-8'))]).toEqual([0, 1, 2, 255, 239])
    expect([...new Uint8Array(b64urlToBuffer('Zg'))]).toEqual([102])
    expect([...new Uint8Array(b64urlToBuffer('Zm8='))]).toEqual([102, 111])
  })
})

describe('toCreateOptions', () => {
  it('decodes the challenge, user id and excluded ids', () => {
    const out = toCreateOptions({
      challenge: 'AAEC_-8',
      rp: { id: 'example.test', name: 'Site' },
      user: { id: 'Zm9v', name: 'a@example.test', displayName: 'A' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      attestation: 'none',
      excludeCredentials: [{ type: 'public-key', id: 'Zg' }],
      authenticatorSelection: {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'preferred',
      },
    })
    expect([...new Uint8Array(out.challenge as ArrayBuffer)]).toEqual([0, 1, 2, 255, 239])
    expect([...new Uint8Array(out.user.id as ArrayBuffer)]).toEqual([102, 111, 111])
    expect(out.rp).toEqual({ id: 'example.test', name: 'Site' })
    expect(out.attestation).toBe('none')
    expect(out.excludeCredentials?.map((c) => [...new Uint8Array(c.id as ArrayBuffer)])).toEqual([
      [102],
    ])
    expect(out.authenticatorSelection?.residentKey).toBe('required')
  })
})

describe('toGetOptions', () => {
  it('decodes the challenge and keeps rpId and userVerification', () => {
    const out = toGetOptions({
      challenge: 'Zg',
      rpId: 'example.test',
      userVerification: 'preferred',
    })
    expect([...new Uint8Array(out.challenge as ArrayBuffer)]).toEqual([102])
    expect(out.rpId).toBe('example.test')
    expect(out.userVerification).toBe('preferred')
  })
})

describe('credentialToJson', () => {
  it('encodes an attestation', () => {
    const cred = {
      id: 'Zg',
      response: { clientDataJSON: bytes(1), attestationObject: bytes(2, 3) },
    } as unknown as PublicKeyCredential
    expect(credentialToJson(cred)).toEqual({
      id: 'Zg',
      response: { clientDataJSON: 'AQ', attestationObject: 'AgM' },
    })
  })

  it('encodes an assertion and omits a missing user handle', () => {
    const cred = {
      id: 'Zg',
      response: {
        clientDataJSON: bytes(1),
        authenticatorData: bytes(2),
        signature: bytes(3),
        userHandle: null,
      },
    } as unknown as PublicKeyCredential
    expect(credentialToJson(cred)).toEqual({
      id: 'Zg',
      response: { clientDataJSON: 'AQ', authenticatorData: 'Ag', signature: 'Aw' },
    })
  })
})
