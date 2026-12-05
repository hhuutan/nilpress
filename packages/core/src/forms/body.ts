import { ApiError } from '../api/errors'

const tooLarge = (cap: number) =>
  new ApiError(
    'payload_too_large',
    `The request must declare a Content-Length of at most ${cap} bytes`,
  )

/**
 * A 413 when `Content-Length` is missing (unless `optional`), malformed or over `cap`, before
 * any body is read.
 */
export function checkContentLength(req: Request, cap: number, optional = false): void {
  const raw = req.headers.get('content-length')
  if (raw === null && optional) return
  if (raw === null || !/^\d{1,15}$/.test(raw) || Number(raw) > cap) throw tooLarge(cap)
}

/**
 * The request body, at most `cap` bytes: `Content-Length` is checked first (missing or over
 * `cap` → 413 without reading), then the bytes are counted as they arrive and the read stops
 * with a 413 once they pass `cap`, whatever the header said. With `lengthOptional`, a request
 * that declares no length (a chunked body) is accepted and only counted.
 */
export async function boundedBody(
  req: Request,
  cap: number,
  opts: { lengthOptional?: boolean } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  checkContentLength(req, cap, opts.lengthOptional === true)
  if (req.body === null) return new Uint8Array(0)
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > cap) {
      await reader.cancel().catch(() => {})
      throw tooLarge(cap)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}
