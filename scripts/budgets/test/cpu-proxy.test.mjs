import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { bundleMeasureEntry, installCountingFetch, offlineFetch } from '../cpu-proxy.mjs'
import { createD1 } from '../d1-shim.mjs'

const SITE = 'https://www.example.com'
const hostOf = (input) => new URL(input instanceof Request ? input.url : String(input)).host

describe('a measuring process stays offline', () => {
  test('offlineFetch passes this machine and refuses any other host', async () => {
    const reached = []
    const fetch = offlineFetch(async (input) => {
      reached.push(hostOf(input))
      return new Response('ok')
    })
    for (const url of [
      'http://localhost:8787/',
      'http://127.0.0.1/',
      'http://[::1]:9/',
      'http://a.localhost/',
    ]) {
      assert.equal(await (await fetch(url)).text(), 'ok', url)
    }
    await assert.rejects(
      fetch('https://api.cloudflare.com/client/v4/zones/z/purge_cache'),
      /a measuring process may not reach api\.cloudflare\.com/,
    )
    await assert.rejects(fetch(new Request('https://example.com/')), /may not reach example\.com/)
    assert.deepEqual(reached, ['localhost:8787', '127.0.0.1', '[::1]:9', 'a.localhost'])
    assert.deepEqual(fetch.blocked, [
      'https://api.cloudflare.com/client/v4/zones/z/purge_cache',
      'https://example.com/',
    ])
    // Restoring twice does not stack the guards.
    assert.equal(offlineFetch(fetch), fetch)
  })

  test('a measurement that aborts mid-seed reaches no host but this machine', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nilpress-cpu-proxy-test-'))
    const before = globalThis.fetch
    const reached = []
    // Stands in for the real fetch, and records every host a request went to.
    globalThis.fetch = async (input) => {
      reached.push(hostOf(input))
      return Response.json({ success: true, result: {} })
    }
    const error = console.error
    const logged = []
    console.error = (...args) => logged.push(args.join(' '))
    const d1 = createD1()
    try {
      const bundle = await bundleMeasureEntry(join(dir, 'm.mjs'))
      globalThis.__NILPRESS_PROXY__ = {}
      const m = await import(pathToFileURL(bundle).href)
      await d1.db.batch(m.schemaStatements().map((sql) => d1.db.prepare(sql)))
      // The proxy's env: a production site with a purge token and a zone id.
      const env = {
        DB: d1.db,
        DB_AUX: d1.db,
        NILPRESS_PURGE_TOKEN: 'bench-token',
        CF_ZONE_ID: 'bench-zone',
      }
      const noCache = {
        match: async () => undefined,
        put: async () => {},
        delete: async () => false,
      }
      const app = m.makeApp('starter', { cache: noCache, asOwner: true })
      const api = (method, path, body) =>
        app.request(
          `${SITE}/api/v1${path}`,
          {
            method,
            headers: { origin: SITE, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
          env,
        )
      // The seed as measureCases runs it, with no execution context, so that a publish's purge
      // runs in the background: it fails while a publish is under way.
      const { restore } = installCountingFetch()
      let publishing = null
      await assert.rejects(async () => {
        try {
          const doc = await (
            await api('PATCH', '/singletons/site', { locales: { en: { name: 'Example Co.' } } })
          ).json()
          publishing = api('POST', '/singletons/site/publish', {
            locales: 'all',
            expectedUpdatedAt: doc.updatedAt,
          })
          throw new Error('the seed aborted')
        } finally {
          restore()
        }
      }, /the seed aborted/)
      assert.equal((await publishing).status, 200)
      // The purge runs on after the measurement: it reaches the guard, not the network.
      const tried = () => reached.length + (globalThis.fetch.blocked?.length ?? 0)
      for (let i = 0; i < 200 && tried() === 0; i++) {
        await new Promise((resume) => setTimeout(resume, 10))
      }
      assert.deepEqual(reached, [])
      assert.ok(
        globalThis.fetch.blocked.some((url) => url.startsWith('https://api.cloudflare.com/')),
        `blocked: ${globalThis.fetch.blocked.join(', ')}; logged: ${logged.join(' | ')}`,
      )
    } finally {
      console.error = error
      globalThis.fetch = before
      delete globalThis.__NILPRESS_PROXY__
      d1.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
