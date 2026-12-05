import type { AdminField, AdminForm } from '@nilpress/core/shared'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FormInbox } from '../src/forms/FormInbox'
import { setLocale } from '../src/lib/i18n'
import { bootstrap, me, schema } from '../src/lib/session'
import { formCounts } from '../src/shell/store'
import { json, quoteForm, signIn } from './fixtures'

const field = (name: string, kind: AdminField['kind'], extra: Partial<AdminField> = {}) =>
  ({
    name,
    kind,
    label: name.charAt(0).toUpperCase() + name.slice(1),
    help: null,
    required: false,
    localized: false,
    constraints: {},
    ...extra,
  }) as AdminField

const form: AdminForm = {
  ...quoteForm,
  fields: [
    field('name', 'text'),
    field('phone', 'text', { format: 'phone' }),
    field('message', 'textarea'),
    field('photos', 'attachments'),
  ],
}

const sub = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  createdAt: '2026-11-20T08:12:00Z',
  status: 'new',
  note: null,
  page: '/vi/dich-vu',
  country: 'VN',
  data: { name: `Name ${id}`, phone: '0912 345 678', message: 'Hello', photos: [], ...extra },
  ...{},
})

let fetchMock: ReturnType<typeof vi.fn>
let items = [sub('a'), sub('b')]
const calls = (method = 'GET') =>
  fetchMock.mock.calls.filter(
    (c) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') === method,
  )

function serve() {
  items = [sub('a'), sub('b')]
  let counts: Record<string, number> = { new: 2, done: 1 }
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.split('?')[0] as string
    if (path === '/api/v1/forms/quote/counts') return json(200, counts)
    if (path === '/api/v1/forms/quote/submissions') {
      const status = new URL(url, 'https://x.test').searchParams.get('status')
      const rows = status === null ? items : items.filter((i) => i.status === status)
      return json(200, { items: rows, next: null })
    }
    const m = path.match(/^\/api\/v1\/forms\/quote\/submissions\/(\w+)$/)
    if (m !== null && init?.method === 'PATCH') {
      const body = JSON.parse(init.body as string)
      const row = items.find((i) => i.id === m[1])
      if (row === undefined) return json(404, { error: { code: 'not_found', message: 'x' } })
      if (body.status !== undefined) {
        counts = {
          ...counts,
          [row.status]: (counts[row.status] ?? 0) - 1,
          [body.status]: (counts[body.status] ?? 0) + 1,
        }
        row.status = body.status
      }
      if ('note' in body) row.note = body.note
      return json(200, row)
    }
    if (m !== null && init?.method === 'DELETE') return new Response(null, { status: 204 })
    if (m !== null)
      return json(
        200,
        items.find((i) => i.id === m[1]),
      )
    return json(404, { error: { code: 'not_found', message: 'x' } })
  })
  vi.stubGlobal('fetch', fetchMock)
}

function setup(perms = ['*'], params: Record<string, string> = { form: 'quote' }) {
  signIn(perms, { forms: [form] })
  serve()
  return render(<FormInbox params={params} />)
}

beforeEach(async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
  await setLocale('en')
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  me.value = null
  schema.value = null
  bootstrap.value = null
  formCounts.value = {}
})

describe('FormInbox', () => {
  it('shows chips with counts, the total and the new count', async () => {
    setup()
    const group = await screen.findByRole('group', { name: 'Status' })
    expect(await within(group).findByRole('button', { name: /^All\s*3$/ })).toBeTruthy()
    expect(within(group).getByRole('button', { name: /^New\s*2$/ })).toBeTruthy()
    expect(within(group).getByRole('button', { name: /^Done\s*1$/ })).toBeTruthy()
    expect(screen.getByText('2 new')).toBeTruthy()
  })

  it('sends the status filter', async () => {
    setup()
    fireEvent.click(await screen.findByRole('button', { name: /^Done/ }))
    await waitFor(() =>
      expect(
        calls().some(
          (c) =>
            (c[0] as string).includes('/submissions?') && (c[0] as string).includes('status=done'),
        ),
      ).toBe(true),
    )
  })

  it('export shows progress and downloads one file', async () => {
    setup()
    const base = fetchMock.getMockImplementation() as (u: string) => Promise<Response>
    const csv = (text: string, next: string | null) =>
      new Response(text, {
        status: 200,
        headers: {
          'content-type': 'text/csv',
          'x-nilpress-rows': '1',
          ...(next === null ? {} : { 'x-nilpress-next-cursor': next }),
        },
      })
    fetchMock.mockImplementation(async (url: string) => {
      if (!url.startsWith('/api/v1/forms/quote/export.csv')) return base(url)
      const cursor = new URL(url, 'https://x.test').searchParams.get('cursor')
      if (cursor === null) return csv('\uFEFFid\r\n1\r\n', 'c1')
      if (cursor === 'c1') return csv('2\r\n', 'c2')
      return csv('3\r\n', null)
    })
    const blobs: Blob[] = []
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: (b: Blob) => {
          blobs.push(b)
          return 'blob:csv'
        },
        revokeObjectURL: () => undefined,
      }),
    )
    const downloads: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push(this.download)
    })
    await screen.findByRole('button', { name: /^All\s*3$/ })
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }))
    await screen.findByRole('button', { name: /Exporting… 100%/ })
    const exports = calls().filter((c) => (c[0] as string).includes('/export.csv'))
    expect(
      exports.map((c) => new URL(c[0] as string, 'https://x.test').searchParams.get('cursor')),
    ).toEqual([null, 'c1', 'c2'])
    expect(downloads).toEqual(['quote.csv'])
    expect(blobs).toHaveLength(1)
    const bytes = new Uint8Array((await blobs[0]?.arrayBuffer()) ?? new ArrayBuffer(0))
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(new TextDecoder().decode(bytes)).toBe('id\r\n1\r\n2\r\n3\r\n')
    await screen.findByRole('button', { name: /^Export CSV/ })
    click.mockRestore()
  })

  it('pages with the keyset cursor', async () => {
    signIn(['*'], { forms: [form] })
    serve()
    const base = fetchMock.getMockImplementation() as (
      u: string,
      i?: RequestInit,
    ) => Promise<Response>
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/v1/forms/quote/submissions?') && !url.includes('before=')) {
        return json(200, { items: [sub('a')], next: '2026-11-20T08:12:00Z,a' })
      }
      if (url.includes('before=')) return json(200, { items: [sub('b')], next: null })
      return base(url, init)
    })
    render(<FormInbox params={{ form: 'quote' }} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    await screen.findByText('Name b')
    expect(calls().some((c) => (c[0] as string).includes('before='))).toBe(true)
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  it('changes a status through PATCH, updating the row and the chip counts', async () => {
    setup(['*'], { form: 'quote', id: 'a' })
    const select = (await screen.findByLabelText('Status', {
      selector: 'select',
    })) as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'done' } })
    await waitFor(() => expect(calls('PATCH')).toHaveLength(1))
    const [url, init] = calls('PATCH')[0] as [string, RequestInit]
    expect(url).toBe('/api/v1/forms/quote/submissions/a')
    expect(JSON.parse(init.body as string)).toEqual({ status: 'done' })
    await waitFor(() => expect(screen.getByRole('button', { name: /^New\s*1$/ })).toBeTruthy())
    expect(screen.getByRole('button', { name: /^Done\s*2$/ })).toBeTruthy()
    expect(formCounts.value.quote).toBe(1)
  })

  it('saves the note on blur', async () => {
    setup(['*'], { form: 'quote', id: 'a' })
    const note = await screen.findByLabelText(/Internal note/)
    fireEvent.input(note, { target: { value: 'Called' } })
    fireEvent.blur(note)
    await waitFor(() => expect(calls('PATCH')).toHaveLength(1))
    expect(JSON.parse((calls('PATCH')[0] as [string, RequestInit])[1].body as string)).toEqual({
      note: 'Called',
    })
    expect(await screen.findByText('Saved')).toBeTruthy()
  })

  it('renders a JPEG as a lazy thumbnail from the attachment route and HEIC as a download link', async () => {
    items = []
    signIn(['*'], { forms: [form] })
    serve()
    items = [
      sub('a', {
        photos: [
          { n: 1, mime: 'image/jpeg', size: 2048, filename: 'kitchen.jpg' },
          { n: 2, mime: 'image/heic', size: 3_000_000, filename: 'IMG_1.heic' },
        ],
      }),
    ]
    render(<FormInbox params={{ form: 'quote', id: 'a' }} />)
    const img = (await screen.findByAltText('kitchen.jpg')) as HTMLImageElement
    expect(img.getAttribute('src')).toBe('/api/v1/forms/quote/submissions/a/files/photos/1')
    expect(img.getAttribute('loading')).toBe('lazy')
    const link = screen.getByRole('link', { name: /IMG_1\.heic/ })
    expect(link.getAttribute('href')).toBe('/api/v1/forms/quote/submissions/a/files/photos/2')
    expect(link.hasAttribute('download')).toBe(true)
    expect(link.textContent).toContain('2.9 MB')
    expect(document.querySelectorAll('img[alt="IMG_1.heic"]')).toHaveLength(0)
    fireEvent.error(img)
    await waitFor(() => expect(screen.getByRole('link', { name: /kitchen\.jpg/ })).toBeTruthy())
  })

  it('renders a phone field with a sanitized tel: link and Copy', async () => {
    setup(['*'], { form: 'quote', id: 'a' })
    const call = await screen.findByRole('link', { name: 'Call' })
    expect(call.getAttribute('href')).toBe('tel:0912345678')
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('0912 345 678'))
  })

  it('hides Call when nothing dialable remains', async () => {
    signIn(['*'], { forms: [form] })
    serve()
    items = [sub('a', { phone: 'n/a' })]
    render(<FormInbox params={{ form: 'quote', id: 'a' }} />)
    await screen.findByRole('button', { name: 'Copy' })
    expect(screen.queryByRole('link', { name: 'Call' })).toBeNull()
  })

  it('disables the status select and hides delete without the permissions', async () => {
    setup(['forms.quote.read'], { form: 'quote', id: 'a' })
    const select = (await screen.findByLabelText('Status', {
      selector: 'select',
    })) as HTMLSelectElement
    expect(select.disabled).toBe(true)
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull()
  })

  it('deletes after a confirm and drops the row', async () => {
    setup(['*'], { form: 'quote', id: 'a' })
    fireEvent.click(await screen.findByRole('button', { name: /Delete/ }))
    const dialog = await screen.findByRole('dialog', { name: /Delete/ })
    fireEvent.click(within(dialog).getByRole('button', { name: /Delete/ }))
    await waitFor(() => expect(calls('DELETE')).toHaveLength(1))
    await waitFor(() => expect(screen.queryByText('Name a')).toBeNull())
  })
})
