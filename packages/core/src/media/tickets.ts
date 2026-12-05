import { b64urlDecode, b64urlEncode, timingSafeEqual } from '../auth/encoding'
import { siteHmac } from '../auth/site-secret'

/** How long a ticket stays valid: its files must be sent within 15 minutes. */
export const TICKET_TTL_MS = 15 * 60 * 1000

/**
 * What a ticket allows: sending `files` of the upload `id`, for `scope` (the media library, or
 * the attachments of form `<name>`), until `exp` (ms since the epoch). `actor` started it. A
 * file of a form ticket also names its attachments `field` and the `filename` it was chosen as.
 */
export type TicketPayload = {
  v: 1
  scope: 'media' | `form:${string}`
  id: string
  actor: string | null
  exp: number
  files: TicketFile[]
}

export type TicketFile = {
  name: string
  size: number
  kind: 'image' | 'file'
  field?: string
  filename?: string
}

/** Longer tokens are refused before any decoding (a ticket of four files is about 1 KB). */
export const MAX_TOKEN_LENGTH = 8192
const B64URL = /^[A-Za-z0-9_-]+$/
const encoder = new TextEncoder()

const mac = (secret: Uint8Array, body: string) => siteHmac(secret, `ticket\0${body}`)

/** `<base64url of the JSON payload>.<base64url of HMAC-SHA256(secret, "ticket\0" + first part)>`. */
export async function signTicket(secret: Uint8Array, payload: TicketPayload): Promise<string> {
  const body = b64urlEncode(encoder.encode(JSON.stringify(payload)))
  return `${body}.${b64urlEncode(await mac(secret, body))}`
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const optionalString = (v: unknown) => v === undefined || typeof v === 'string'

function isFile(v: unknown): v is TicketFile {
  return (
    isObject(v) &&
    typeof v.name === 'string' &&
    Number.isSafeInteger(v.size) &&
    (v.kind === 'image' || v.kind === 'file') &&
    optionalString(v.field) &&
    optionalString(v.filename)
  )
}

function isPayload(v: unknown): v is TicketPayload {
  return (
    isObject(v) &&
    v.v === 1 &&
    typeof v.scope === 'string' &&
    (v.scope === 'media' || v.scope.startsWith('form:')) &&
    typeof v.id === 'string' &&
    (v.actor === null || typeof v.actor === 'string') &&
    typeof v.exp === 'number' &&
    Array.isArray(v.files) &&
    v.files.every(isFile)
  )
}

/** The two base64url parts of a token of the ticket form, else `null`. */
function partsOf(token: string): [string, string] | null {
  if (token.length > MAX_TOKEN_LENGTH) return null
  const dot = token.indexOf('.')
  const body = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  if (dot < 1 || !B64URL.test(body) || !B64URL.test(sig)) return null
  return [body, sig]
}

/** The version 1 payload `body` encodes when it has not expired at `nowMs`, else `null`. */
function payloadOf(body: string, nowMs: number): TicketPayload | null {
  let payload: unknown
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)))
  } catch {
    return null
  }
  if (!isPayload(payload) || payload.exp <= nowMs) return null
  return payload
}

/**
 * The payload of `token` when its MAC is right (compared in constant time), it has not expired
 * at `nowMs` and it is version 1; else `null`. The caller still checks the scope and the id.
 */
export async function verifyTicket(
  secret: Uint8Array,
  token: string,
  nowMs: number,
): Promise<TicketPayload | null> {
  const parts = partsOf(token)
  if (parts === null) return null
  const [body, sig] = parts
  // The canonical encoding is compared (in constant time), so that each ticket has one form:
  // the last of 43 characters carries 2 unused bits, which decoding would ignore.
  const expected = encoder.encode(b64urlEncode(await mac(secret, body)))
  if (!timingSafeEqual(encoder.encode(sig), expected)) return null
  return payloadOf(body, nowMs)
}

/**
 * The payload of `token`, as `verifyTicket` reads it but WITHOUT checking its MAC: only for a
 * token whose SHA-256 the caller then matches against the hash it stored when it signed that
 * very token (a form upload's pending row), which authenticates it without the site secret.
 */
export function unverifiedTicket(token: string, nowMs: number): TicketPayload | null {
  const parts = partsOf(token)
  return parts === null ? null : payloadOf(parts[0], nowMs)
}
