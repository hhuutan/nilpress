import { afterEach, describe, expect, it, vi } from 'vitest'
import { CompressError, compressImage } from '../src/media/compress'

type Encoded = { width: number; height: number; type: string; order: string }

/** Stubs `createImageBitmap` and `OffscreenCanvas`; `answer` decides the blob type per request. */
function stubBrowser(
  size: { width: number; height: number },
  answer: (type: string) => string = (type) => type,
  throwOn?: (type: string) => boolean,
) {
  const encoded: Encoded[] = []
  const bitmapOptions: unknown[] = []
  const close = vi.fn()
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (_file: Blob, options: unknown) => {
      bitmapOptions.push(options)
      return { ...size, close }
    }),
  )
  class FakeCanvas {
    constructor(
      readonly width: number,
      readonly height: number,
    ) {}
    private order: string[] = []
    getContext() {
      return {
        drawImage: () => this.order.push('draw'),
        fillRect: () => this.order.push('fill'),
        fillStyle: '',
        imageSmoothingQuality: 'low',
      }
    }
    async convertToBlob(opts: { type: string; quality: number }) {
      if (throwOn?.(opts.type) === true) throw new Error('unsupported')
      encoded.push({
        width: this.width,
        height: this.height,
        type: opts.type,
        order: this.order.join(','),
      })
      expect(opts.quality).toBe(0.82)
      return new Blob([`${this.width}x${this.height}`], { type: answer(opts.type) })
    }
  }
  vi.stubGlobal('OffscreenCanvas', FakeCanvas)
  return { encoded, bitmapOptions, close }
}

afterEach(() => vi.unstubAllGlobals())

const file = new File(['x'], 'photo.jpg', { type: 'image/jpeg' })

describe('compressImage', () => {
  it('makes 480, 960 and 1920 wide WebP variants from a 3000 x 2000 photo', async () => {
    const stub = stubBrowser({ width: 3000, height: 2000 })
    const out = await compressImage(file)
    expect(out.type).toBe('image/webp')
    expect(out.width).toBe(1920)
    expect(out.height).toBe(1280)
    expect(out.variants.map((v) => v.width)).toEqual([480, 960, 1920])
    expect(stub.encoded.map((e) => e.height)).toEqual([320, 640, 1280])
    expect(out.variants.every((v) => v.blob.type === 'image/webp')).toBe(true)
    expect(stub.bitmapOptions[0]).toEqual({ imageOrientation: 'from-image' })
    expect(stub.close).toHaveBeenCalled()
  })

  it('never upscales: an 800 x 600 photo gets 480 and 800', async () => {
    const stub = stubBrowser({ width: 800, height: 600 })
    const out = await compressImage(file)
    expect(out.variants.map((v) => v.width)).toEqual([480, 800])
    expect(stub.encoded.map((e) => e.height)).toEqual([360, 600])
    expect(out.width).toBe(800)
    expect(out.height).toBe(600)
  })

  it('keeps a small photo as one variant of its own width', async () => {
    stubBrowser({ width: 300, height: 200 })
    const out = await compressImage(file)
    expect(out.variants.map((v) => v.width)).toEqual([300])
  })

  it('re-encodes as JPEG when the browser cannot encode WebP', async () => {
    const stub = stubBrowser({ width: 3000, height: 2000 }, (type) =>
      type === 'image/webp' ? 'image/png' : type,
    )
    const out = await compressImage(file)
    expect(out.type).toBe('image/jpeg')
    expect(out.variants.map((v) => v.width)).toEqual([480, 960, 1920])
    expect(stub.encoded.filter((e) => e.type === 'image/jpeg')).toHaveLength(3)
    expect(out.variants.every((v) => v.blob.type === 'image/jpeg')).toBe(true)
  })

  it('fills the canvas white before drawing a JPEG, so transparency is not black', async () => {
    const stub = stubBrowser({ width: 600, height: 400 }, (type) =>
      type === 'image/webp' ? 'image/png' : type,
    )
    await compressImage(file)
    const jpeg = stub.encoded.filter((e) => e.type === 'image/jpeg')
    expect(jpeg.length).toBeGreaterThan(0)
    expect(jpeg.every((e) => e.order === 'fill,draw')).toBe(true)
    expect(
      stub.encoded.filter((e) => e.type === 'image/webp').every((e) => e.order === 'draw'),
    ).toBe(true)
  })

  it('falls through to JPEG when the WebP encode throws', async () => {
    stubBrowser({ width: 600, height: 400 }, undefined, (type) => type === 'image/webp')
    const out = await compressImage(file)
    expect(out.type).toBe('image/jpeg')
  })

  it('falls back to a canvas element without OffscreenCanvas', async () => {
    stubBrowser({ width: 600, height: 400 })
    vi.stubGlobal('OffscreenCanvas', undefined)
    const toBlob = vi.fn((cb: (b: Blob | null) => void, type: string, quality: number) => {
      expect(quality).toBe(0.82)
      cb(new Blob(['x'], { type }))
    })
    const create = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return create(tag)
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: vi.fn() }),
        toBlob,
      }
    }) as never)
    const out = await compressImage(file)
    expect(out.variants.map((v) => v.width)).toEqual([480, 600])
    expect(toBlob).toHaveBeenCalledTimes(2)
    vi.restoreAllMocks()
  })

  it('rejects a photo that cannot be decoded with decode_failed', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        throw new DOMException('no', 'InvalidStateError')
      }),
    )
    await expect(compressImage(file)).rejects.toMatchObject({
      name: 'CompressError',
      code: 'decode_failed',
    })
    await expect(compressImage(file)).rejects.toBeInstanceOf(CompressError)
  })

  it('rejects more than 40 megapixels with too_large', async () => {
    const stub = stubBrowser({ width: 8000, height: 5001 })
    await expect(compressImage(file)).rejects.toMatchObject({ code: 'too_large' })
    expect(stub.encoded).toHaveLength(0)
    expect(stub.close).toHaveBeenCalled()
  })
})
