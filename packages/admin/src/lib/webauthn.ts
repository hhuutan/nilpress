/** Wire shapes of core's passkey routes, and the conversions the browser API needs. */

export type CreateOptionsJson = {
  challenge: string
  rp: { id: string; name: string }
  user: { id: string; name: string; displayName: string }
  pubKeyCredParams: { type: string; alg: number }[]
  attestation?: string
  excludeCredentials?: { type: string; id: string }[]
  authenticatorSelection?: {
    residentKey?: string
    requireResidentKey?: boolean
    userVerification?: string
  }
}

export type GetOptionsJson = {
  challenge: string
  rpId: string
  userVerification?: string
}

/** The JSON a credential is sent as: `id` plus base64url-encoded response parts. */
export type CredentialJson = { id: string; response: Record<string, string> }

export function b64urlToBuffer(s: string): ArrayBuffer {
  const padded = s
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(s.length / 4) * 4, '=')
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

export function bufferToB64url(buf: ArrayBuffer): string {
  let bin = ''
  for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** `navigator.credentials.create` options from `POST /auth/passkeys/register/options`. */
export function toCreateOptions(json: CreateOptionsJson): PublicKeyCredentialCreationOptions {
  const out: PublicKeyCredentialCreationOptions = {
    challenge: b64urlToBuffer(json.challenge),
    rp: json.rp,
    user: { ...json.user, id: b64urlToBuffer(json.user.id) },
    pubKeyCredParams: json.pubKeyCredParams as PublicKeyCredentialParameters[],
  }
  if (json.attestation !== undefined)
    out.attestation = json.attestation as AttestationConveyancePreference
  if (json.excludeCredentials !== undefined) {
    out.excludeCredentials = json.excludeCredentials.map((c) => ({
      type: 'public-key',
      id: b64urlToBuffer(c.id),
    }))
  }
  if (json.authenticatorSelection !== undefined) {
    out.authenticatorSelection = json.authenticatorSelection as AuthenticatorSelectionCriteria
  }
  return out
}

/** `navigator.credentials.get` options from `POST /auth/passkeys/login/options`. */
export function toGetOptions(json: GetOptionsJson): PublicKeyCredentialRequestOptions {
  const out: PublicKeyCredentialRequestOptions = {
    challenge: b64urlToBuffer(json.challenge),
    rpId: json.rpId,
  }
  if (json.userVerification !== undefined) {
    out.userVerification = json.userVerification as UserVerificationRequirement
  }
  return out
}

/** The body core's verify routes take: a registration or an assertion, parts as base64url. */
export function credentialToJson(credential: PublicKeyCredential): CredentialJson {
  const r = credential.response as Partial<AuthenticatorAttestationResponse> &
    Partial<AuthenticatorAssertionResponse>
  const response: Record<string, string> = {}
  const put = (key: string, value: ArrayBuffer | null | undefined) => {
    if (value !== null && value !== undefined) response[key] = bufferToB64url(value)
  }
  put('clientDataJSON', r.clientDataJSON)
  put('attestationObject', r.attestationObject)
  put('authenticatorData', r.authenticatorData)
  put('signature', r.signature)
  put('userHandle', r.userHandle)
  return { id: credential.id, response }
}
