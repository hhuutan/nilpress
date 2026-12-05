/**
 * In-browser image compression. This module is loaded with `import()` (chunk `compress-*`) and
 * imports nothing, so the chunk stays small and the app never pays for it before an upload.
 */

export type CompressErrorCode = 'decode_failed' | 'too_large'

/** A photo that cannot be compressed: the caller shows a localized message for `code`. */
export class CompressError extends Error {
  readonly code: CompressErrorCode
  constructor(code: CompressErrorCode) {
    super(code)
    this.name = 'CompressError'
    this.code = code
  }
}

export type Compressed = {
  /** The width and height of the largest variant. */
  width: number
  height: number
  type: 'image/webp' | 'image/jpeg'
  /** Ascending widths, at most four. */
  variants: { width: number; blob: Blob }[]
}

const WIDTHS = [480, 960, 1920]
const TOP_WIDTH = 1920
const MAX_PIXELS = 40_000_000
const QUALITY = 0.82

type Drawing = {
  fillStyle?: string
  fillRect?: (x: number, y: number, w: number, h: number) => void
  drawImage: (image: ImageBitmap, dx: number, dy: number, dw: number, dh: number) => void
  imageSmoothingQuality?: string
}

/** Draws the photo; JPEG has no alpha, so it gets a white ground instead of black. */
function paint(ctx: Drawing, bitmap: ImageBitmap, width: number, height: number, type: string) {
  ctx.imageSmoothingQuality = 'high'
  if (type === 'image/jpeg' && ctx.fillRect !== undefined) {
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
  }
  ctx.drawImage(bitmap, 0, 0, width, height)
}

/** One encoded size; `OffscreenCanvas` first, a canvas element when it is missing. */
async function encode(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  type: string,
): Promise<Blob | null> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d') as Drawing | null
    if (ctx === null) return null
    paint(ctx, bitmap, width, height, type)
    try {
      return await canvas.convertToBlob({ type, quality: QUALITY })
    } catch {
      // An unsupported type: the caller falls through to the JPEG attempt.
      return null
    }
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d') as Drawing | null
  if (ctx === null) return null
  paint(ctx, bitmap, width, height, type)
  return new Promise((resolve) => canvas.toBlob(resolve, type, QUALITY))
}

/**
 * The variant widths of a photo `width` wide: 480, 960 and 1920 where they are smaller than the
 * original, then the original width itself up to 1920 (a photo is never upscaled).
 */
function variantWidths(width: number): number[] {
  const smaller = WIDTHS.filter((w) => w < width && w < TOP_WIDTH)
  return [...smaller, Math.min(width, TOP_WIDTH)]
}

/**
 * Decodes `file` (EXIF orientation applied) and encodes WebP variants at 480, 960 and 1920
 * pixels, never upscaled. When the browser does not produce WebP, every variant is re-encoded as
 * JPEG. Throws `CompressError`: `decode_failed` (the browser cannot read it) or `too_large`
 * (over 40 megapixels).
 */
export async function compressImage(file: Blob): Promise<Compressed> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    throw new CompressError('decode_failed')
  }
  try {
    const { width, height } = bitmap
    if (!(width > 0 && height > 0)) throw new CompressError('decode_failed')
    if (width * height > MAX_PIXELS) throw new CompressError('too_large')
    const sizes = variantWidths(width).map((w) => ({
      width: w,
      height: Math.max(1, Math.round((height * w) / width)),
    }))
    const run = async (type: 'image/webp' | 'image/jpeg') => {
      const variants: Compressed['variants'] = []
      for (const size of sizes) {
        const blob = await encode(bitmap, size.width, size.height, type)
        if (blob === null || blob.type !== type) return null
        variants.push({ width: size.width, blob })
      }
      return variants
    }
    let type: Compressed['type'] = 'image/webp'
    let variants = await run('image/webp')
    if (variants === null) {
      type = 'image/jpeg'
      variants = await run('image/jpeg')
    }
    if (variants === null) throw new CompressError('decode_failed')
    const top = sizes[sizes.length - 1] as { width: number; height: number }
    return { width: top.width, height: top.height, type, variants }
  } finally {
    bitmap.close()
  }
}
