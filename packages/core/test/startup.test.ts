import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { createWorker } from '../src/index'
import { warmUpOf } from '../src/system/worker'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const reads = vi.hoisted(() => ({ made: 0, adminHeaders: 0 }))

// Wraps the one object `precompute` returns, to count what consumers read from it.
vi.mock('../src/site/precompute', async (importActual) => {
  const actual = await importActual<typeof import('../src/site/precompute')>()
  return {
    ...actual,
    precompute: (...args: Parameters<typeof actual.precompute>) => {
      reads.made++
      return new Proxy(actual.precompute(...args), {
        get(target, key, receiver) {
          if (key === 'adminHeaders') reads.adminHeaders++
          return Reflect.get(target, key, receiver)
        },
      })
    },
  }
})

const input = { ...testConfig, theme: testTheme }

describe('startup', () => {
  it('createWorker uses no randomness, time or I/O', async () => {
    const spies = [
      vi.spyOn(crypto, 'getRandomValues'),
      vi.spyOn(crypto, 'randomUUID'),
      vi.spyOn(Math, 'random'),
      vi.spyOn(Date, 'now'),
      vi.spyOn(globalThis, 'fetch'),
    ]
    try {
      // Its startup warm-up included (warm-up.test.ts checks what that sends).
      const worker = createWorker({ ...input })
      expect((await warmUpOf(worker))?.steps.length).toBeGreaterThan(0)
      expect(spies.map((s) => s.mock.calls.length)).toEqual([0, 0, 0, 0, 0])
    } finally {
      for (const s of spies) s.mockRestore()
    }
  })

  it('precompute is shared', async () => {
    reads.made = 0
    const app = createApp(input, { purgeClient: null })
    expect(reads.made).toBe(1)
    reads.adminHeaders = 0
    for (const n of [1, 2]) {
      const ctx = createExecutionContext()
      const res = await app.fetch(new Request('https://example.test/admin/x'), env, ctx)
      await waitOnExecutionContext(ctx)
      expect(res.status).toBe(404)
      // Each request read the headers from the one object the app exposes.
      expect(reads.adminHeaders).toBe(n)
    }
    expect(reads.made).toBe(1)
    expect(app.precomputed.dateFormats.get('en')).toBeInstanceOf(Intl.DateTimeFormat)
    expect(app.precomputed.robots.closed).toBe('User-agent: *\nDisallow: /')
    expect(Object.isFrozen(app.precomputed)).toBe(true)
  })

  it('refuses routes added after creation', () => {
    const app = createApp(input, { purgeClient: null })
    expect(() => app.get('/late', (c) => c.text('x'))).toThrow(/matcher is already built/)
  })

  it('the router is compiled at creation', () => {
    const app = createApp(input, { purgeClient: null })
    expect(Object.hasOwn(app.router, 'match')).toBe(true)
  })
})
