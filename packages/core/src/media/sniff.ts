/** What `sniffType` returns for HTML, SVG or any other markup: never accepted. */
export const MARKUP = 'text/html-or-svg'

const SVG_SCAN_BYTES = 1024

const startsWith = (bytes: Uint8Array, sig: readonly number[], at = 0) =>
  bytes.length >= at + sig.length && sig.every((b, i) => bytes[at + i] === b)

const ascii = (bytes: Uint8Array, from: number, to: number) =>
  String.fromCharCode(...bytes.subarray(from, Math.min(to, bytes.length)))

/** Space, tab, LF, VT, FF or CR. */
const isSpace = (b: number | undefined) => b === 0x20 || (b !== undefined && b >= 0x09 && b <= 0x0d)

/** A leading `<` after an optional UTF-8 BOM and whitespace, or `<svg` in the first 1 KB. */
function isMarkup(bytes: Uint8Array): boolean {
  let i = startsWith(bytes, [0xef, 0xbb, 0xbf]) ? 3 : 0
  while (isSpace(bytes[i])) i++
  if (bytes[i] === 0x3c) return true
  return ascii(bytes, 0, SVG_SCAN_BYTES).toLowerCase().includes('<svg')
}

const AVIF_BRANDS = new Set(['avif', 'avis'])
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc'])
const HEIF_BRANDS = new Set(['heif', 'mif1', 'msf1'])

/** An ISO-BMFF `ftyp` box: AVIF, HEIC or HEIF by its major and compatible brands. */
function isoBmffType(bytes: Uint8Array): string | null {
  if (bytes.length < 12 || ascii(bytes, 4, 8) !== 'ftyp') return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const boxSize = Math.min(view.getUint32(0), bytes.length)
  const brands = [ascii(bytes, 8, 12)]
  for (let at = 16; at + 4 <= boxSize; at += 4) brands.push(ascii(bytes, at, at + 4))
  if (brands.some((b) => AVIF_BRANDS.has(b))) return 'image/avif'
  if (brands.some((b) => HEIC_BRANDS.has(b))) return 'image/heic'
  if (brands.some((b) => HEIF_BRANDS.has(b))) return 'image/heif'
  return null
}

/**
 * The content type of `bytes` by magic bytes: WebP, AVIF, JPEG, PNG, GIF, PDF, HEIC or HEIF.
 * Markup (HTML, SVG, XML) is `'text/html-or-svg'`, checked first so a polyglot never passes as
 * an image. Anything else is `null`.
 */
export function sniffType(bytes: Uint8Array): string | null {
  if (isMarkup(bytes)) return MARKUP
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  const head = ascii(bytes, 0, 6)
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  if (head.startsWith('%PDF-')) return 'application/pdf'
  return isoBmffType(bytes)
}

/** The file extension for a type `sniffType` recognises; `null` for anything else. */
export function extensionFor(type: string): string | null {
  return EXTENSIONS[type] ?? null
}

const EXTENSIONS: Record<string, string> = {
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'application/pdf': 'pdf',
}
