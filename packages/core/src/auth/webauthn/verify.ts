/**
 * WebAuthn registration and authentication verification (W3C WebAuthn Level 2, §7.1 and
 * §7.2) for attestation `'none'`. All binary inputs and outputs are base64url.
 */

import { b64urlDecode, b64urlEncode, timingSafeEqual } from '../encoding'
import { decodeCbor, decodeCborItem } from './cbor'
import { importCoseKey, verifyCoseSignature } from './cose'

/** A failed WebAuthn check; the message names the check. */
export class WebAuthnError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WebAuthnError'
  }
}

export type RegistrationInput = {
  response: { clientDataJSON: string; attestationObject: string }
  expectedChallenge: string
  expectedOrigin: string
  rpId: string
  requireUserVerification: boolean
}

export type RegisteredCredential = {
  credentialId: string
  publicKey: string
  alg: number
  counter: number
}

export type AuthenticationInput = {
  response: { clientDataJSON: string; authenticatorData: string; signature: string }
  credential: { publicKey: string; alg: number; counter: number }
  expectedChallenge: string
  expectedOrigin: string
  rpId: string
  requireUserVerification: boolean
}

type ClientData = { type: string; challenge: string; origin: string; crossOrigin?: unknown }

type AuthenticatorData = {
  rpIdHash: Uint8Array
  flags: number
  counter: number
  attested: { credentialId: Uint8Array; publicKey: Uint8Array } | null
}

const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_AT = 0x40
const FLAG_ED = 0x80
const CREDENTIAL_ID_MAX = 1023

const utf8 = new TextDecoder('utf-8', { fatal: true })

function decode(b64url: string, field: string): Uint8Array<ArrayBuffer> {
  try {
    return b64urlDecode(b64url)
  } catch {
    throw new WebAuthnError(`${field} is not valid base64url`)
  }
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data.slice()))
}

function parseClientData(clientDataJSON: string): { data: ClientData; bytes: Uint8Array } {
  const bytes = decode(clientDataJSON, 'clientDataJSON')
  let data: unknown
  try {
    data = JSON.parse(utf8.decode(bytes))
  } catch {
    throw new WebAuthnError('clientDataJSON is not valid JSON')
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new WebAuthnError('clientDataJSON is not an object')
  }
  const { type, challenge, origin } = data as Record<string, unknown>
  if (typeof type !== 'string' || typeof challenge !== 'string' || typeof origin !== 'string') {
    throw new WebAuthnError('clientDataJSON lacks type, challenge or origin')
  }
  return { data: data as ClientData, bytes }
}

/** The challenge a response's `clientDataJSON` claims, for looking up the issued challenge. */
export function clientDataChallenge(clientDataJSON: string): string {
  return parseClientData(clientDataJSON).data.challenge
}

function checkClientData(
  data: ClientData,
  type: 'webauthn.create' | 'webauthn.get',
  expectedChallenge: string,
  expectedOrigin: string,
): void {
  if (data.type !== type) throw new WebAuthnError(`clientDataJSON type is not ${type}`)
  // Bytes, not strings: base64url can spell the same bytes more than one way.
  const challenge = decode(data.challenge, 'challenge')
  if (!timingSafeEqual(challenge, decode(expectedChallenge, 'expected challenge'))) {
    throw new WebAuthnError('challenge does not match')
  }
  if (data.origin !== expectedOrigin) throw new WebAuthnError('origin does not match')
  if (data.crossOrigin === true) throw new WebAuthnError('cross-origin requests are not allowed')
}

/**
 * rpIdHash(32) | flags(1) | signCount(4) | [attested credential data] | [extensions]. The
 * attested data and extensions must account for every remaining byte.
 */
function parseAuthenticatorData(bytes: Uint8Array): AuthenticatorData {
  if (bytes.length < 37) throw new WebAuthnError('authenticator data is too short')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const flags = bytes[32] as number
  let pos = 37
  let attested: AuthenticatorData['attested'] = null
  if (flags & FLAG_AT) {
    if (bytes.length < pos + 18) throw new WebAuthnError('attested credential data is truncated')
    const idLength = view.getUint16(pos + 16)
    pos += 18
    if (idLength === 0 || idLength > CREDENTIAL_ID_MAX || pos + idLength > bytes.length) {
      throw new WebAuthnError('credential id length is out of range')
    }
    const credentialId = bytes.slice(pos, pos + idLength)
    pos += idLength
    const { end } = decodeCborItem(bytes, pos)
    attested = { credentialId, publicKey: bytes.slice(pos, end) }
    pos = end
  }
  if (flags & FLAG_ED) {
    const { value, end } = decodeCborItem(bytes, pos)
    if (!(value instanceof Map)) throw new WebAuthnError('extensions must be a map')
    pos = end
  }
  if (pos !== bytes.length) throw new WebAuthnError('trailing bytes in authenticator data')
  return { rpIdHash: bytes.slice(0, 32), flags, counter: view.getUint32(33), attested }
}

async function checkAuthenticatorData(
  data: AuthenticatorData,
  rpId: string,
  requireUserVerification: boolean,
): Promise<void> {
  if (!timingSafeEqual(data.rpIdHash, await sha256(new TextEncoder().encode(rpId)))) {
    throw new WebAuthnError('rpIdHash does not match')
  }
  if (!(data.flags & FLAG_UP)) throw new WebAuthnError('user presence flag is not set')
  if (requireUserVerification && !(data.flags & FLAG_UV)) {
    throw new WebAuthnError('user verification flag is not set')
  }
}

/** Runs `fn`, turning any non-`WebAuthnError` (malformed CBOR, keys, ...) into one. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof WebAuthnError) throw e
    throw new WebAuthnError(`malformed response: ${e instanceof Error ? e.message : 'unknown'}`)
  }
}

/** Verifies a `navigator.credentials.create()` response with attestation `'none'`. */
export function verifyRegistration(input: RegistrationInput): Promise<RegisteredCredential> {
  return guarded(async () => {
    const { data } = parseClientData(input.response.clientDataJSON)
    checkClientData(data, 'webauthn.create', input.expectedChallenge, input.expectedOrigin)

    const attestation = decodeCbor(decode(input.response.attestationObject, 'attestationObject'))
    if (!(attestation instanceof Map)) throw new WebAuthnError('attestationObject is not a map')
    const fmt = attestation.get('fmt')
    if (fmt !== 'none')
      throw new WebAuthnError(`attestation format ${String(fmt)} is not supported`)
    const attStmt = attestation.get('attStmt')
    if (!(attStmt instanceof Map) || attStmt.size !== 0) {
      throw new WebAuthnError('attStmt must be empty for attestation none')
    }
    const authData = attestation.get('authData')
    if (!(authData instanceof Uint8Array)) throw new WebAuthnError('authData must be bytes')

    const parsed = parseAuthenticatorData(authData)
    await checkAuthenticatorData(parsed, input.rpId, input.requireUserVerification)
    if (parsed.attested === null)
      throw new WebAuthnError('attested credential data flag is not set')
    const { alg } = await importCoseKey(parsed.attested.publicKey)

    return {
      credentialId: b64urlEncode(parsed.attested.credentialId),
      publicKey: b64urlEncode(parsed.attested.publicKey),
      alg,
      counter: parsed.counter,
    }
  })
}

/** Verifies a `navigator.credentials.get()` response against a stored credential. */
export function verifyAuthentication(input: AuthenticationInput): Promise<{ newCounter: number }> {
  return guarded(async () => {
    const { data, bytes: clientDataBytes } = parseClientData(input.response.clientDataJSON)
    checkClientData(data, 'webauthn.get', input.expectedChallenge, input.expectedOrigin)

    const authData = decode(input.response.authenticatorData, 'authenticatorData')
    const parsed = parseAuthenticatorData(authData)
    if (parsed.attested !== null) throw new WebAuthnError('unexpected attested credential data')
    await checkAuthenticatorData(parsed, input.rpId, input.requireUserVerification)

    const key = await importCoseKey(decode(input.credential.publicKey, 'stored public key'))
    if (key.alg !== input.credential.alg) throw new WebAuthnError('stored algorithm does not match')
    const signed = new Uint8Array(authData.length + 32)
    signed.set(authData)
    signed.set(await sha256(clientDataBytes), authData.length)
    const signature = decode(input.response.signature, 'signature')
    if (!(await verifyCoseSignature(key, signature, signed))) {
      throw new WebAuthnError('signature is invalid')
    }

    const stored = input.credential.counter
    const counter = parsed.counter
    if ((stored !== 0 || counter !== 0) && counter <= stored) {
      throw new WebAuthnError('signature counter did not increase')
    }
    return { newCounter: counter }
  })
}
