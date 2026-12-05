import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { createApp } from '@nilpress/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import input from '../nilpress.config'
import feedXml from './fixtures/lists/feed.xml?raw'
import homeHtml from './fixtures/lists/home.html?raw'
import projectsHtml from './fixtures/lists/projects.html?raw'
import projectsPage2Html from './fixtures/lists/projects-page-2.html?raw'
import projectsPage4Html from './fixtures/lists/projects-page-4.html?raw'
import searchOakHtml from './fixtures/lists/search-q-oak.html?raw'
import searchRefitHtml from './fixtures/lists/search-q-refit.html?raw'
import viHomeHtml from './fixtures/lists/vi.html?raw'
import viListHtml from './fixtures/lists/vi-du-an.html?raw'
import viListPage3Html from './fixtures/lists/vi-du-an-page-3.html?raw'
import viSearchHtml from './fixtures/lists/vi-tim-kiem-q-du-an.html?raw'
import worstItemHtml from './fixtures/worst-item.html?raw'
import {
  type Api,
  MANIFEST,
  now,
  ownerApi,
  resetSite,
  type Seeded,
  SITE,
  seedStarter,
  seedWorstItem,
} from './helpers/seed'

const turnstile = vi.fn<(secret: string, token: string, ip?: string) => Promise<boolean>>()

let cacheCount = 0
let app: ReturnType<typeof createApp>
let api: Api
let seeded: Seeded

/** A fresh app (and cache) over the seeded site, optionally with other bindings. */
async function fresh(): Promise<ReturnType<typeof createApp>> {
  return createApp(input, {
    now,
    cache: await caches.open(`starter-${++cacheCount}`),
    assetManifest: MANIFEST,
    verifyTurnstile: turnstile as never,
  })
}

async function get(path: string, bindings: object = env, target = app) {
  const ctx = createExecutionContext()
  const res = await target.request(`${SITE}${path}`, {}, bindings, ctx)
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  return { res, text, status: res.status }
}

beforeEach(async () => {
  turnstile.mockReset()
  await resetSite()
  app = await fresh()
  api = await ownerApi(app)
  seeded = await seedStarter(api)
  // The seeding requests warmed nothing for the app under test: use a clean cache and app.
  app = await fresh()
})

const links = (html: string) => {
  const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'))
  return [...head.matchAll(/<link\b([^>]*)>/g)].map((m) =>
    Object.fromEntries(
      [...(m[1] ?? '').matchAll(/([\w:.-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]),
    ),
  )
}

describe('public pages', () => {
  it('home renders the featured project and the hashed stylesheet', async () => {
    const { text, status } = await get('/')
    expect(status).toBe(200)
    expect(text).toContain('Oak kitchen refit')
    expect(text).not.toContain('Terrazzo bathroom')
    expect(text).toContain('<link rel="stylesheet" href="/assets/starter/site.0123456789ab.css"')
    expect(text).toContain('rel="alternate" type="application/atom+xml"')
    expect(text).toContain('+84 28 0000 0000')
    expect(text).toContain('Mon-Fri 8:00-17:00')
    expect(text).toContain('1 Example Street, Example City')
    // The footer and the LocalBusiness data read the same settings.
    expect(text).toContain('"@type":"LocalBusiness"')
    expect(text).toContain('"telephone":"+84 28 0000 0000"')
  })

  it('keeps the footer contact details on pages without data of their own', async () => {
    const thanks = await get('/thanks')
    expect(thanks.text).toContain('+84 28 0000 0000')
    expect(thanks.text).toContain('Mon-Fri 8:00-17:00')
    const missing = await get('/no-such-page')
    expect(missing.status).toBe(404)
    expect(missing.text).toContain('tel:+842800000000')
    const viMissing = await get('/vi/khong-co')
    expect(viMissing.text).toContain('+84 28 0000 0000')
  })

  it('keeps noindex pages out of the pages sitemap', async () => {
    const { text } = await get('/sitemap-pages.xml')
    expect(text).toContain(`${SITE}/services`)
    expect(text).not.toContain('/thanks')
    expect(text).not.toContain('/cam-on')
    expect(text).not.toContain('/search')
  })

  it('home does not load forms.js', async () => {
    const { text } = await get('/')
    expect(text).not.toContain('forms.')
  })

  it('project page has canonical, hreflang, responsive images, breadcrumbs and related projects', async () => {
    const { text, status } = await get(`/projects/${seeded.slugs.oak}`)
    expect(status).toBe(200)
    const tags = links(text)
    expect(tags.find((l) => l.rel === 'canonical')?.href).toBe(
      `${SITE}/projects/${seeded.slugs.oak}`,
    )
    const hreflang = Object.fromEntries(
      tags.filter((l) => l.hreflang !== undefined).map((l) => [l.hreflang, l.href]),
    )
    expect(hreflang).toMatchObject({
      en: `${SITE}/projects/${seeded.slugs.oak}`,
      vi: `${SITE}/vi/du-an/${seeded.oakVi}`,
    })
    expect(text).toMatch(/<img [^>]*srcset="[^"]+"/)
    expect(text).toContain('"@type":"BreadcrumbList"')
    expect(text).toContain('"@type":"CreativeWork"')
    const related = text.slice(text.indexOf('Related projects'))
    expect(related.match(/<article class="card">/g)).toHaveLength(2)
    expect(related).toContain('Terrazzo bathroom')
    expect(related).toContain('Loft kitchen')
  })

  it('serves Vietnamese pages with Vietnamese strings', async () => {
    const { text, status } = await get(`/vi/du-an/${seeded.oakVi}`)
    expect(status).toBe(200)
    expect(text).toContain('<html lang="vi">')
    expect(text).toContain('Cải tạo bếp gỗ sồi')
    expect(text).toContain('Dự án liên quan')
    expect(text).toContain('Nhận báo giá')
    const home = await get('/vi')
    expect(home.text).toContain('Dự án nổi bật')
  })

  it('lists projects with pagination links only when needed', async () => {
    const { text, status } = await get('/projects')
    expect(status).toBe(200)
    for (const title of ['Oak kitchen refit', 'Terrazzo bathroom', 'Loft kitchen']) {
      expect(text).toContain(title)
    }
    expect(text).not.toContain('class="pagination"')
    expect((await get('/projects?page=2')).status).toBe(404)
  })

  it('the list page links Next only when hasNext', async () => {
    // Ten projects with nine per page: two pages, the second with one project.
    for (let i = 0; i < 6; i++) {
      const doc = await api('POST', '/collections/projects', {
        locales: { en: { title: `Example project ${i}` }, vi: { title: `Du an ${i}` } },
      })
      await api('POST', `/collections/projects/${doc.id}/publish`, {
        locales: 'all',
        expectedUpdatedAt: doc.updatedAt,
      })
    }
    app = await fresh()
    const nav = (html: string) => html.match(/<nav class="pagination"[\s\S]*?<\/nav>/)?.[0] ?? ''

    const first = await get('/projects')
    expect(first.status).toBe(200)
    expect(nav(first.text)).toContain('<a rel="next" href="/projects?page=2">Older</a>')
    expect(nav(first.text)).not.toContain('rel="prev"')
    expect(nav(first.text)).not.toContain('Page 1 of')

    const second = await get('/projects?page=2')
    expect(second.status).toBe(200)
    expect(nav(second.text)).toContain('<a rel="prev" href="/projects">Newer</a>')
    expect(nav(second.text)).not.toContain('rel="next"')

    const vi = await get('/vi/du-an')
    expect(nav(vi.text)).toContain('<a rel="next" href="/vi/du-an?page=2">Cũ hơn</a>')
    expect((await get('/projects?page=3')).status).toBe(404)
  })

  it('shows the services page in both languages', async () => {
    expect((await get('/services')).text).toContain('Whole-home renovation')
    const vi = await get('/vi/dich-vu')
    expect(vi.status).toBe(200)
    expect(vi.text).toContain('Cải tạo trọn gói')
  })

  it('finds a project by search', async () => {
    const hit = await get('/search?q=terrazzo')
    expect(hit.status).toBe(200)
    expect(hit.text).toContain(`/projects/${seeded.slugs.terrazzo}`)
    const none = await get('/search?q=zebra')
    expect(none.text).toContain('Nothing found.')
  })

  it('lists projects in the Atom feed', async () => {
    const { res, text } = await get('/feed.xml')
    expect(res.headers.get('content-type')).toContain('atom')
    expect(text).toContain('Oak kitchen refit')
    expect(text).toContain(`${SITE}/projects/${seeded.slugs.terrazzo}`)
  })

  it('renders the 404 page, and the 410 page for a retired project', async () => {
    const missing = await get('/no-such-page')
    expect(missing.status).toBe(404)
    expect(missing.text).toContain('Page not found')
    expect((await get('/vi/khong-co')).text).toContain('Không tìm thấy trang')

    // Unpublishing every language retires the URL with a 410.
    await api('POST', `/collections/projects/${seeded.ids.attic}/unpublish`, { locales: 'all' })
    app = await fresh()
    const gone = await get(`/projects/${seeded.slugs.attic}`)
    expect(gone.status).toBe(410)
    expect(gone.text).toContain('This page was removed')
  })
})

describe('the worst-case item', () => {
  /** `html` with every id the seed created replaced by its position in creation order. */
  const normalized = (html: string, ids: string[]) =>
    ids.reduce((out, id, i) => out.replaceAll(id, `id${i}`), html)

  /**
   * `env` whose D1 calls (a statement run alone, a batch) are counted, with the rows a batch, an
   * `all` or a `run` read (`meta.rows_read`; a `first` or `raw` result carries no meta).
   */
  function countedEnv() {
    let calls = 0
    let rowsRead = 0
    const read = (result: D1Result) => {
      rowsRead += result.meta?.rows_read ?? 0
      return result
    }
    const inner = new WeakMap<object, D1PreparedStatement>()
    const runs = new Set<string | symbol>(['first', 'all', 'run', 'raw'])
    const statement = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const counted = new Proxy(stmt, {
        get(t, prop) {
          const value = Reflect.get(t, prop, t)
          if (typeof value !== 'function') return value
          return (...args: unknown[]) => {
            if (prop === 'bind') return statement(value.apply(t, args))
            if (runs.has(prop)) calls++
            if (prop === 'all' || prop === 'run') return value.apply(t, args).then(read)
            return value.apply(t, args)
          }
        },
      })
      inner.set(counted, stmt)
      return counted
    }
    const db = new Proxy(env.DB, {
      get(t, prop) {
        if (prop === 'prepare') return (sql: string) => statement(t.prepare(sql))
        if (prop === 'batch') {
          return async (stmts: D1PreparedStatement[]) => {
            calls++
            const results = await t.batch(stmts.map((s) => inner.get(s) ?? s))
            for (const result of results) read(result)
            return results
          }
        }
        if (prop === 'exec') {
          return (sql: string) => {
            calls++
            return t.exec(sql)
          }
        }
        const value = Reflect.get(t, prop, t)
        return typeof value === 'function' ? value.bind(t) : value
      },
    })
    return { env: { ...env, DB: db }, calls: () => calls, rowsRead: () => rowsRead }
  }

  // The fixture is the page as the starter rendered it before related entries were read as
  // related views (a project's summary fields), and before the page read only the related
  // entries its theme shows (the first three): neither changes a byte of it. The page reads in
  // one D1 batch: the three related projects it shows are in it, and only those.
  it('renders byte-for-byte as before', async () => {
    const worst = await seedWorstItem(api, 20)
    app = await fresh()
    const counted = countedEnv()
    const { text, status } = await get(`/projects/${worst.slug}`, counted.env)
    expect(status).toBe(200)
    expect(normalized(text, worst.ids)).toBe(worstItemHtml)
    expect(counted.calls()).toBe(1)
    // The batch reads the three related projects the page shows, not all 20: 177 rows measured,
    // where reading all 20 read 296. The bound is the measure plus about a third.
    expect(counted.rowsRead()).toBeGreaterThan(0)
    expect(counted.rowsRead()).toBeLessThanOrEqual(240)
  })
})

describe('analytics beacon', () => {
  it('is added only when the site settings hold a token', async () => {
    expect((await get('/')).text).not.toContain('cloudflareinsights')
    const site = await api('GET', '/singletons/site?locale=en&version=draft')
    const saved = await api('PATCH', '/singletons/site', {
      expectedUpdatedAt: site.updatedAt,
      data: { analytics_token: 'abc' },
    })
    await api('POST', '/singletons/site/publish', {
      locales: 'all',
      expectedUpdatedAt: saved.updatedAt,
    })
    app = await fresh()
    const { text } = await get('/')
    expect(text).toContain('static.cloudflareinsights.com/beacon.min.js')
    expect(text).toContain('"token":"abc"')
  })
})

describe('theme options', () => {
  it('defaults to the blue accent and the hero', async () => {
    const { text } = await get('/')
    expect(text).toContain('<style>:root{--accent:#1f4fd8}</style>')
    expect(text).toContain('class="hero"')
    expect(text).toContain('data-layout="wide"')
  })

  it('applies the options saved in the admin', async () => {
    const saved = await api('PATCH', '/singletons/theme', {
      data: { accent: '#aa3300', layout: 'narrow', show_hero: false },
      locales: { en: { tagline: 'Built to last' } },
    })
    await api('POST', '/singletons/theme/publish', {
      locales: 'all',
      expectedUpdatedAt: saved.updatedAt,
    })
    app = await fresh()
    const { text } = await get('/')
    expect(text).toContain('--accent:#aa3300')
    expect(text).toContain('data-layout="narrow"')
    expect(text).not.toContain('class="hero"')
  })
})

describe('quote form', () => {
  const KEYS = {
    ...env,
    TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
    TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
  }
  const jpeg = new Uint8Array(2048)
  jpeg.set([0xff, 0xd8, 0xff, 0xe0])

  type Ticket = { ticket: string; submissionId: string; files: { url: string }[] }

  async function request(path: string, init: RequestInit, bindings: object) {
    const ctx = createExecutionContext()
    const res = await app.request(`${SITE}${path}`, init, bindings, ctx)
    const text = await res.text()
    await waitOnExecutionContext(ctx)
    return { res, text }
  }

  const postJson = (path: string, body: unknown, bindings: object) => {
    const payload = JSON.stringify(body)
    return request(
      path,
      {
        method: 'POST',
        body: payload,
        headers: {
          origin: SITE,
          referer: `${SITE}/get-a-quote`,
          'content-type': 'application/json',
          'content-length': String(new TextEncoder().encode(payload).byteLength),
          'cf-connecting-ip': '203.0.113.7',
        },
      },
      bindings,
    )
  }

  const fields = {
    name: 'Alex Example',
    phone: '0912.345.678',
    service: 'kitchen',
    message: 'New worktop please',
  }

  /** What the forms script sends: a ticket, the photo, then the fields with the ticket. */
  async function submit(bindings: object = KEYS) {
    const ticket = await postJson(
      '/forms/quote-request/uploads',
      {
        files: [{ field: 'photos', filename: 'kitchen.jpg', size: jpeg.byteLength }],
        turnstileToken: 'token-1',
      },
      bindings,
    )
    if (ticket.res.status !== 201) return ticket
    const t = JSON.parse(ticket.text) as Ticket
    const put = await request(
      t.files[0]?.url as string,
      {
        method: 'PUT',
        body: jpeg,
        headers: { 'x-nilpress-ticket': t.ticket, 'content-length': String(jpeg.byteLength) },
      },
      bindings,
    )
    expect(put.res.status).toBe(204)
    return postJson('/forms/quote-request', { ...fields, _attachments: t.ticket }, bindings)
  }

  it('the quote form posts urlencoded and loads the forms script', async () => {
    const { text } = await get('/get-a-quote')
    expect(text).toContain('enctype="application/x-www-form-urlencoded"')
    expect(text).toContain('data-nilpress-form')
    expect(text).toContain('<script src="/assets/nilpress/forms.0123abcd.js" defer=""></script>')
    // The photo input shows only with JavaScript; <noscript> says why.
    expect(text).toMatch(/<p data-nilpress-files="" hidden="">\s*<label for="q-photos">/)
    expect(text).toContain('accept="image/jpeg,image/png,image/webp"')
    expect(text).toContain('<noscript><p class="help">Sending photos needs JavaScript.')
  })

  it('renders the form, loads forms.js and no widget without keys', async () => {
    const { text } = await get('/get-a-quote')
    expect(text).toContain('action="/forms/quote-request"')
    expect(text).toContain('name="_hp"')
    expect(text).toContain('<script src="/assets/starter/forms.0123456789ab.js" defer=""></script>')
    expect(text).not.toContain('data-sitekey')
  })

  it('shows the Turnstile widget when both keys are set', async () => {
    const { text } = await get('/get-a-quote', KEYS)
    expect(text).toContain('data-sitekey="1x00000000000000000000AA"')
    expect(text).toContain('challenges.cloudflare.com/turnstile')
  })

  it('stores a submission with its photo and sends the script to the thanks page', async () => {
    turnstile.mockResolvedValue(true)
    const { res, text } = await submit()
    expect(res.status).toBe(201)
    expect(JSON.parse(text)).toMatchObject({ redirect: '/thanks' })
    expect(turnstile).toHaveBeenCalledTimes(1)
    expect(turnstile).toHaveBeenCalledWith(
      '1x0000000000000000000000000000000AA',
      'token-1',
      '203.0.113.7',
    )
    const row = await env.DB_AUX.prepare('SELECT * FROM f_quote_request').first<{
      name: string
      photos: string
    }>()
    expect(row?.name).toBe('Alex Example')
    const [photo] = JSON.parse(row?.photos ?? '[]') as { key: string }[]
    expect(photo).toBeDefined()
    expect(await env.FORM_FILES.get(photo?.key as string)).not.toBeNull()
    expect((await get('/thanks')).text).toContain('Thank you')
    expect((await get('/vi/cam-on')).text).toContain('Cảm ơn bạn')
  })

  it('takes a post without JavaScript: text fields only, then the thanks page', async () => {
    turnstile.mockResolvedValue(true)
    const body = new URLSearchParams({ ...fields, photos: '', 'cf-turnstile-response': 't' })
    const payload = body.toString()
    const { res } = await request(
      '/forms/quote-request',
      {
        method: 'POST',
        body: payload,
        headers: {
          origin: SITE,
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': String(payload.length),
        },
      },
      KEYS,
    )
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/thanks')
    const row = await env.DB_AUX.prepare('SELECT name, photos FROM f_quote_request').first()
    expect(row).toEqual({ name: 'Alex Example', photos: null })
  })

  it('refuses a submission that fails the Turnstile check', async () => {
    turnstile.mockResolvedValue(false)
    const { res } = await submit()
    expect(res.status).toBe(403)
    const { results } = await env.DB_AUX.prepare('SELECT id FROM f_quote_request').all()
    expect(results).toHaveLength(0)
  })
})

describe('list, feed and search pages', () => {
  /**
   * Each page, and the fixture it rendered as at the base commit. The home pages were rendered
   * while their featured list read whole entries (`q.list`), before it read summaries.
   */
  const PAGES: [string, string][] = [
    ['/', homeHtml],
    ['/vi', viHomeHtml],
    ['/projects', projectsHtml],
    ['/projects?page=2', projectsPage2Html],
    ['/projects?page=4', projectsPage4Html],
    ['/vi/du-an', viListHtml],
    ['/vi/du-an?page=3', viListPage3Html],
    ['/search?q=refit', searchRefitHtml],
    ['/search?q=oak', searchOakHtml],
    ['/vi/tim-kiem?q=du+an', viSearchHtml],
    ['/feed.xml', feedXml],
  ]

  /**
   * `text` with every id the site holds (projects, categories, media) replaced by its place
   * among the ids in `text`, and every timestamp by its place among the timestamps: the page
   * as it reads whatever ids and clock the seed got.
   */
  function normalized(text: string, ids: string[]): string {
    const known = new Set(ids)
    const seenIds: string[] = []
    const seenTimes: string[] = []
    const place = (list: string[], v: string) => {
      if (!list.includes(v)) list.push(v)
      return list.indexOf(v)
    }
    return text
      .replace(/[0-9a-z]{12}/g, (m) => (known.has(m) ? `id${place(seenIds, m)}` : m))
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (m) => `t${place(seenTimes, m)}`)
  }

  /** Projects whose feed description comes from the body, or from a summary SQL cannot read. */
  async function describedProjects(): Promise<void> {
    const cases: [string, string | undefined][] = [
      ['No summary refit', undefined],
      ['Blank summary refit', '  \n '],
      ['Wide summary refit', '\u3000数据'],
      ['Short summary refit', ' x '],
      ['Ideographic blank refit', '\u3000\u00a0'],
    ]
    for (const [title, summary] of cases) {
      const body = {
        doc: {
          type: 'doc',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: `${title}: its body.` }] },
          ],
        },
      }
      const doc = await api('POST', '/collections/projects', {
        locales: {
          en: { title, ...(summary === undefined ? {} : { summary }), body },
          vi: { title: `${title} (vi)`, body },
        },
      })
      await api('POST', `/collections/projects/${doc.id}/publish`, {
        locales: 'all',
        expectedUpdatedAt: doc.updatedAt,
      })
    }
  }

  // The fixture is each page as the starter rendered it while list, feed and search items were
  // whole entries: reading summary fields changes no byte of them.
  it('render byte-for-byte as before', async () => {
    await seedWorstItem(api, 20)
    await describedProjects()
    app = await fresh()
    const ids = (
      await env.DB.prepare(
        'SELECT id FROM c_projects UNION ALL SELECT id FROM c_categories ' +
          'UNION ALL SELECT id FROM np_media',
      ).all<{ id: string }>()
    ).results.map((r) => r.id)
    for (const [path, fixture] of PAGES) {
      const { text, status } = await get(path)
      expect(status, path).toBe(200)
      expect(normalized(text, ids), path).toBe(fixture)
    }
  })
})
