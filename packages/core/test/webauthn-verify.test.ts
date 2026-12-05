import { describe, expect, it } from 'vitest'
import { b64urlDecode, b64urlEncode, randomBytes } from '../src/auth/encoding'
import { decodeCbor } from '../src/auth/webauthn/cbor'
import {
  clientDataChallenge,
  verifyAuthentication,
  verifyRegistration,
  WebAuthnError,
} from '../src/auth/webauthn/verify'
import {
  type Alg,
  type CreateOverrides,
  createAuthenticator,
  type GetOptions,
  type TestAuthenticator,
} from './helpers/authenticator'
import { type CborValue, cborHead, concat, encodeCbor } from './helpers/cbor-encode'

const RP_ID = 'example.test'
const ORIGIN = 'https://example.test'
const ALGS: Alg[] = [-7, -8, -257]

const challenge = () => b64urlEncode(randomBytes(32))
const authenticator = (alg: Alg = -7) => createAuthenticator({ alg, rpId: RP_ID, origin: ORIGIN })

async function register(
  auth: TestAuthenticator,
  o: CreateOverrides = {},
  expect: { challenge?: string; requireUserVerification?: boolean } = {},
) {
  const c = challenge()
  const { response } = await auth.makeCredential(c, o)
  return verifyRegistration({
    response,
    expectedChallenge: expect.challenge ?? c,
    expectedOrigin: ORIGIN,
    rpId: RP_ID,
    requireUserVerification: expect.requireUserVerification ?? false,
  })
}

async function authenticate(
  auth: TestAuthenticator,
  credential: { publicKey: string; alg: number; counter: number },
  o: GetOptions = {},
  expect: {
    challenge?: string
    requireUserVerification?: boolean
    mutate?: (r: { signature: string }) => void
  } = {},
) {
  const c = challenge()
  const { response } = await auth.getAssertion(c, o)
  expect.mutate?.(response)
  return verifyAuthentication({
    response,
    credential,
    expectedChallenge: expect.challenge ?? c,
    expectedOrigin: ORIGIN,
    rpId: RP_ID,
    requireUserVerification: expect.requireUserVerification ?? false,
  })
}

function flipByte(b64: string, at: number): string {
  const bytes = b64urlDecode(b64)
  const i = at < 0 ? bytes.length + at : at
  bytes[i] = (bytes[i] as number) ^ 0x01
  return b64urlEncode(bytes)
}

describe('registration and authentication', () => {
  for (const alg of ALGS) {
    it(`succeeds with alg ${alg}`, async () => {
      const auth = await authenticator(alg)
      const reg = await register(auth, { counter: 3 })
      expect(reg).toEqual({
        credentialId: auth.credentialId,
        publicKey: b64urlEncode(auth.coseKey),
        alg,
        counter: 3,
      })
      const credential = { publicKey: reg.publicKey, alg: reg.alg, counter: reg.counter }
      expect(await authenticate(auth, credential, { counter: 4 })).toEqual({ newCounter: 4 })
    })

    it(`rejects a flipped signature byte with alg ${alg}`, async () => {
      const auth = await authenticator(alg)
      const reg = await register(auth)
      const result = authenticate(
        auth,
        reg,
        {},
        {
          mutate: (r) => {
            r.signature = flipByte(r.signature, -1)
          },
        },
      )
      await expect(result).rejects.toThrow(/signature is invalid/)
    })
  }

  it('accepts a counter that stays at zero', async () => {
    const auth = await authenticator()
    const reg = await register(auth)
    expect(await authenticate(auth, reg, { counter: 0 })).toEqual({ newCounter: 0 })
  })

  it('accepts a missing UV flag when user verification is not required', async () => {
    const auth = await authenticator()
    const reg = await register(auth, { userVerified: false })
    expect(await authenticate(auth, reg, { userVerified: false })).toEqual({ newCounter: 0 })
  })
})

describe('registration checks', () => {
  const cases: [
    string,
    CreateOverrides,
    { challenge?: string; requireUserVerification?: boolean },
    RegExp,
  ][] = [
    ['a wrong challenge', {}, { challenge: challenge() }, /challenge/],
    ['a wrong type', { type: 'webauthn.get' }, {}, /type/],
    ['a wrong origin', { origin: 'https://evil.test' }, {}, /origin/],
    ['crossOrigin: true', { crossOrigin: true }, {}, /cross-origin/],
    ['a wrong rpId', { rpId: 'evil.test' }, {}, /rpIdHash/],
    ['a cleared UP flag', { userPresent: false }, {}, /presence/],
    [
      'a cleared UV flag while required',
      { userVerified: false },
      { requireUserVerification: true },
      /verification/,
    ],
    ['fmt "packed"', { fmt: 'packed' }, {}, /format/],
    ['bytes after the COSE key', { authDataSuffix: Uint8Array.of(0) }, {}, /trailing/],
  ]
  for (const [name, overrides, expected, message] of cases) {
    it(`rejects ${name}`, async () => {
      const auth = await authenticator()
      const result = register(auth, overrides, expected)
      await expect(result).rejects.toThrow(WebAuthnError)
      await expect(result).rejects.toThrow(message)
    })
  }

  const cose = (entries: [number, CborValue][]) => encodeCbor(new Map(entries))
  const xy = new Uint8Array(32).fill(7)
  const keys: [string, Uint8Array][] = [
    [
      'EC2 with alg -8',
      cose([
        [1, 2],
        [3, -8],
        [-1, 1],
        [-2, xy],
        [-3, xy],
      ]),
    ],
    [
      'EC2 on P-384',
      cose([
        [1, 2],
        [3, -7],
        [-1, 2],
        [-2, xy],
        [-3, xy],
      ]),
    ],
    [
      'EC2 with a short x',
      cose([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, xy.slice(1)],
        [-3, xy],
      ]),
    ],
    [
      'EC2 off the curve',
      cose([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, xy],
        [-3, xy],
      ]),
    ],
    [
      'OKP with alg -7',
      cose([
        [1, 1],
        [3, -7],
        [-1, 6],
        [-2, xy],
      ]),
    ],
    [
      'OKP on X25519',
      cose([
        [1, 1],
        [3, -8],
        [-1, 4],
        [-2, xy],
      ]),
    ],
    [
      'RSA with alg -7',
      cose([
        [1, 3],
        [3, -7],
        [-1, new Uint8Array(256).fill(0xc5)],
        [-2, Uint8Array.of(1, 0, 1)],
      ]),
    ],
    [
      'RSA with a 1024-bit modulus',
      cose([
        [1, 3],
        [3, -257],
        [-1, new Uint8Array(128).fill(0xc5)],
        [-2, Uint8Array.of(1, 0, 1)],
      ]),
    ],
    [
      'an unknown kty',
      cose([
        [1, 4],
        [3, -7],
      ]),
    ],
    ['a non-map key', encodeCbor([1, 2])],
  ]
  for (const [name, coseKey] of keys) {
    it(`rejects a COSE key: ${name}`, async () => {
      const auth = await authenticator()
      const result = register(auth, { coseKey })
      await expect(result).rejects.toThrow(WebAuthnError)
      await expect(result).rejects.toThrow(/COSE|P-256|Ed25519|RSA/)
    })
  }

  it('rejects malformed input with WebAuthnError only', async () => {
    const c = challenge()
    const good = (await (await authenticator()).makeCredential(c)).response
    const bad = [
      { ...good, clientDataJSON: '!!' },
      { ...good, clientDataJSON: b64urlEncode(new TextEncoder().encode('{')) },
      { ...good, clientDataJSON: b64urlEncode(new TextEncoder().encode('[]')) },
      { ...good, attestationObject: 'A' },
      { ...good, attestationObject: b64urlEncode(Uint8Array.of(0xbf)) },
      { ...good, attestationObject: b64urlEncode(encodeCbor(new Map([['fmt', 'none']]))) },
      { ...good, attestationObject: b64urlEncode(Uint8Array.of(0x5a, 0xff, 0xff, 0xff, 0xff)) },
    ]
    for (const response of bad) {
      await expect(
        verifyRegistration({
          response,
          expectedChallenge: c,
          expectedOrigin: ORIGIN,
          rpId: RP_ID,
          requireUserVerification: false,
        }),
      ).rejects.toThrow(WebAuthnError)
    }
  })
})

describe('authentication checks', () => {
  const cases: [
    string,
    GetOptions,
    { challenge?: string; requireUserVerification?: boolean },
    RegExp,
  ][] = [
    ['a wrong challenge', {}, { challenge: challenge() }, /challenge/],
    ['a wrong type', { type: 'webauthn.create' }, {}, /type/],
    ['a wrong origin', { origin: 'https://evil.test' }, {}, /origin/],
    ['crossOrigin: true', { crossOrigin: true }, {}, /cross-origin/],
    ['a wrong rpId', { rpId: 'evil.test' }, {}, /rpIdHash/],
    ['a cleared UP flag', { userPresent: false }, {}, /presence/],
    [
      'a cleared UV flag while required',
      { userVerified: false },
      { requireUserVerification: true },
      /verification/,
    ],
    ['trailing authenticator data', { authDataSuffix: Uint8Array.of(0) }, {}, /trailing/],
  ]
  for (const [name, options, expected, message] of cases) {
    it(`rejects ${name}`, async () => {
      const auth = await authenticator()
      const reg = await register(auth)
      const result = authenticate(auth, reg, options, expected)
      await expect(result).rejects.toThrow(WebAuthnError)
      await expect(result).rejects.toThrow(message)
    })
  }

  it('rejects a counter that does not increase', async () => {
    const auth = await authenticator()
    const reg = await register(auth)
    const stored = { ...reg, counter: 5 }
    await expect(authenticate(auth, stored, { counter: 5 })).rejects.toThrow(/counter/)
    await expect(authenticate(auth, stored, { counter: 4 })).rejects.toThrow(WebAuthnError)
    await expect(authenticate(auth, stored, { counter: 0 })).rejects.toThrow(WebAuthnError)
    expect(await authenticate(auth, stored, { counter: 6 })).toEqual({ newCounter: 6 })
  })

  it('rejects a malformed ES256 signature', async () => {
    const auth = await authenticator(-7)
    const reg = await register(auth)
    const mutations: ((sig: Uint8Array) => Uint8Array)[] = [
      (sig) => concat(sig, Uint8Array.of(0)), // trailing byte
      (sig) => sig.slice(0, sig.length - 1), // truncated
      (sig) => concat(Uint8Array.of(0x30, sig.length - 1), sig.slice(2)), // wrong length
      (sig) => {
        const s = sig.slice()
        s[2] = 0x03 // r is not an INTEGER
        return s
      },
      (sig) => sig.slice(8, 72), // raw r‖s instead of DER
    ]
    for (const mutate of mutations) {
      const result = authenticate(
        auth,
        reg,
        {},
        {
          mutate: (r) => {
            r.signature = b64urlEncode(mutate(b64urlDecode(r.signature)))
          },
        },
      )
      await expect(result).rejects.toThrow(WebAuthnError)
    }
  })

  it('rejects malformed input with WebAuthnError only', async () => {
    const auth = await authenticator()
    const reg = await register(auth)
    const c = challenge()
    const good = (await auth.getAssertion(c)).response
    const bad = [
      { ...good, authenticatorData: '!' },
      { ...good, authenticatorData: b64urlEncode(new Uint8Array(36)) },
      { ...good, signature: 'A' },
      { ...good, clientDataJSON: b64urlEncode(new TextEncoder().encode('null')) },
    ]
    for (const response of bad) {
      await expect(
        verifyAuthentication({
          response,
          credential: reg,
          expectedChallenge: c,
          expectedOrigin: ORIGIN,
          rpId: RP_ID,
          requireUserVerification: false,
        }),
      ).rejects.toThrow(WebAuthnError)
    }
    await expect(
      verifyAuthentication({
        response: good,
        credential: { ...reg, publicKey: '!' },
        expectedChallenge: c,
        expectedOrigin: ORIGIN,
        rpId: RP_ID,
        requireUserVerification: false,
      }),
    ).rejects.toThrow(WebAuthnError)
  })
})

describe('clientDataChallenge', () => {
  it('reads the challenge, and throws WebAuthnError on malformed client data', async () => {
    const c = challenge()
    const { response } = await (await authenticator()).getAssertion(c)
    expect(clientDataChallenge(response.clientDataJSON)).toBe(c)
    for (const bad of ['!', b64urlEncode(new TextEncoder().encode('{"challenge":1}'))]) {
      expect(() => clientDataChallenge(bad)).toThrow(WebAuthnError)
    }
  })
})

describe('decodeCbor', () => {
  it('decodes the supported types', () => {
    const value = new Map<number | string, CborValue>([
      [1, 0],
      [-1, -25],
      ['big', 2 ** 40],
      ['bytes', Uint8Array.of(1, 2)],
      ['list', ['text', true, false, null]],
    ])
    expect(decodeCbor(encodeCbor(value))).toEqual(value)
  })

  it('rejects trailing bytes', () => {
    expect(() => decodeCbor(Uint8Array.of(0x01, 0x02))).toThrow(Error)
  })

  it('accepts depth 16 and rejects depth 17', () => {
    const nested = (depth: number) =>
      concat(...Array.from({ length: depth }, (_, i) => cborHead(4, i === depth - 1 ? 0 : 1)))
    expect(() => decodeCbor(nested(16))).not.toThrow()
    expect(() => decodeCbor(nested(17))).toThrow(/depth/)
  })

  it('rejects indefinite lengths, oversized lengths and unsupported items', () => {
    const bad = [
      Uint8Array.of(0x9f, 0xff), // indefinite array
      Uint8Array.of(0x5f, 0xff), // indefinite byte string
      Uint8Array.of(0x5a, 0xff, 0xff, 0xff, 0xff), // 4 GiB byte string
      Uint8Array.of(0x9b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff), // huge array
      Uint8Array.of(0x1b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff), // unsafe integer
      Uint8Array.of(0xc0, 0x00), // tag
      Uint8Array.of(0xf9, 0x00, 0x00), // half float
      Uint8Array.of(0xf7), // undefined
      Uint8Array.of(0x1c), // reserved additional info
      Uint8Array.of(0x62, 0xff, 0xfe), // invalid UTF-8
      Uint8Array.of(0xa2, 0x01, 0x00, 0x01, 0x00), // duplicate map key
      Uint8Array.of(0xa1, 0x40, 0x00), // byte-string map key
      Uint8Array.of(0x18), // truncated
      new Uint8Array(0),
    ]
    for (const bytes of bad) expect(() => decodeCbor(bytes)).toThrow(Error)
  })

  it('only ever throws Error instances on random input', () => {
    for (let i = 0; i < 3000; i++) {
      const bytes = randomBytes(1 + (i % 24))
      try {
        decodeCbor(bytes)
      } catch (e) {
        expect(e).toBeInstanceOf(Error)
      }
    }
  })
})
