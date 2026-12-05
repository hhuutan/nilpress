/**
 * COSE public keys (RFC 9053) for the three WebAuthn algorithms Nilpress accepts, imported
 * into WebCrypto: ES256 (EC2 P-256, alg -7), EdDSA (OKP Ed25519, alg -8) and RS256 (RSA
 * RSASSA-PKCS1-v1_5 with SHA-256, alg -257).
 */

import { b64urlEncode } from '../encoding'
import { decodeCbor } from './cbor'

export class CoseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CoseError'
  }
}

export type CoseAlg = -7 | -8 | -257
export type CosePublicKey = { alg: CoseAlg; key: CryptoKey }

// COSE key labels and values.
const KTY = 1
const ALG = 3
const CRV = -1 // EC2 and OKP
const X = -2 // EC2 and OKP
const Y = -3 // EC2
const N = -1 // RSA
const E = -2 // RSA
const KTY_OKP = 1
const KTY_EC2 = 2
const KTY_RSA = 3
const CRV_P256 = 1
const CRV_ED25519 = 6

const RSA_MIN_BYTES = 256 // 2048 bits
const RSA_MAX_BYTES = 512 // 4096 bits

function bytesAt(key: Map<unknown, unknown>, label: number, name: string): Uint8Array {
  const value = key.get(label)
  if (!(value instanceof Uint8Array)) throw new CoseError(`COSE key ${name} must be bytes`)
  return value
}

function stripLeadingZeros(bytes: Uint8Array): Uint8Array {
  let i = 0
  while (i < bytes.length - 1 && bytes[i] === 0) i++
  return bytes.slice(i)
}

async function importKey(
  format: 'raw' | 'jwk',
  data: Uint8Array | JsonWebKey,
  algorithm: Parameters<SubtleCrypto['importKey']>[2],
): Promise<CryptoKey> {
  try {
    return format === 'raw'
      ? await crypto.subtle.importKey('raw', (data as Uint8Array).slice(), algorithm, false, [
          'verify',
        ])
      : await crypto.subtle.importKey('jwk', data as JsonWebKey, algorithm, false, ['verify'])
  } catch {
    throw new CoseError('The COSE key is not a valid public key')
  }
}

/** Parses and imports a CBOR-encoded COSE public key. Any other key type or combination fails. */
export async function importCoseKey(cose: Uint8Array): Promise<CosePublicKey> {
  const key = decodeCbor(cose)
  if (!(key instanceof Map)) throw new CoseError('The COSE key must be a map')
  const kty = key.get(KTY)
  const alg = key.get(ALG)

  if (kty === KTY_EC2 && alg === -7) {
    if (key.get(CRV) !== CRV_P256) throw new CoseError('EC2 keys must use P-256')
    const x = bytesAt(key, X, 'x')
    const y = bytesAt(key, Y, 'y')
    if (x.length !== 32 || y.length !== 32)
      throw new CoseError('P-256 coordinates must be 32 bytes')
    const point = new Uint8Array(65)
    point[0] = 0x04
    point.set(x, 1)
    point.set(y, 33)
    return { alg, key: await importKey('raw', point, { name: 'ECDSA', namedCurve: 'P-256' }) }
  }
  if (kty === KTY_OKP && alg === -8) {
    if (key.get(CRV) !== CRV_ED25519) throw new CoseError('OKP keys must use Ed25519')
    const x = bytesAt(key, X, 'x')
    if (x.length !== 32) throw new CoseError('Ed25519 keys must be 32 bytes')
    return { alg, key: await importKey('raw', x, { name: 'Ed25519' }) }
  }
  if (kty === KTY_RSA && alg === -257) {
    const n = stripLeadingZeros(bytesAt(key, N, 'n'))
    const e = stripLeadingZeros(bytesAt(key, E, 'e'))
    if (n.length < RSA_MIN_BYTES || n.length > RSA_MAX_BYTES) {
      throw new CoseError('RSA moduli must be 2048 to 4096 bits')
    }
    const jwk: JsonWebKey = { kty: 'RSA', n: b64urlEncode(n), e: b64urlEncode(e), ext: true }
    return {
      alg,
      key: await importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }),
    }
  }
  throw new CoseError(`Unsupported COSE key type ${String(kty)} with alg ${String(alg)}`)
}

/**
 * Converts a DER `SEQUENCE { r INTEGER, s INTEGER }` ECDSA P-256 signature to the raw
 * 64-byte `r‖s` form WebCrypto expects. Anything but a strict, minimal encoding fails.
 */
function derToRaw(der: Uint8Array): Uint8Array {
  if (der.length < 8 || der[0] !== 0x30 || (der[1] as number) >= 0x80) {
    throw new CoseError('Malformed DER signature')
  }
  if (der[1] !== der.length - 2) throw new CoseError('DER signature length mismatch')
  const raw = new Uint8Array(64)
  let pos = 2
  for (const offset of [0, 32]) {
    if (der[pos] !== 0x02) throw new CoseError('DER signature value is not an INTEGER')
    const len = der[pos + 1] as number
    if (len < 1 || len > 33 || pos + 2 + len > der.length) {
      throw new CoseError('DER INTEGER length is out of range')
    }
    let value = der.subarray(pos + 2, pos + 2 + len)
    if ((value[0] as number) & 0x80) throw new CoseError('DER INTEGER is negative')
    if (value[0] === 0 && len > 1) {
      if (!((value[1] as number) & 0x80)) throw new CoseError('DER INTEGER is not minimal')
      value = value.subarray(1)
    }
    if (value.length > 32) throw new CoseError('DER INTEGER is too large')
    raw.set(value, offset + 32 - value.length)
    pos += 2 + len
  }
  if (pos !== der.length) throw new CoseError('Trailing bytes in DER signature')
  return raw
}

/** Verifies `signature` over `data` with an imported COSE key. */
export async function verifyCoseSignature(
  { alg, key }: CosePublicKey,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  const bytes = data.slice()
  if (alg === -7) {
    return crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      derToRaw(signature).slice(),
      bytes,
    )
  }
  if (alg === -8) return crypto.subtle.verify({ name: 'Ed25519' }, key, signature.slice(), bytes)
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature.slice(), bytes)
}
