import type { DomainEvent, HookContext, ResolvedConfig } from '@nilpress/core'
import { describe, expect, it, vi } from 'vitest'
import { indexNow } from '../src/index'

type Changed = Extract<DomainEvent, { type: 'site.pathsChanged' }>

const KEY = 'abcdef1234567890'
const A = 'https://example.com/a'
const B = 'https://example.com/b'

function event(p: Partial<Pick<Changed, 'added' | 'updated' | 'removed'>>): Changed {
  return {
    type: 'site.pathsChanged',
    collection: 'pages',
    id: '1',
    added: [],
    updated: [],
    removed: [],
    ...p,
  }
}

function setup(
  env: Record<string, unknown> = { INDEXNOW_KEY: KEY },
  host = 'example.com',
  indexable = true,
) {
  const logs: string[] = []
  const ctxFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({}, { status: 200 }),
  )
  const ctx = {
    env,
    config: { site: { origin: 'https://example.com', indexable } } as unknown as ResolvedConfig,
    request: { host, url: `https://${host}/x` },
    waitUntil: () => {},
    fetch: ctxFetch,
    log: (msg: string) => logs.push(msg),
  } as unknown as HookContext
  const fetchFn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({}, { status: 200 }),
  )
  const plugin = indexNow({ fetch: fetchFn as unknown as typeof fetch })
  const hook = plugin.hooks?.['site.pathsChanged'] as (e: Changed, c: HookContext) => Promise<void>
  return { ctx, ctxFetch, logs, fetchFn, plugin, hook }
}

function bodyOf(fetchFn: ReturnType<typeof setup>['fetchFn'], n = 0) {
  return JSON.parse(fetchFn.mock.calls[n]?.[1]?.body as string)
}

describe('indexNow hook', () => {
  it('uses ctx.fetch by default', async () => {
    const { ctx, ctxFetch } = setup()
    const plain = indexNow().hooks?.['site.pathsChanged'] as (
      e: Changed,
      c: HookContext,
    ) => Promise<void>
    await plain(event({ added: [A] }), ctx)
    expect(ctxFetch).toHaveBeenCalledTimes(1)
    expect(ctxFetch.mock.calls[0]?.[0]).toBe('https://api.indexnow.org/indexnow')
  })

  it('sends nothing when the site is not indexable', async () => {
    const { ctx, fetchFn, logs, hook } = setup(undefined, 'example.com', false)
    await hook(event({ added: [A] }), ctx)
    expect(fetchFn).not.toHaveBeenCalled()
    expect(logs).toEqual([])
  })

  it('pings with an added URL', async () => {
    const { ctx, fetchFn, hook } = setup()
    await hook(event({ added: [A] }), ctx)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]?.[0]).toBe('https://api.indexnow.org/indexnow')
    expect(bodyOf(fetchFn)).toEqual({
      host: 'example.com',
      key: KEY,
      keyLocation: `https://example.com/${KEY}.txt`,
      urlList: [A],
    })
  })

  it('includes added, updated and removed, deduplicated', async () => {
    const { ctx, fetchFn, hook } = setup()
    await hook(event({ added: [B], removed: [A], updated: [B] }), ctx)
    expect(bodyOf(fetchFn).urlList).toEqual([B, A])
  })

  it('pings with an updated URL', async () => {
    const { ctx, fetchFn, hook } = setup()
    await hook(event({ updated: [A] }), ctx)
    expect(bodyOf(fetchFn).urlList).toEqual([A])
  })

  it('does nothing when no URL changed', async () => {
    const { ctx, fetchFn, hook } = setup()
    await hook(event({}), ctx)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('does nothing on a host other than the site origin', async () => {
    const { ctx, fetchFn, hook } = setup({ INDEXNOW_KEY: KEY }, 'x.workers.dev')
    await hook(event({ added: [A] }), ctx)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('splits more than 10,000 URLs into several requests', async () => {
    const { ctx, fetchFn, hook } = setup()
    const added = Array.from({ length: 10_001 }, (_, i) => `https://example.com/p${i}`)
    await hook(event({ added }), ctx)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(bodyOf(fetchFn, 0).urlList).toHaveLength(10_000)
    expect(bodyOf(fetchFn, 1).urlList).toHaveLength(1)
  })

  it('logs a failed status and a thrown error without the key', async () => {
    const { ctx, logs, fetchFn, hook } = setup()
    fetchFn.mockResolvedValueOnce(new Response('no', { status: 403 }))
    await hook(event({ added: [A] }), ctx)
    fetchFn.mockRejectedValueOnce(new Error(`boom ${KEY}`))
    await hook(event({ added: [A] }), ctx)
    expect(logs).toHaveLength(2)
    expect(logs[0]).toContain('403')
    expect(logs.join('\n')).not.toContain(KEY)
  })
})

describe('indexNow key file route', () => {
  function app(env: Record<string, unknown>) {
    const { plugin } = setup(env)
    const route = plugin.publicRoutes?.[0]
    if (!route) throw new Error('no public route')
    expect(route.path).toBe('/:file{[A-Za-z0-9-]{8,128}\\.txt}')
    return async (path: string) => {
      const c = {
        env,
        req: { param: (name: string) => (name === 'file' ? path.slice(1) : undefined) },
        text: (body: string) => new Response(body, { headers: { 'content-type': 'text/plain' } }),
      }
      const next = async () => {}
      const res = await (
        route.handler as unknown as (c: unknown, n: () => Promise<void>) => unknown
      )(c, next)
      return { res: res as Response | undefined }
    }
  }

  it('answers the key for /<key>.txt', async () => {
    const { res } = await app({ INDEXNOW_KEY: KEY })(`/${KEY}.txt`)
    expect(res?.headers.get('content-type')).toContain('text/plain')
    expect(await res?.text()).toBe(KEY)
  })

  it('falls through for another file name', async () => {
    const { res } = await app({ INDEXNOW_KEY: KEY })('/otherkey123.txt')
    expect(res).toBeUndefined()
  })

  it('falls through when the key is invalid', async () => {
    const { res } = await app({ INDEXNOW_KEY: 'bad!' })('/bad!.txt')
    expect(res).toBeUndefined()
  })
})

describe('indexNow with an invalid key', () => {
  it.each([[undefined], ['short'], ['has space 12345678']])('is inactive for %s', async (key) => {
    const { ctx, logs, fetchFn, hook } = setup({ INDEXNOW_KEY: key })
    await hook(event({ added: [A] }), ctx)
    await hook(event({ added: [A] }), ctx)
    expect(fetchFn).not.toHaveBeenCalled()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('INDEXNOW_KEY')
  })
})
