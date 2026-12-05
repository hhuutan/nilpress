import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import {
  allTablesFor,
  createWorker,
  ddlFor,
  defineCollection,
  defineConfig,
  defineTheme,
  type Principal,
  resolveConfig,
  slug,
  text,
  warmUpOf,
} from '@nilpress/core'
import { indexNow } from '@nilpress/plugin-indexnow'
import { expect, it, vi } from 'vitest'

const SITE = 'https://example.test'
const OWNER: Principal = { kind: 'user', id: 'owner', permissions: new Set(['*']) }

const input = defineConfig({
  platform: 'paid',
  site: { url: SITE, name: 'Warm-up Site' },
  locales: { default: 'en', available: ['en'] },
  collections: [
    defineCollection('pages', {
      drafts: true,
      access: { read: 'public' },
      routes: { item: '/pages/:slug' },
      fields: {
        title: text({ required: true, localized: true }),
        slug: slug({ localized: true, from: 'title' }),
      },
    }),
  ],
  theme: defineTheme({
    layout: ({ children }) => (
      <html lang="en">
        <body>{children}</body>
      </html>
    ),
    routes: {
      home: { path: '/', view: () => <p>home</p> },
      'pages:item': { view: () => <p>page</p> },
    },
    notFound: () => <h1>Not found</h1>,
  }),
  plugins: [indexNow()],
})

it('a paid site missing INDEXNOW_KEY is warned on its first real publish, after the warm-up', async () => {
  const config = resolveConfig(input)
  await env.DB.batch(
    allTablesFor(config)
      .flatMap(ddlFor)
      .map((sql) => env.DB.prepare(sql)),
  )
  const worker = createWorker(input, {
    purgeClient: null,
    resolvePrincipal: async () => OWNER,
  })
  const report = await warmUpOf(worker)
  expect(report?.steps.some((s) => s.path.endsWith('/publish') && s.status === 200)).toBe(true)

  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const bindings = { ...env, INDEXNOW_KEY: undefined }
  const api = async (method: string, path: string, body: unknown) => {
    const ctx = createExecutionContext()
    const res = await worker.fetch?.(
      new Request(`${SITE}/api/v1${path}`, {
        method,
        headers: { origin: SITE, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }) as Request<unknown, IncomingRequestCfProperties>,
      bindings as never,
      ctx,
    )
    await waitOnExecutionContext(ctx)
    expect(res?.status, `${method} ${path}`).toBeLessThan(300)
    return (await res?.json()) as { id: string }
  }
  const { id } = await api('POST', '/collections/pages', { locales: { en: { title: 'About' } } })
  // Two publishes: the hook runs twice, the warning is logged once.
  await api('POST', `/collections/pages/${id}/publish`, { locales: 'all' })
  await api('POST', `/collections/pages/${id}/unpublish`, { locales: 'all' })
  await api('POST', `/collections/pages/${id}/publish`, { locales: 'all' })
  const warnings = log.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('INDEXNOW_KEY'))
  expect(warnings).toEqual([expect.stringContaining('INDEXNOW_KEY is missing or invalid')])
  log.mockRestore()
})
