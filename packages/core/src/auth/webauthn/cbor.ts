/**
 * A minimal CBOR (RFC 8949) decoder for WebAuthn: unsigned and negative integers, byte and
 * text strings, arrays, maps (integer or text keys, decoded as `Map`), `true`, `false` and
 * `null`. Definite lengths only; no tags, floats or `undefined`.
 */

export class CborError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CborError'
  }
}

const MAX_DEPTH = 16
const utf8 = new TextDecoder('utf-8', { fatal: true })

class Reader {
  pos: number
  constructor(
    readonly bytes: Uint8Array,
    start: number,
  ) {
    this.pos = start
  }

  get remaining(): number {
    return this.bytes.length - this.pos
  }

  take(n: number): Uint8Array {
    if (n > this.remaining) throw new CborError('Unexpected end of input')
    const out = this.bytes.slice(this.pos, this.pos + n)
    this.pos += n
    return out
  }

  /** The argument of an item head: the value, length or count that follows the major type. */
  argument(info: number): number {
    if (info < 24) return info
    if (info === 31) throw new CborError('Indefinite lengths are not supported')
    if (info > 27) throw new CborError(`Reserved additional information ${info}`)
    const size = 1 << (info - 24)
    const bytes = this.take(size)
    let n = 0
    for (const b of bytes) n = n * 256 + b
    if (!Number.isSafeInteger(n)) throw new CborError('Integer too large')
    return n
  }
}

function decodeItem(r: Reader, depth: number): unknown {
  const head = r.take(1)[0] as number
  const major = head >> 5
  const info = head & 0x1f

  if (major === 7) {
    if (info === 20) return false
    if (info === 21) return true
    if (info === 22) return null
    throw new CborError(`Unsupported simple value or float (${info})`)
  }
  if (major === 6) throw new CborError('Tags are not supported')

  const n = r.argument(info)
  switch (major) {
    case 0:
      return n
    case 1:
      return -1 - n
    case 2:
      return r.take(n)
    case 3:
      try {
        return utf8.decode(r.take(n))
      } catch (e) {
        if (e instanceof CborError) throw e
        throw new CborError('Invalid UTF-8 in a text string')
      }
  }

  // Arrays and maps: every element needs at least one byte, so a count beyond the remaining
  // input is rejected before any work is done.
  if (depth > MAX_DEPTH) throw new CborError(`Nesting depth exceeds ${MAX_DEPTH}`)
  if (major === 4) {
    if (n > r.remaining) throw new CborError('Array length exceeds the input')
    const out: unknown[] = []
    for (let i = 0; i < n; i++) out.push(decodeItem(r, depth + 1))
    return out
  }
  if (n * 2 > r.remaining) throw new CborError('Map length exceeds the input')
  const out = new Map<number | string, unknown>()
  for (let i = 0; i < n; i++) {
    const key = decodeItem(r, depth + 1)
    if (typeof key !== 'number' && typeof key !== 'string') {
      throw new CborError('Map keys must be integers or text')
    }
    if (out.has(key)) throw new CborError('Duplicate map key')
    out.set(key, decodeItem(r, depth + 1))
  }
  return out
}

/** Decodes one CBOR item starting at `offset`; returns it with the offset just past it. */
export function decodeCborItem(bytes: Uint8Array, offset = 0): { value: unknown; end: number } {
  const r = new Reader(bytes, offset)
  const value = decodeItem(r, 1)
  return { value, end: r.pos }
}

/** Decodes `bytes` as exactly one CBOR item. Throws `CborError` on anything else. */
export function decodeCbor(bytes: Uint8Array): unknown {
  const { value, end } = decodeCborItem(bytes)
  if (end !== bytes.length) throw new CborError('Trailing bytes after the CBOR item')
  return value
}
