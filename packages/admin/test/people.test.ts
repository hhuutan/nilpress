import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nameOf } from '../src/lib/people'

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify({ items: [{ id: 'a', name: 'Ann' }] }), { status: 200 }),
  )
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('people', () => {
  it('batches ids of one tick into one request and caches', async () => {
    const a = nameOf('a')
    nameOf('b')
    nameOf('a')
    expect(a.value).toBeNull()
    await vi.waitFor(() => expect(a.value).toBe('Ann'))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v1/admin/people?ids=a%2Cb')
    nameOf('a')
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
