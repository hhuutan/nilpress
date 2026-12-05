import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { html } from 'hono/html'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app'
import { defineConfig } from '../src/content/define'
import { ftsQuery } from '../src/content/fts'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import { defineTheme } from '../src/site/theme'
import { foldText } from '../src/util/text'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { testTheme } from './helpers/theme'

it('supports FTS5 with unicode61 and folded text', async () => {
  await env.DB.exec(
    "CREATE VIRTUAL TABLE t USING fts5(id UNINDEXED, body, tokenize='unicode61 remove_diacritics 2')",
  )
  await env.DB.prepare('INSERT INTO t (id, body) VALUES (?, ?)')
    .bind('1', foldText('Đảo bếp gỗ sồi'))
    .run()
  for (const q of ['dao', 'bep']) {
    const { results } = await env.DB.prepare('SELECT id FROM t WHERE t MATCH ?')
      .bind(`"${foldText(q)}"*`)
      .all()
    expect(results).toHaveLength(1)
  }
})

describe('ignores control characters', () => {
  /** The test theme plus a search page showing the query and the result titles. */
  const input = defineConfig({
    ...testConfig,
    theme: defineTheme({
      ...testTheme,
      routes: {
        ...testTheme.routes,
        search: {
          path: '/search',
          view: ({ data }) =>
            html`<p class="q">${String(data.q)}</p><ul>${(
              data.results as { fields: { title: string } }[]
            ).map((r) => html`<li>${r.fields.title}</li>`)}</ul>`,
        },
      },
    }),
  })
  const config = resolveConfig(input)
  let cacheCount = 0

  async function search(q: string) {
    const cache = await caches.open(`test-fts-${++cacheCount}`)
    const app = createApp(input, { cache })
    const ctx = createExecutionContext()
    const res = await app.request(`https://example.test/search?q=${q}`, {}, env, ctx)
    const body = await res.text()
    await waitOnExecutionContext(ctx)
    return { status: res.status, body }
  }

  afterEach(() => vi.restoreAllMocks())

  it('drops them from an FTS query', () => {
    expect(ftsQuery('a\u0000b')).toBe(ftsQuery('ab'))
    expect(ftsQuery('a\u0001\u001f\u007fb c')).toBe('"ab"* "c"*')
    expect(ftsQuery('\u0000')).toBeNull()
    expect(ftsQuery('a\tb')).toBe('"a"* "b"*')
  })

  it('renders the public search page without them', async () => {
    await resetContent(env.DB, config)
    const repo = new ContentRepo(env.DB, config)
    const doc = await repo.create('projects', { locales: { en: { title: 'Hello' } } }, null)
    await repo.publish('projects', doc.id, ['en'], null)

    expect((await search('%00')).status).toBe(200)
    const found = await search('he%00llo')
    expect(found.status).toBe(200)
    expect(found.body).toContain('<p class="q">hello</p>')
    expect(found.body).toContain('<li>Hello</li>')
  })

  it('answers a public page on an unmigrated database with a 503', async () => {
    await resetContent(env.DB, config)
    await env.DB.exec('DROP TABLE c_projects_locales')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await search('hello')
      expect(res.status).toBe(503)
      expect(res.body).toContain('<title>Something went wrong</title>')
      expect(spy).toHaveBeenCalledTimes(1)
      const line = String(spy.mock.calls[0]?.[0])
      expect(line).toContain(
        'The database is behind the site configuration: run nilpress migrate apply (add --local for nilpress dev).',
      )
      expect(line).toContain('no such table: c_projects_locales')
    } finally {
      await resetContent(env.DB, config)
    }
  })
})
