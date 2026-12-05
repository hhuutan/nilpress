import { env } from 'cloudflare:test'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineConfig } from '../src/content/define'
import { resolveConfig } from '../src/content/resolve'
import type { EntryView } from '../src/content/types'
import { extendTheme } from '../src/site/extend-theme'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

const SITE = 'https://example.test'
const OWNER: Principal = { kind: 'user', id: 'owner', permissions: new Set(['*']) }
const noCache = {
  match: async () => undefined,
  put: async () => {},
  delete: async () => false,
} as unknown as Cache

/** The item page lists the ids of the entry's relations, in field order. */
const theme = extendTheme(testTheme, {
  routes: {
    'projects:item': {
      load: async () => ({}),
      view: ({ data }) => {
        const entry = data.entry as EntryView
        const tags = (entry.fields.tags as string[] | null) ?? []
        const ids = [entry.fields.category, ...tags].filter((id) => typeof id === 'string')
        return (
          <ul class="related">
            {ids.map((id) => (
              <li>{id}</li>
            ))}
          </ul>
        )
      },
    },
  },
})
// Two relations a page: the category (a single relation counts one) and the first tag.
const input = defineConfig({ ...testConfig, theme, limits: { relationsPerPage: 2 } })
const app = createApp(input, {
  cache: noCache,
  purgeClient: null,
  resolvePrincipal: async (c) => (c.req.header('x-test-owner') === undefined ? ANONYMOUS : OWNER),
})

async function api(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await app.request(
    `${SITE}/api/v1${path}`,
    {
      method,
      headers: { origin: SITE, 'content-type': 'application/json', 'x-test-owner': '1' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    env,
  )
  expect(res.status, `${method} ${path}`).toBeLessThan(300)
  return (await res.json()) as Record<string, unknown>
}

const related = (html: string) => [...html.matchAll(/<li>([^<]+)<\/li>/g)].map((m) => m[1])

let category = ''
let tags: string[] = []
let projectId = ''

beforeAll(async () => {
  await resetContent(env.DB, resolveConfig(input))
  const ids: string[] = []
  for (const name of ['Kitchens', 'Bathrooms', 'Gardens', 'Offices']) {
    const { id } = await api('POST', '/collections/categories', {
      locales: { en: { name, slug: name.toLowerCase() } },
    })
    ids.push(id as string)
  }
  ;[category, ...tags] = ids as [string, ...string[]]
  const project = await api('POST', '/collections/projects', {
    data: { category, tags },
    locales: { en: { title: 'Oak kitchen', slug: 'oak-kitchen' } },
  })
  projectId = project.id as string
  await api('POST', `/collections/projects/${projectId}/publish`, { locales: 'all' })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('limits.relationsPerPage', () => {
  it('renders the first relations in field order and warns once per isolate', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 2; i++) {
      const res = await app.request(`${SITE}/projects/oak-kitchen`, {}, env)
      expect(res.status).toBe(200)
      // The category, then the first of the three tags.
      expect(related(await res.text())).toEqual([category, tags[0]])
    }
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      'Nilpress: a page has more than 2 related entries; the rest are not rendered (limits.relationsPerPage)',
    ])
  })

  it('leaves the stored relations whole: the admin read returns all of them', async () => {
    const doc = await api('GET', `/collections/projects/${projectId}?version=draft`)
    expect((doc.data as Record<string, unknown>).category).toBe(category)
    expect((doc.data as Record<string, unknown>).tags).toEqual(tags)
  })
})
