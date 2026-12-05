import { ApiError } from '../api/errors'
import { MARKUP, sniffType } from './sniff'

/** The sniffer looks at the first 1 KB (where `<svg` is searched for). */
const SNIFF_BYTES = 1024

export type StreamOptions = {
  /** The exact number of bytes the body must have. */
  size: number
  /** The type to store for the sniffed one (`null` when unrecognised), or `null` to refuse. */
  accept: (sniffed: string | null) => string | null
  /** The metadata of the object, for the accepted type. */
  metadata: (type: string) => {
    httpMetadata: R2HTTPMetadata
    customMetadata?: Record<string, string>
  }
}

function concat(chunks: Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1) return chunks[0] as Uint8Array
  const out = new Uint8Array(length)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

/** The error a `FixedLengthStream` fails with when it sees fewer or more bytes. */
const isLengthError = (err: unknown) =>
  err instanceof TypeError && err.message.includes('FixedLengthStream')

const sizeMismatch = (size: number) =>
  new ApiError('bad_request', `The body must be exactly ${size} bytes`)

/**
 * Streams the body of `req` into `bucket` under `key`, buffering only its head. The head is
 * what the first reads return until at least 1 KB or the end (the runtime's first read is about
 * 6.4 KB); its sniffed type goes to `accept`. Markup, or a type `accept` refuses, is a 422
 * `validation_failed` (`details: [{ path: <the key's last segment>, code: 'type' }]`) and
 * nothing is stored. The rest is piped through a `FixedLengthStream` of `size` bytes while
 * `bucket.put` reads it; a body of any other length is a 400 `bad_request`, and whatever was
 * stored is deleted.
 */
export async function streamToBucket(
  req: Request,
  bucket: R2Bucket,
  key: string,
  opts: StreamOptions,
): Promise<{ type: string; size: number }> {
  const body = req.body
  if (body === null) throw sizeMismatch(opts.size)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  let ended = false
  try {
    while (length < SNIFF_BYTES) {
      const read = await reader.read()
      if (read.done) {
        ended = true
        break
      }
      chunks.push(read.value)
      length += read.value.byteLength
    }
  } catch {
    // The body broke off.
    throw sizeMismatch(opts.size)
  }
  const head = concat(chunks, length)
  const sniffed = sniffType(head)
  const type = sniffed === MARKUP ? null : opts.accept(sniffed)
  if (type === null) {
    await reader.cancel().catch(() => {})
    throw new ApiError('validation_failed', 'This type of file is not accepted', {
      details: [{ path: key.slice(key.lastIndexOf('/') + 1), code: 'type' }],
    })
  }
  if (length > opts.size || (ended && length !== opts.size)) {
    await reader.cancel().catch(() => {})
    throw sizeMismatch(opts.size)
  }
  reader.releaseLock()

  const fixed = new FixedLengthStream(opts.size)
  // Not awaited before the put starts: each write waits for the put to read it.
  const pump = (async () => {
    const writer = fixed.writable.getWriter()
    await writer.write(head)
    if (ended) {
      await writer.close()
      return
    }
    writer.releaseLock()
    await body.pipeTo(fixed.writable)
  })()
  const [pumped, stored] = await Promise.allSettled([
    pump,
    bucket.put(key, fixed.readable, opts.metadata(type)),
  ])
  if (pumped.status === 'rejected' || stored.status === 'rejected') {
    await bucket.delete(key).catch((err) => {
      console.error(`Nilpress: could not delete the partial upload ${key}`, err)
    })
    // R2's own failure is a 500; a body of another length, or one that broke off, is the
    // client's (the fixed-length stream fails the put with a TypeError naming itself).
    if (stored.status === 'rejected' && !isLengthError(stored.reason)) throw stored.reason
    throw sizeMismatch(opts.size)
  }
  return { type, size: opts.size }
}
