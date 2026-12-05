import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiFailure, get, patch, putBlob } from '../src/lib/api'
import { abandon, expired, resume } from '../src/lib/session'

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('api', () => {
  it('maps a 422 to ApiFailure with details', async () => {
    const details = { fields: [{ path: 'title', code: 'required' }] }
    fetchMock.mockImplementation(async () =>
      json(422, { error: { code: 'validation', message: 'bad', details } }),
    )
    const err = await patch('/collections/x/y', {}).catch((e) => e)
    expect(err).toBeInstanceOf(ApiFailure)
    expect(err).toMatchObject({ status: 422, code: 'validation', details, reason: null })
  })

  it('exposes the 409 reason', async () => {
    fetchMock.mockResolvedValue(
      json(409, { error: { code: 'conflict', message: 'x', details: { reason: 'stale_entry' } } }),
    )
    const err = (await get('/x').catch((e) => e)) as ApiFailure
    expect(err.reason).toBe('stale_entry')
  })

  it('sends credentials, JSON and query', async () => {
    fetchMock.mockImplementation(async () => json(200, { ok: true }))
    await get('/a', { ids: ['1', '2'], q: undefined, n: 3 })
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v1/a?ids=1%2C2&n=3')
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: 'same-origin' })
  })

  it('holds a 401 until resume, then retries once with the same body', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, { error: { code: 'unauthorized', message: 'no' } }))
      .mockResolvedValueOnce(json(401, { error: { code: 'unauthorized', message: 'no' } }))
      .mockImplementation(async () => json(200, { saved: true }))
    const live = { title: 'A' }
    const a = patch('/collections/p/1', live)
    const b = patch('/collections/p/2', { title: 'B' })
    await vi.waitFor(() => expect(expired.value).toBe(true))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    live.title = 'CHANGED'
    resume()
    await expect(a).resolves.toEqual({ saved: true })
    await expect(b).resolves.toEqual({ saved: true })
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(fetchMock.mock.calls[2]?.[1].body).toBe('{"title":"A"}')
    expect(fetchMock.mock.calls[3]?.[1].body).toBe('{"title":"B"}')
    expect(expired.value).toBe(false)
  })

  it('abandon rejects with the 401', async () => {
    fetchMock.mockImplementation(async () =>
      json(401, { error: { code: 'unauthorized', message: 'no' } }),
    )
    const p = get('/x')
    await vi.waitFor(() => expect(expired.value).toBe(true))
    abandon()
    await expect(p).rejects.toMatchObject({ status: 401, code: 'unauthorized' })
    expect(expired.value).toBe(false)
  })

  it('does not hold a 401 from /auth/*', async () => {
    fetchMock.mockImplementation(async () =>
      json(401, { error: { code: 'invalid_credentials', message: 'no' } }),
    )
    await expect(get('/auth/login')).rejects.toMatchObject({ status: 401 })
    expect(expired.value).toBe(false)
  })

  it('PUTs a blob raw with its headers and progress, and never holds a 401', async () => {
    const replies = [204, 401]
    const sent: { method: string; url: string; headers: Record<string, string>; body: unknown }[] =
      []
    class FakeXhr {
      status = 0
      responseText = ''
      upload: { onprogress: ((e: unknown) => void) | null } = { onprogress: null }
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      private request = { method: '', url: '', headers: {} as Record<string, string> }
      open(method: string, url: string) {
        this.request = { method, url, headers: {} }
      }
      setRequestHeader(name: string, value: string) {
        this.request.headers[name] = value
      }
      send(body: unknown) {
        sent.push({ ...this.request, body })
        this.upload.onprogress?.({ lengthComputable: true, loaded: 3, total: 4 })
        this.status = replies.shift() ?? 500
        this.responseText =
          this.status === 204 ? '' : '{"error":{"code":"unauthorized","message":"no"}}'
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    const blob = new Blob(['abcd'], { type: 'image/webp' })
    const progress: number[] = []
    await putBlob('/api/v1/media/uploads/u1/w480.webp', blob, { 'x-nilpress-ticket': 't' }, (f) =>
      progress.push(f),
    )
    expect(sent).toEqual([
      {
        method: 'PUT',
        url: '/api/v1/media/uploads/u1/w480.webp',
        headers: { 'x-nilpress-ticket': 't' },
        body: blob,
      },
    ])
    expect(progress).toEqual([0.75])
    await expect(putBlob('/x', blob, {})).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    })
    expect(expired.value).toBe(false)
  })
})
