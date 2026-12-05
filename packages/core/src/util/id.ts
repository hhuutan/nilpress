const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
const ID_LENGTH = 12
// 252 = 36 * 7, the largest multiple of 36 that fits in a byte; bytes >= 252 are rejected to avoid modulo bias.
const LIMIT = 252

/** What `newId`, `newUuid` and `randomBytes` return while the startup warm-up runs. */
export interface WarmUpIds {
  id(): string
  uuid(): string
  bytes(n: number): Uint8Array<ArrayBuffer>
}

/**
 * Where `newId`, `newUuid` and `randomBytes` take their values while the startup warm-up runs
 * (`system/warm-up.ts`): global scope forbids random values, and its requests write only to
 * in-memory stubs. `null` the rest of the time.
 */
let warmUpIds: WarmUpIds | null = null

/** Sets (or, with `null`, clears) the ids of the startup warm-up. Only the warm-up calls it. */
export function setWarmUpIds(ids: WarmUpIds | null): void {
  warmUpIds = ids
}

export function newId(): string {
  if (warmUpIds !== null) return warmUpIds.id()
  let out = ''
  while (out.length < ID_LENGTH) {
    const bytes = crypto.getRandomValues(new Uint8Array(ID_LENGTH * 2))
    for (const b of bytes) {
      if (b >= LIMIT) continue
      out += ALPHABET[b % 36]
      if (out.length === ID_LENGTH) break
    }
  }
  return out
}

/** A random UUID (`crypto.randomUUID`). */
export function newUuid(): string {
  if (warmUpIds !== null) return warmUpIds.uuid()
  return crypto.randomUUID()
}

/** `n` random bytes (`crypto.getRandomValues`): session tokens, API token secrets, challenges. */
export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  if (warmUpIds !== null) return warmUpIds.bytes(n)
  return crypto.getRandomValues(new Uint8Array(n))
}
