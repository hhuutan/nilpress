import type { AdminField } from '@nilpress/core/shared'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { useState } from 'preact/hooks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FieldRenderer } from '../src/fields'
import { setLocale } from '../src/lib/i18n'
import { bootstrap, schema } from '../src/lib/session'
import { MediaLibrary } from '../src/media/MediaLibrary'
import { MediaPicker } from '../src/media/MediaPicker'
import {
  collectMediaIds,
  createMediaIndex,
  MediaIndexProvider,
  type MediaItem,
  sharedMediaIndex,
} from '../src/media/mediaIndex'
import { UploadQueue } from '../src/media/UploadQueue'
import { uploadMedia } from '../src/media/upload'
import { json, signIn } from './fixtures'

const PERMS = ['media.read', 'media.upload', 'media.update', 'media.delete']

function item(id: string, over: Partial<MediaItem> = {}): MediaItem {
  return {
    id,
    kind: 'image',
    mime: 'image/webp',
    filename: `${id}.webp`,
    size: 214_000,
    width: 1920,
    height: 1280,
    alt: { en: `Alt ${id}` },
    createdAt: '2026-11-12T10:00:00Z',
    updatedAt: '2026-11-12T10:00:00Z',
    url: `/media/${id}/w1920.webp`,
    variants: [
      { width: 480, height: 320, url: `/media/${id}/w480.webp`, size: 20_000 },
      { width: 1920, height: 1280, url: `/media/${id}/w1920.webp`, size: 214_000 },
    ],
    ...over,
  }
}

function field(over: Partial<AdminField> & { name: string; kind: AdminField['kind'] }): AdminField {
  return {
    label: over.name.charAt(0).toUpperCase() + over.name.slice(1),
    help: null,
    required: false,
    localized: false,
    constraints: {},
    ...over,
  }
}

type Call = { method: string; url: URL; body: unknown; raw: unknown }

/** Every request in order, `METHOD /path`, fetch and XHR alike. */
let requests: string[] = []

/** A fetch stub routed by `METHOD /path`; unknown routes fail the test loudly. */
function stubFetch(routes: Record<string, (call: Call) => Response | Promise<Response>>) {
  const calls: Call[] = []
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://admin.test')
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    const call = { method, url, body, raw: init?.body }
    calls.push(call)
    requests.push(`${method} ${url.pathname}`)
    const handler = routes[`${method} ${url.pathname}`]
    if (handler === undefined)
      return json(500, { error: { code: 'unrouted', message: String(url) } })
    return handler(call)
  })
  vi.stubGlobal('fetch', fn)
  return calls
}

type Put = { url: string; headers: Record<string, string>; body: unknown }

/**
 * Stubs XMLHttpRequest for `putBlob`: each PUT is recorded, reports half its bytes sent, and
 * is answered by `reply` (a 204 by default).
 */
function stubXhr(
  reply: (put: Put, n: number) => { status: number; body?: unknown } = () => ({ status: 204 }),
) {
  const sent: Put[] = []
  class FakeXhr {
    upload: { onprogress: ((e: unknown) => void) | null } = { onprogress: null }
    status = 0
    responseText = ''
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    private put: Put = { url: '', headers: {}, body: null }
    open(method: string, url: string) {
      expect(method).toBe('PUT')
      this.put = { url, headers: {}, body: null }
    }
    setRequestHeader(name: string, value: string) {
      this.put.headers[name] = value
    }
    send(body: unknown) {
      const put = { ...this.put, body }
      sent.push(put)
      requests.push(`PUT ${put.url}`)
      this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 })
      const answer = reply(put, sent.length)
      this.status = answer.status
      this.responseText = answer.body === undefined ? '' : JSON.stringify(answer.body)
      queueMicrotask(() => this.onload?.())
    }
  }
  vi.stubGlobal('XMLHttpRequest', FakeXhr)
  return sent
}

/**
 * The fetch routes of uploads: `POST /media/uploads` answers a ticket `ticket-<n>` for upload
 * `u<n>` (variants by width, as the server lists them), unless `create` answers; complete
 * answers `done(n)`.
 */
function uploadRoutes(
  done: (n: number) => MediaItem,
  create?: (call: Call, n: number) => Response | undefined,
): Record<string, (call: Call) => Response> {
  let n = 0
  const routes: Record<string, (call: Call) => Response> = {
    'POST /api/v1/media/uploads': (call) => {
      n += 1
      const custom = create?.(call, n)
      if (custom !== undefined) return custom
      const body = call.body as { kind: string; filename: string; variants?: { width: number }[] }
      const names =
        body.kind === 'image'
          ? (body.variants ?? []).map((v) => `w${v.width}.webp`)
          : [body.filename]
      return json(201, {
        id: `u${n}`,
        ticket: `ticket-${n}`,
        files: names.map((name) => ({ name, url: `/api/v1/media/uploads/u${n}/${name}` })),
      })
    },
  }
  for (let i = 1; i <= 5; i++) {
    routes[`POST /api/v1/media/uploads/u${i}/complete`] = () => json(201, done(i))
  }
  return routes
}

function stubImaging(size = { width: 3000, height: 2000 }) {
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ ...size, close: vi.fn() })),
  )
  class FakeCanvas {
    constructor(
      readonly width: number,
      readonly height: number,
    ) {}
    getContext() {
      return { drawImage: vi.fn() }
    }
    async convertToBlob(opts: { type: string }) {
      return new Blob([`${this.width}`], { type: opts.type })
    }
  }
  vi.stubGlobal('OffscreenCanvas', FakeCanvas)
}

function chooseFiles(files: File[]) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  Object.defineProperty(input, 'files', { value: files, configurable: true })
  fireEvent.change(input)
}

beforeEach(async () => {
  requests = []
  await setLocale('en')
  signIn(PERMS)
  sharedMediaIndex.reset()
})
afterEach(() => {
  cleanup()
  // A batch of media ids still queued would go out after the stub is gone, to the network.
  sharedMediaIndex.reset()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  schema.value = null
})

describe('upload queue', () => {
  it('uploads with a ticket and reports progress', async () => {
    const sent = stubXhr()
    const calls = stubFetch(uploadRoutes(() => item('m1')))
    const variants = [1920, 480, 960].map((width) => ({
      width,
      blob: new Blob(['x'.repeat(width / 10)], { type: 'image/webp' }),
    }))
    const progress: number[] = []
    const done = await uploadMedia(
      {
        kind: 'image',
        filename: 'skylight.webp',
        width: 1920,
        height: 1280,
        alt: { en: 'Skylight' },
        variants,
      },
      (f) => progress.push(f),
    )
    expect(done.id).toBe('m1')
    expect(requests).toEqual([
      'POST /api/v1/media/uploads',
      'PUT /api/v1/media/uploads/u1/w480.webp',
      'PUT /api/v1/media/uploads/u1/w960.webp',
      'PUT /api/v1/media/uploads/u1/w1920.webp',
      'POST /api/v1/media/uploads/u1/complete',
    ])
    expect(calls[0]?.body).toEqual({
      kind: 'image',
      width: 1920,
      height: 1280,
      filename: 'skylight.webp',
      alt: { en: 'Skylight' },
      variants: [
        { width: 480, size: 48 },
        { width: 960, size: 96 },
        { width: 1920, size: 192 },
      ],
    })
    expect(sent.map((p) => p.headers)).toEqual(Array(3).fill({ 'x-nilpress-ticket': 'ticket-1' }))
    expect(sent.map((p) => p.body)).toEqual([
      variants[1]?.blob,
      variants[2]?.blob,
      variants[0]?.blob,
    ])
    expect(calls[1]?.body).toEqual({ ticket: 'ticket-1' })
    // Each file half sent, after the files before it (48 + 96 + 192 = 336 bytes), then done.
    expect(progress).toEqual([24 / 336, (48 + 48) / 336, (48 + 96 + 96) / 336, 1])
    for (const body of [...calls.map((c) => c.raw), ...sent.map((p) => p.body)]) {
      expect(body).not.toBeInstanceOf(FormData)
    }
  })

  it('sends a photo as WebP variants with its size and the alt text per language', async () => {
    stubImaging()
    const sent = stubXhr()
    const calls = stubFetch(uploadRoutes(() => item('m1')))
    const uploaded = vi.fn()
    render(<UploadQueue kind="any" onUploaded={uploaded} />)
    chooseFiles([new File(['x'], 'skylight.jpg', { type: 'image/jpeg' })])
    await waitFor(() =>
      expect(uploaded).toHaveBeenCalledWith(expect.objectContaining({ id: 'm1' })),
    )
    expect(calls[0]?.body).toMatchObject({
      kind: 'image',
      width: 1920,
      height: 1280,
      filename: 'skylight.webp',
      alt: { en: '' },
    })
    const declared = calls[0]?.body as { variants: { width: number }[] } | undefined
    expect(declared?.variants.map((v) => v.width)).toEqual([480, 960, 1920])
    expect(sent.map((p) => (p.body as Blob).type)).toEqual(Array(3).fill('image/webp'))
    expect(screen.getByText(/1 of 1 done/)).toBeTruthy()
  })

  it('uploads a document as kind=file without compressing it', async () => {
    const bitmap = vi.fn()
    vi.stubGlobal('createImageBitmap', bitmap)
    const sent = stubXhr()
    const calls = stubFetch(uploadRoutes(() => item('f1', { kind: 'file' })))
    render(<UploadQueue kind="any" onUploaded={() => {}} />)
    const file = new File(['%PDF'], 'price-list.pdf', { type: 'application/pdf' })
    chooseFiles([file])
    await waitFor(() => expect(requests).toContain('POST /api/v1/media/uploads/u1/complete'))
    expect(calls[0]?.body).toEqual({
      kind: 'file',
      filename: 'price-list.pdf',
      size: 4,
      type: 'application/pdf',
    })
    expect(sent.map((p) => [p.url, p.body])).toEqual([
      ['/api/v1/media/uploads/u1/price-list.pdf', file],
    ])
    expect(bitmap).not.toHaveBeenCalled()
  })

  it('saves the alt text of a finished upload with PATCH', async () => {
    stubImaging()
    stubXhr()
    const calls = stubFetch({
      ...uploadRoutes(() => item('m1')),
      'PATCH /api/v1/media/m1': () => json(200, item('m1', { alt: { en: 'Oak stairs' } })),
    })
    render(<UploadQueue kind="any" onUploaded={() => {}} />)
    chooseFiles([new File(['x'], 'stairs.jpg', { type: 'image/jpeg' })])
    const alt = (await screen.findByLabelText(/Alt text, English/)) as HTMLInputElement
    await screen.findByText(/Uploaded/)
    fireEvent.input(alt, { target: { value: 'Oak stairs' } })
    fireEvent.blur(alt)
    const patches = () => calls.filter((c) => c.method === 'PATCH')
    await waitFor(() => expect(patches()).toHaveLength(1))
    expect(patches()[0]?.body).toEqual({ alt: { en: 'Oak stairs' } })
  })

  it('shows the convert-to-JPEG message for a photo the browser cannot read, and never uploads it', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        throw new DOMException('no', 'InvalidStateError')
      }),
    )
    stubXhr()
    stubFetch(uploadRoutes(() => item('m1')))
    render(<UploadQueue kind="any" onUploaded={() => {}} />)
    chooseFiles([new File(['x'], 'IMG_2041.HEIC', { type: 'image/heic' })])
    expect(await screen.findByText(/Convert it to JPEG or PNG first/)).toBeTruthy()
    expect(requests).toEqual([])
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('says a photo over 40 megapixels is too large', async () => {
    stubImaging({ width: 9000, height: 6000 })
    stubXhr()
    stubFetch(uploadRoutes(() => item('m1')))
    render(<UploadQueue kind="any" onUploaded={() => {}} />)
    chooseFiles([new File(['x'], 'huge.jpg', { type: 'image/jpeg' })])
    expect(await screen.findByText(/40 megapixels/)).toBeTruthy()
    expect(requests).toEqual([])
  })

  it('uploads files one at a time and retries a 413 per item', async () => {
    stubImaging({ width: 800, height: 600 })
    stubXhr()
    stubFetch(
      uploadRoutes(
        (n) => item(`m${n}`),
        (_call, n) =>
          n === 1 ? json(413, { error: { code: 'payload_too_large', message: 'big' } }) : undefined,
      ),
    )
    render(<UploadQueue kind="any" onUploaded={() => {}} />)
    chooseFiles([
      new File(['x'], 'a.jpg', { type: 'image/jpeg' }),
      new File(['x'], 'b.jpg', { type: 'image/jpeg' }),
    ])
    expect(await screen.findByText(/larger than the upload limit/)).toBeTruthy()
    const creates = () => requests.filter((r) => r === 'POST /api/v1/media/uploads')
    await waitFor(() => expect(screen.getByText(/1 of 2 done/)).toBeTruthy())
    expect(creates()).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByText(/2 of 2 done/)).toBeTruthy())
    expect(creates()).toHaveLength(3)
  })

  it('maps a 422 to an invalid-file message', async () => {
    stubImaging({ width: 800, height: 600 })
    stubXhr(() => ({
      status: 422,
      body: {
        error: {
          code: 'validation_failed',
          message: 'x',
          details: [{ path: 'w800.webp', code: 'type' }],
        },
      },
    }))
    stubFetch(uploadRoutes(() => item('m1')))
    render(<UploadQueue kind="any" onUploaded={() => {}} />)
    chooseFiles([new File(['x'], 'a.jpg', { type: 'image/jpeg' })])
    expect(await screen.findByText(/rejected this file/)).toBeTruthy()
    expect(requests).not.toContain('POST /api/v1/media/uploads/u1/complete')
  })
})

describe('media library', () => {
  const page = (items: MediaItem[], next: string | null = null) => json(200, { items, next })

  it('lists with lazy smallest-variant thumbnails, filters by kind and searches by name', async () => {
    const calls = stubFetch({
      'GET /api/v1/media': ({ url }) => {
        if (url.searchParams.get('kind') === 'file') {
          return page([
            item('f1', {
              kind: 'file',
              filename: 'price-list.pdf',
              mime: 'application/pdf',
              width: null,
              height: null,
              variants: [],
              url: '/media/f1/price-list.pdf',
            }),
          ])
        }
        return page([item('m1'), item('m2', { alt: {} })], 'cursor-1')
      },
    })
    render(<MediaLibrary />)
    const first = await screen.findByText('m1.webp')
    const img = first.closest('button')?.querySelector('img') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('/media/m1/w480.webp')
    expect(img.getAttribute('loading')).toBe('lazy')
    expect(screen.getByText('No alt')).toBeTruthy()
    expect(document.querySelectorAll('[style]')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Files' }))
    await screen.findByText('price-list.pdf')
    expect(calls.at(-1)?.url.searchParams.get('kind')).toBe('file')

    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    await screen.findByText('m1.webp')
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.input(screen.getByLabelText('Search media'), { target: { value: 'sky' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400)
    })
    await waitFor(() => expect(calls.at(-1)?.url.searchParams.get('q')).toBe('sky'))
  })

  it('loads the next page with the keyset cursor', async () => {
    const calls = stubFetch({
      'GET /api/v1/media': ({ url }) =>
        url.searchParams.get('before') === 'cursor-1'
          ? page([item('m3')])
          : page([item('m1')], 'cursor-1'),
    })
    render(<MediaLibrary />)
    await screen.findByText('m1.webp')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('m3.webp')
    expect(calls.at(-1)?.url.searchParams.get('before')).toBe('cursor-1')
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  it('saves alt text per language from the detail drawer', async () => {
    bootstrap.value = {
      ...(bootstrap.value as NonNullable<typeof bootstrap.value>),
      locales: { default: 'en', available: ['en', 'vi'], homePaths: { en: '/', vi: '/vi/' } },
    }
    const calls = stubFetch({
      'GET /api/v1/media': () => page([item('m1')]),
      'GET /api/v1/media/m1': () =>
        json(200, { ...item('m1'), usage: [{ collection: 'projects', entryId: 'e1' }] }),
      'GET /api/v1/collections/projects': () =>
        json(200, { items: [{ id: 'e1', fields: { title: 'Kitchen renovation' } }] }),
      'PATCH /api/v1/media/m1': ({ body }) =>
        json(200, { ...item('m1'), alt: (body as { alt: Record<string, string> }).alt }),
    })
    render(<MediaLibrary />)
    fireEvent.click((await screen.findByText('m1.webp')).closest('button') as HTMLElement)
    const drawer = await screen.findByRole('dialog', { name: 'm1.webp' })
    const vi_ = within(drawer).getByLabelText(/Tiếng Việt/) as HTMLInputElement
    expect(within(drawer).getByText('Missing')).toBeTruthy()
    fireEvent.input(vi_, { target: { value: 'Cầu thang gỗ sồi' } })
    fireEvent.blur(vi_)
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true))
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
      alt: { en: 'Alt m1', vi: 'Cầu thang gỗ sồi' },
    })
    const link = await within(drawer).findByRole('link', { name: 'Kitchen renovation' })
    expect(link.getAttribute('href')).toBe('/admin/content/projects/e1')
  })

  it('shows the usage on a 409 and "Delete anyway" sends ?force=1', async () => {
    let deletes = 0
    const calls = stubFetch({
      'GET /api/v1/media': () => page([item('m1')]),
      'GET /api/v1/media/m1': () =>
        json(200, { ...item('m1'), usage: [{ collection: 'projects', entryId: 'e1' }] }),
      'GET /api/v1/collections/projects': () =>
        json(200, { items: [{ id: 'e1', fields: { title: 'Kitchen renovation' } }] }),
      'DELETE /api/v1/media/m1': ({ url }) => {
        deletes += 1
        if (url.searchParams.get('force') === '1') return new Response(null, { status: 204 })
        return json(409, {
          error: {
            code: 'conflict',
            message: 'in use',
            details: { usage: [{ collection: 'projects', entryId: 'e1' }] },
          },
        })
      },
    })
    render(<MediaLibrary />)
    fireEvent.click((await screen.findByText('m1.webp')).closest('button') as HTMLElement)
    const drawer = await screen.findByRole('dialog', { name: 'm1.webp' })
    fireEvent.click(within(drawer).getByRole('button', { name: 'Delete' }))
    const alert = await screen.findByRole('dialog', { name: 'This photo is still in use' })
    expect(await within(alert).findByText('Kitchen renovation')).toBeTruthy()
    expect(deletes).toBe(1)
    fireEvent.click(within(alert).getByRole('button', { name: 'Delete anyway' }))
    await waitFor(() => expect(deletes).toBe(2))
    const last = calls.filter((c) => c.method === 'DELETE').at(-1) as Call
    expect(last.url.search).toBe('?force=1')
    await waitFor(() => expect(screen.queryByText('m1.webp')).toBeNull())
  })
})

describe('media picker', () => {
  it('respects maxItems: no more than the free slots can be checked', async () => {
    stubFetch({
      'GET /api/v1/media': () =>
        json(200, { items: [item('a'), item('b'), item('c')], next: null }),
    })
    const onPick = vi.fn()
    render(<MediaPicker kind="image" many max={2} onPick={onPick} onClose={() => {}} />)
    const boxes = await screen.findAllByRole('checkbox')
    fireEvent.click(boxes[0] as HTMLElement)
    fireEvent.click(boxes[1] as HTMLElement)
    expect((boxes[2] as HTMLInputElement).disabled).toBe(true)
    expect(screen.getByText(/2 selected/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 photos' }))
    expect(onPick.mock.calls[0]?.[0].map((i: MediaItem) => i.id)).toEqual(['a', 'b'])
  })

  it('picks one item for a single field and disables items already chosen', async () => {
    stubFetch({
      'GET /api/v1/media': () => json(200, { items: [item('a'), item('b')], next: null }),
    })
    const onPick = vi.fn()
    render(
      <MediaPicker kind="image" many={false} exclude={['a']} onPick={onPick} onClose={() => {}} />,
    )
    const radios = await screen.findAllByRole('radio')
    expect((radios[0] as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(radios[1] as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: 'Choose' }))
    expect(onPick.mock.calls[0]?.[0].map((i: MediaItem) => i.id)).toEqual(['b'])
  })

  it('uploads inside the picker and selects what was uploaded', async () => {
    stubImaging({ width: 800, height: 600 })
    stubXhr()
    stubFetch({
      ...uploadRoutes(() => item('new1')),
      'GET /api/v1/media': () => json(200, { items: [item('a')], next: null }),
    })
    render(<MediaPicker kind="image" many max={3} onPick={() => {}} onClose={() => {}} />)
    await screen.findAllByRole('checkbox')
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))
    chooseFiles([new File(['x'], 'new.jpg', { type: 'image/jpeg' })])
    await waitFor(() => expect(screen.getByText(/1 selected/)).toBeTruthy())
    expect(screen.getAllByText('new1.webp').length).toBeGreaterThan(0)
  })
})

describe('media index', () => {
  const ids = (n: number, prefix = 'p') => Array.from({ length: n }, (_, i) => `${prefix}${i}`)
  const ok = (call: Call) => {
    const wanted = (call.url.searchParams.get('ids') ?? '').split(',')
    return json(200, { items: wanted.map((id) => item(id)), next: null })
  }
  const imageNode = (mediaId: string) => ({ type: 'image', mediaId, caption: null })

  function Editor(props: { values: Record<string, unknown>; fields: AdminField[] }) {
    const wanted = collectMediaIds(props.fields, [props.values])
    return (
      <MediaIndexProvider ids={wanted}>
        <FieldRenderer
          fields={props.fields}
          values={props.values}
          errors={{}}
          locale="en"
          disabled={false}
          onChange={() => {}}
        />
      </MediaIndexProvider>
    )
  }

  const fields = [
    field({ name: 'photos', kind: 'images', constraints: { maxItems: 20 } }),
    field({ name: 'story', kind: 'richText' }),
    field({ name: 'cover', kind: 'image' }),
  ]

  it('makes exactly one GET /media?ids= for 12 photos and 2 rich-text images', async () => {
    const calls = stubFetch({ 'GET /api/v1/media': ok })
    const values = {
      photos: ids(12),
      cover: 'p0',
      story: {
        doc: {
          type: 'doc',
          content: [
            { type: 'paragraph', content: [] },
            imageNode('r1'),
            { type: 'blockquote', content: [imageNode('r2')] },
          ],
        },
      },
    }
    render(<Editor fields={fields} values={values} />)
    await screen.findAllByText('Alt')
    const reads = calls.filter((c) => c.url.searchParams.has('ids'))
    expect(reads).toHaveLength(1)
    expect((reads[0]?.url.searchParams.get('ids') ?? '').split(',').sort()).toEqual(
      [...ids(12), 'r1', 'r2'].sort(),
    )
    expect(calls).toHaveLength(1)
  })

  it('collects ids from groups, files and localized scopes', () => {
    const f = [
      field({ name: 'doc', kind: 'file' }),
      field({
        name: 'hero',
        kind: 'group',
        fields: [field({ name: 'image', kind: 'image' })],
      }),
    ]
    expect(
      collectMediaIds(f, [{ doc: 'd1', hero: { image: 'h1' } }, { doc: 'd2' }, {}]).sort(),
    ).toEqual(['d1', 'd2', 'h1'])
  })

  it('adds new items without a refetch and chunks over 100 ids', async () => {
    const calls = stubFetch({ 'GET /api/v1/media': ok })
    const index = createMediaIndex()
    index.add([item('fresh')])
    index.ensure(['fresh'])
    index.ensure(ids(150, 'x'))
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls.every((c) => !(c.url.searchParams.get('ids') ?? '').includes('fresh'))).toBe(true)
    expect(
      calls
        .map((c) => (c.url.searchParams.get('ids') ?? '').split(',').length)
        .sort((a, b) => a - b),
    ).toEqual([50, 100])
    await waitFor(() => expect(index.get('x149')).toBeTruthy())
    expect(index.get('fresh')?.id).toBe('fresh')
  })
})

describe('media field', () => {
  function Form(props: {
    fields: AdminField[]
    initial: Record<string, unknown>
    emit?: (n: string, v: unknown) => void
  }) {
    const [values, setValues] = useState(props.initial)
    return (
      <FieldRenderer
        fields={props.fields}
        values={values}
        errors={{}}
        locale="en"
        disabled={false}
        onChange={(name, value) => {
          props.emit?.(name, value)
          setValues((v) => ({ ...v, [name]: value }))
        }}
      />
    )
  }
  const photos = field({ name: 'photos', kind: 'images', constraints: { maxItems: 3 } })
  const ok = (call: Call) =>
    json(200, {
      items: (call.url.searchParams.get('ids') ?? '')
        .split(',')
        .map((id) => item(id, id === 'b' ? { alt: {} } : {})),
      next: null,
    })

  it('marks the first image Cover, warns about missing alt, moves and removes', async () => {
    stubFetch({ 'GET /api/v1/media': ok })
    const emit = vi.fn()
    render(<Form fields={[photos]} initial={{ photos: ['a', 'b', 'c'] }} emit={emit} />)
    expect(await screen.findAllByText('No alt')).toHaveLength(1)
    expect(screen.getAllByText('Cover')).toHaveLength(1)
    fireEvent.click(screen.getAllByRole('button', { name: /^Move down/ })[0] as HTMLElement)
    expect(emit).toHaveBeenLastCalledWith('photos', ['b', 'a', 'c'])
    fireEvent.click(screen.getAllByRole('button', { name: /^Remove/ })[0] as HTMLElement)
    expect(emit).toHaveBeenLastCalledWith('photos', ['a', 'c'])
  })

  it('opens the picker with the free slots and appends what it returns', async () => {
    stubFetch({
      'GET /api/v1/media': (call) =>
        call.url.searchParams.has('ids')
          ? ok(call)
          : json(200, { items: [item('a'), item('d'), item('e')], next: null }),
    })
    const emit = vi.fn()
    render(<Form fields={[photos]} initial={{ photos: ['a'] }} emit={emit} />)
    await screen.findByText('Cover')
    fireEvent.click(screen.getByRole('button', { name: /Add photos/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Choose photos' })
    expect(within(dialog).getByText(/up to 2 more/)).toBeTruthy()
    const boxes = await within(dialog).findAllByRole('checkbox')
    expect((boxes[0] as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(boxes[1] as HTMLElement)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add 1 photo' }))
    expect(emit).toHaveBeenLastCalledWith('photos', ['a', 'd'])
  })

  it('picks, replaces and removes a single image', async () => {
    stubFetch({
      'GET /api/v1/media': (call) =>
        call.url.searchParams.has('ids') ? ok(call) : json(200, { items: [item('z')], next: null }),
    })
    const emit = vi.fn()
    render(<Form fields={[field({ name: 'cover', kind: 'image' })]} initial={{}} emit={emit} />)
    fireEvent.click(screen.getByRole('button', { name: 'Choose' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(await within(dialog).findByRole('radio'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Choose' }))
    expect(emit).toHaveBeenLastCalledWith('cover', 'z')
    await screen.findByText('z.webp')
    fireEvent.click(screen.getByRole('button', { name: /^Remove/ }))
    expect(emit).toHaveBeenLastCalledWith('cover', null)
  })

  it('shows a file field with its name and size', async () => {
    stubFetch({
      'GET /api/v1/media': () =>
        json(200, {
          items: [
            item('f1', {
              kind: 'file',
              filename: 'price-list.pdf',
              mime: 'application/pdf',
              size: 340_000,
              variants: [],
              width: null,
              height: null,
            }),
          ],
          next: null,
        }),
    })
    render(
      <Form fields={[field({ name: 'brochure', kind: 'file' })]} initial={{ brochure: 'f1' }} />,
    )
    expect(await screen.findByText('price-list.pdf')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Replace' })).toBeTruthy()
  })
})
