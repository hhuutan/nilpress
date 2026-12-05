import { b64urlDecode, b64urlEncode, randomBytes } from '../../src/auth/encoding'
import { type CborValue, concat, encodeCbor } from './cbor-encode'

/** A software WebAuthn authenticator for tests, built on WebCrypto and the test CBOR encoder. */

export type Alg = -7 | -8 | -257

/** Overrides shared by both ceremonies, each breaking one thing a verifier must check. */
type CeremonyOverrides = {
  type?: string
  origin?: string
  crossOrigin?: boolean
  rpId?: string
  userPresent?: boolean
  userVerified?: boolean
  counter?: number
  /** Bytes appended to the authenticator data. */
  authDataSuffix?: Uint8Array
}

export type CreateOverrides = CeremonyOverrides & {
  fmt?: string
  /** Replaces the COSE public key in the attested credential data. */
  coseKey?: Uint8Array
}

export type GetOptions = CeremonyOverrides & { userHandle?: string }

export type Registration = {
  id: string
  response: { clientDataJSON: string; attestationObject: string }
}

export type Assertion = {
  id: string
  response: {
    clientDataJSON: string
    authenticatorData: string
    signature: string
    userHandle?: string
  }
}

export type TestAuthenticator = {
  credentialId: string
  coseKey: Uint8Array
  makeCredential(challenge: string, overrides?: CreateOverrides): Promise<Registration>
  getAssertion(challenge: string, options?: GetOptions): Promise<Assertion>
}

const UP = 0x01
const UV = 0x04
const AT = 0x40

const utf8 = (s: string) => new TextEncoder().encode(s)
const sha256 = async (data: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', data.slice()))

function u32(n: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}

/** A minimal DER INTEGER for an unsigned big-endian value. */
function derInteger(bytes: Uint8Array): Uint8Array {
  let i = 0
  while (i < bytes.length - 1 && bytes[i] === 0) i++
  let v = bytes.slice(i)
  if ((v[0] as number) & 0x80) v = concat(Uint8Array.of(0), v)
  return concat(Uint8Array.of(0x02, v.length), v)
}

/** A raw `r‖s` ECDSA signature as the DER `SEQUENCE { r, s }` authenticators send. */
function rawToDer(raw: Uint8Array): Uint8Array {
  const body = concat(derInteger(raw.slice(0, 32)), derInteger(raw.slice(32)))
  return concat(Uint8Array.of(0x30, body.length), body)
}

type Signer = { coseKey: Uint8Array; sign(data: Uint8Array): Promise<Uint8Array> }

async function signerFor(alg: Alg): Promise<Signer> {
  if (alg === -7) {
    const params = { name: 'ECDSA', namedCurve: 'P-256' }
    const pair = (await crypto.subtle.generateKey(params, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const raw = new Uint8Array(
      (await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer,
    )
    const cose = new Map<number, CborValue>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, raw.slice(1, 33)],
      [-3, raw.slice(33, 65)],
    ])
    return {
      coseKey: encodeCbor(cose),
      sign: async (data) =>
        rawToDer(
          new Uint8Array(
            await crypto.subtle.sign(
              { name: 'ECDSA', hash: 'SHA-256' },
              pair.privateKey,
              data.slice(),
            ),
          ),
        ),
    }
  }
  if (alg === -8) {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const raw = new Uint8Array(
      (await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer,
    )
    const cose = new Map<number, CborValue>([
      [1, 1],
      [3, -8],
      [-1, 6],
      [-2, raw],
    ])
    return {
      coseKey: encodeCbor(cose),
      sign: async (data) =>
        new Uint8Array(
          await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, data.slice()),
        ),
    }
  }
  const params = {
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength: 2048,
    publicExponent: Uint8Array.of(1, 0, 1),
    hash: 'SHA-256',
  }
  const pair = (await crypto.subtle.generateKey(params, true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey
  const cose = new Map<number, CborValue>([
    [1, 3],
    [3, -257],
    [-1, b64urlDecode(jwk.n as string)],
    [-2, b64urlDecode(jwk.e as string)],
  ])
  return {
    coseKey: encodeCbor(cose),
    sign: async (data) =>
      new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, data.slice())),
  }
}

function clientData(
  type: string,
  challenge: string,
  origin: string,
  o: CeremonyOverrides,
): Uint8Array {
  return utf8(
    JSON.stringify({
      type: o.type ?? type,
      challenge,
      origin: o.origin ?? origin,
      crossOrigin: o.crossOrigin ?? false,
    }),
  )
}

async function authenticatorData(
  rpId: string,
  o: CeremonyOverrides,
  attested: Uint8Array | null,
): Promise<Uint8Array> {
  let flags = 0
  if (o.userPresent ?? true) flags |= UP
  if (o.userVerified ?? true) flags |= UV
  if (attested !== null) flags |= AT
  return concat(
    await sha256(utf8(o.rpId ?? rpId)),
    Uint8Array.of(flags),
    u32(o.counter ?? 0),
    attested ?? new Uint8Array(0),
    o.authDataSuffix ?? new Uint8Array(0),
  )
}

export async function createAuthenticator(opts: {
  alg: Alg
  rpId: string
  origin: string
}): Promise<TestAuthenticator> {
  const signer = await signerFor(opts.alg)
  const credId = randomBytes(16)
  const credentialId = b64urlEncode(credId)

  return {
    credentialId,
    coseKey: signer.coseKey,

    async makeCredential(challenge, o = {}) {
      const coseKey = o.coseKey ?? signer.coseKey
      const attested = concat(
        new Uint8Array(16),
        Uint8Array.of(credId.length >> 8, credId.length & 0xff),
        credId,
        coseKey,
      )
      const authData = await authenticatorData(opts.rpId, o, attested)
      const attestationObject = encodeCbor(
        new Map<string, CborValue>([
          ['fmt', o.fmt ?? 'none'],
          ['attStmt', new Map()],
          ['authData', authData],
        ]),
      )
      return {
        id: credentialId,
        response: {
          clientDataJSON: b64urlEncode(clientData('webauthn.create', challenge, opts.origin, o)),
          attestationObject: b64urlEncode(attestationObject),
        },
      }
    },

    async getAssertion(challenge, o = {}) {
      const cdj = clientData('webauthn.get', challenge, opts.origin, o)
      const authData = await authenticatorData(opts.rpId, o, null)
      const signature = await signer.sign(concat(authData, await sha256(cdj)))
      const response: Assertion['response'] = {
        clientDataJSON: b64urlEncode(cdj),
        authenticatorData: b64urlEncode(authData),
        signature: b64urlEncode(signature),
      }
      if (o.userHandle !== undefined) response.userHandle = o.userHandle
      return { id: credentialId, response }
    },
  }
}
