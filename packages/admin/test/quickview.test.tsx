import type {
  AdminField,
  CollectionCounts,
  EntryDocument,
  EntrySummary,
} from '@nilpress/core/shared'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CollectionList } from '../src/content/CollectionList'
import { ReviewQueue } from '../src/content/ReviewQueue'
import { setLocale } from '../src/lib/i18n'
import { beforeNavigate, navigate } from '../src/lib/router'
import { bootstrap, me, schema } from '../src/lib/session'
import { MediaLibrary } from '../src/media/MediaLibrary'
import { type MediaItem, sharedMediaIndex } from '../src/media/mediaIndex'
import { reviewCount } from '../src/shell/store'
import { collection, json, signIn } from './fixtures'
import { entry } from './fixtures/dashboard'
import { categoryViews } from './fixtures/list'

const field = (
  over: Partial<AdminField> & { name: string; kind: AdminField['kind'] },
): AdminField => ({
  label: over.name.charAt(0).toUpperCase() + over.name.slice(1),
  help: null,
  required: false,
  localized: false,
  constraints: {},
  ...over,
})

const projects = collection('projects', {
  localized: true,
  fields: [
    field({ name: 'title', kind: 'text', localized: true }),
    field({ name: 'slug', kind: 'slug', localized: true }),
    field({ name: 'category', kind: 'relation', to: 'categories' }),
    field({ name: 'photos', kind: 'images' }),
    field({ name: 'completed', kind: 'date', label: 'Completed on' }),
    field({ name: 'featured', kind: 'boolean', label: 'Homepage' }),
  ],
})

const rows: EntrySummary[] = [
  entry('a', {
    title: 'Kitchen renovation',
    slug: 'kitchen-renovation',
    shared: { category: 'cat1' },
    status: { en: 'published', vi: 'changed' },
    sharedChanged: true,
  }),
  entry('b', {
    title: 'Bathroom refit',
    slug: 'bathroom-refit',
    shared: { category: 'cat2' },
    status: { en: 'draft' },
    reviewRequestedAt: new Date().toISOString(),
    reviewRequestedBy: 'u2',
  }),
  entry('c', { title: 'Loft conversion', slug: 'loft-conversion' }),
]

function doc(id: string, extra: Partial<EntryDocument> = {}): EntryDocument {
  const base: Record<string, EntryDocument> = {
    a: {
      id: 'a',
      collection: 'projects',
      createdAt: '2026-11-12T08:00:00Z',
      updatedAt: '2026-11-27T10:41:00Z',
      createdBy: 'u1',
      updatedBy: 'u1',
      publishedAt: '2026-11-12T09:00:00Z',
      data: { category: 'cat1', photos: ['m1', 'm2'], completed: '2026-10-18', featured: true },
      locales: {
        en: { title: 'Kitchen renovation', slug: 'kitchen-renovation' },
        vi: { title: 'Cải tạo bếp', slug: 'cai-tao-bep' },
      },
      status: { en: 'published', vi: 'changed' },
      sharedChangedFields: ['photos'],
      sharedChanged: true,
      localeDates: {
        en: { publishedAt: '2026-11-12T09:00:00Z', draftUpdatedAt: null },
        vi: { publishedAt: '2026-11-12T09:00:00Z', draftUpdatedAt: '2026-11-27T10:41:00Z' },
      },
      lastPublish: { at: '2026-11-12T09:00:00Z', by: 'u1' },
      reviewRequestedAt: null,
      reviewRequestedBy: null,
    },
    b: {
      id: 'b',
      collection: 'projects',
      createdAt: '2026-11-27T08:50:00Z',
      updatedAt: '2026-11-27T09:14:00Z',
      createdBy: 'u2',
      updatedBy: 'u2',
      publishedAt: null,
      data: { category: 'cat2', photos: [], completed: null, featured: false },
      locales: { en: { title: 'Bathroom refit', slug: 'bathroom-refit' } },
      status: { en: 'draft' },
      sharedChangedFields: [],
      sharedChanged: false,
      localeDates: { en: { publishedAt: null, draftUpdatedAt: '2026-11-27T09:14:00Z' } },
      lastPublish: null,
      reviewRequestedAt: new Date().toISOString(),
      reviewRequestedBy: 'u2',
    },
  }
  return { ...(base[id] as EntryDocument), ...extra }
}

const counts: CollectionCounts = {
  total: 24,
  notLive: 4,
  inReview: 1,
  published: 20,
  missing: { en: 0, vi: 5 },
}

function media(id: string): MediaItem {
  return {
    id,
    kind: 'image',
    mime: 'image/webp',
    filename: `${id}.webp`,
    size: 1000,
    width: 1920,
    height: 1280,
    alt: { en: `Alt ${id}` },
    createdAt: '2026-11-12T10:00:00Z',
    updatedAt: '2026-11-12T10:00:00Z',
    url: `/media/${id}/w1920.webp`,
    variants: [
      { width: 480, height: 320, url: `/media/${id}/w480.webp`, size: 200 },
      { width: 960, height: 640, url: `/media/${id}/w960.webp`, size: 500 },
      { width: 1920, height: 1280, url: `/media/${id}/w1920.webp`, size: 1000 },
    ],
  }
}

type Call = { method: string; url: URL; body: unknown }
type Handler = (call: Call) => Response | Promise<Response>

/** A fetch stub routed by `METHOD /path`; `extra` overrides the defaults. */
function stubFetch(extra: Record<string, Handler> = {}) {
  const calls: Call[] = []
  const routes: Record<string, Handler> = {
    'GET /api/v1/collections/projects': ({ url }) =>
      url.searchParams.get('status') === 'unpublished' && url.searchParams.get('limit') === '5'
        ? json(200, { items: [rows[0], rows[1]], total: null })
        : json(200, { items: rows, total: 24 }),
    'GET /api/v1/collections/projects/counts': () => json(200, counts),
    'GET /api/v1/collections/projects/a': () => json(200, doc('a')),
    'GET /api/v1/collections/projects/b': () => json(200, doc('b')),
    'GET /api/v1/collections/projects/a/preview-url': ({ url }) =>
      json(
        200,
        url.searchParams.get('locale') === 'vi'
          ? { path: '/vi/projects/cai-tao-bep?preview=1', livePath: '/vi/projects/cai-tao-bep' }
          : {
              path: '/projects/kitchen-renovation?preview=1',
              livePath: '/projects/kitchen-renovation',
            },
      ),
    'GET /api/v1/collections/projects/b/preview-url': () =>
      json(200, { path: '/projects/bathroom-refit?preview=1', livePath: null }),
    'GET /api/v1/collections/categories': () => json(200, categoryViews),
    'GET /api/v1/media': () => json(200, { items: [media('m1')], next: null }),
    'GET /api/v1/reviews': () => json(200, { items: [rows[1]] }),
    'GET /api/v1/admin/dashboard': () => json(200, { reviews: { total: 0, items: [] } }),
    'GET /api/v1/admin/people': () =>
      json(200, {
        items: [
          { id: 'u1', name: 'Linh' },
          { id: 'u2', name: 'Sam' },
        ],
      }),
    ...extra,
  }
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://admin.test')
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ method, url, body })
    const handler = routes[`${method} ${url.pathname}`]
    if (handler === undefined) {
      return json(500, { error: { code: 'unrouted', message: String(url) } })
    }
    return handler({ method, url, body })
  })
  vi.stubGlobal('fetch', fn)
  return calls
}

/** `matchMedia` with the viewport's width: from 1600px the quick view docks. */
function viewport(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = /min-width:\s*(\d+)px/.exec(query)
    const max = /max-width:\s*(\d+)px/.exec(query)
    const matches =
      (min === null || width >= Number(min[1])) && (max === null || width <= Number(max[1]))
    return { matches, addEventListener: () => undefined, removeEventListener: () => undefined }
  })
}

function setup(perms = ['*']) {
  signIn(perms, { collections: [projects, collection('categories', { titleField: 'name' })] })
  bootstrap.value = {
    site: { name: 'Riverside', url: 'https://riverside.example' },
    locales: { default: 'en', available: ['en', 'vi'], homePaths: { en: '/', vi: '/vi' } },
    auth: { turnstile: 'off', turnstileSiteKey: null, passkeys: false },
    adminLocales: ['en', 'vi'],
  }
}

const reads = (calls: Call[], path: string) =>
  calls.filter((c) => c.method === 'GET' && c.url.pathname === path)
const titleLink = async (name: string) =>
  within(await screen.findByRole('table')).findByRole('link', { name })
const rowOf = (link: HTMLElement) => link.closest('tr') as HTMLElement
const stamps = (el: HTMLElement) =>
  [...el.querySelectorAll('.st')].map((s) => s.textContent?.replace(/\s+/g, ' '))
const panel = () => screen.getByRole('complementary', { name: 'Quick view' })
/** A plain mouse click (the first of a double-click has `detail` 1, the second 2). */
const click = (el: HTMLElement, detail = 1) => fireEvent.click(el, { detail, button: 0 })

beforeEach(async () => {
  await setLocale('en')
  navigate('content/projects', { replace: true })
  sharedMediaIndex.reset()
})
afterEach(() => {
  cleanup()
  // A batch of media ids still queued would go out after the stub is gone, to the network.
  sharedMediaIndex.reset()
  vi.unstubAllGlobals()
  me.value = null
  schema.value = null
  bootstrap.value = null
  reviewCount.value = null
  window.history.replaceState(null, '', '/admin/')
})

describe('list quick view (List B)', () => {
  it('below 1600px has no panel and a row click opens the editor', async () => {
    setup()
    viewport(1440)
    const calls = stubFetch()
    render(<CollectionList params={{ collection: 'projects' }} />)
    click(await titleLink('Kitchen renovation'))
    expect(window.location.pathname).toBe('/admin/content/projects/a')
    expect(screen.queryByRole('complementary', { name: 'Quick view' })).toBeNull()
    expect(reads(calls, '/api/v1/collections/projects/counts')).toHaveLength(0)
  })

  it('from 1600px a click selects the row, keeps it in the URL and shows it in the panel', async () => {
    setup()
    viewport(1920)
    const calls = stubFetch()
    render(<CollectionList params={{ collection: 'projects' }} />)
    const link = await titleLink('Kitchen renovation')
    click(link)
    expect(window.location.pathname).toBe('/admin/content/projects')
    expect(new URLSearchParams(window.location.search).get('selected')).toBe('a')
    await waitFor(() => expect(rowOf(link).classList.contains('is-selected')).toBe(true))
    expect(link.getAttribute('aria-current')).toBe('true')

    const qv = panel()
    await within(qv).findByRole('heading', { name: 'Kitchen renovation', level: 2 })
    await within(qv).findByText('/projects/kitchen-renovation')
    const status = within(qv).getByRole('heading', { name: 'Status' }).parentElement as HTMLElement
    expect(stamps(status)).toEqual(['ENPublished', 'VIChanged', 'ALLShared'])
    expect(status.textContent).toContain('Photos changed')
    expect(status.textContent).toMatch(/Draft edited .* by you/)
    // Publish names the language with changes; Open goes to the editor.
    expect(within(qv).getByRole('button', { name: 'Publish VI' })).toBeTruthy()
    expect(within(qv).getByRole('link', { name: 'Open' }).getAttribute('href')).toBe(
      '/admin/content/projects/a',
    )
    const preview = within(qv).getByRole('link', { name: 'Preview VI draft' })
    expect(preview.getAttribute('href')).toBe(
      `${window.location.origin}/vi/projects/cai-tao-bep?preview=1`,
    )
    expect(within(qv).getByRole('link', { name: 'View live page' }).getAttribute('href')).toBe(
      `${window.location.origin}/projects/kitchen-renovation`,
    )
    // Details: the relation's title, short shared fields, the other language's address.
    const details = within(qv).getByRole('heading', { name: 'Details' })
      .parentElement as HTMLElement
    await waitFor(() => expect(details.textContent).toContain('Kitchens'))
    expect(details.textContent).toContain('Completed on')
    expect(details.textContent).toContain('Homepage')
    expect(details.textContent).toContain('VI address')
    expect(details.textContent).toContain('/vi/projects/cai-tao-bep')
    // The cover: the first photo, through one /media?ids= request.
    await waitFor(() => expect(qv.querySelector('img.qv__photo')).not.toBeNull())
    expect(qv.querySelector('img.qv__photo')?.getAttribute('src')).toBe('/media/m1/w480.webp')

    // One document read per selection, with the draft; one media request.
    const docs = reads(calls, '/api/v1/collections/projects/a')
    expect(docs).toHaveLength(1)
    expect(docs[0]?.url.searchParams.get('version')).toBe('draft')
    const mediaReads = reads(calls, '/api/v1/media')
    expect(mediaReads).toHaveLength(1)
    expect(mediaReads[0]?.url.searchParams.get('ids')).toBe('m1')
  })

  it('moves the selection with the arrow keys and opens with Enter', async () => {
    setup()
    viewport(1920)
    stubFetch()
    render(<CollectionList params={{ collection: 'projects' }} />)
    const kitchen = await titleLink('Kitchen renovation')
    click(kitchen)
    fireEvent.keyDown(kitchen, { key: 'ArrowDown' })
    const bathroom = await titleLink('Bathroom refit')
    expect(new URLSearchParams(window.location.search).get('selected')).toBe('b')
    expect(document.activeElement).toBe(bathroom)
    await within(panel()).findByRole('heading', { name: 'Bathroom refit', level: 2 })
    fireEvent.keyDown(bathroom, { key: 'ArrowUp' })
    expect(new URLSearchParams(window.location.search).get('selected')).toBe('a')
    expect(document.activeElement).toBe(kitchen)
    fireEvent.keyDown(kitchen, { key: 'Enter' })
    expect(window.location.pathname).toBe('/admin/content/projects/a')
  })

  it('opens the editor on a double-click', async () => {
    setup()
    viewport(1920)
    stubFetch()
    render(<CollectionList params={{ collection: 'projects' }} />)
    const link = await titleLink('Bathroom refit')
    click(link, 1)
    click(link, 2)
    expect(window.location.pathname).toBe('/admin/content/projects/b')
  })

  it('takes the selection from the URL (reload, back)', async () => {
    setup()
    viewport(1920)
    const calls = stubFetch()
    navigate('content/projects?selected=b', { replace: true })
    render(<CollectionList params={{ collection: 'projects' }} />)
    const qv = panel()
    await within(qv).findByRole('heading', { name: 'Bathroom refit', level: 2 })
    expect(within(qv).getByText('In review')).toBeTruthy()
    expect(rowOf(await titleLink('Bathroom refit')).classList.contains('is-selected')).toBe(true)
    expect(reads(calls, '/api/v1/collections/projects/b')).toHaveLength(1)
    // Nothing to cover: no media request.
    expect(reads(calls, '/api/v1/media')).toHaveLength(0)
    // Close goes back to the summary and drops the id from the URL.
    fireEvent.click(within(qv).getByRole('button', { name: 'Close quick view' }))
    expect(window.location.search).toBe('')
    await within(panel()).findByRole('heading', { name: 'Projects at a glance' })
  })

  it('publishes from the panel with the version read, and updates the row and the counts', async () => {
    setup()
    viewport(1920)
    const published = doc('a', {
      updatedAt: '2026-11-28T08:00:00Z',
      status: { en: 'published', vi: 'published' },
      sharedChanged: false,
      sharedChangedFields: [],
    })
    const calls = stubFetch({
      'POST /api/v1/collections/projects/a/publish': () => json(200, published),
    })
    render(<CollectionList params={{ collection: 'projects' }} />)
    await within(panel()).findByRole('heading', { name: 'Projects at a glance' })
    const link = await titleLink('Kitchen renovation')
    click(link)
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Publish VI' }))
    await waitFor(() => expect(stamps(rowOf(link))).toEqual(['ENPublished', 'VIPublished']))
    const post = calls.find((c) => c.method === 'POST')
    expect(post?.url.pathname).toBe('/api/v1/collections/projects/a/publish')
    expect(post?.body).toEqual({ locales: ['vi'], expectedUpdatedAt: '2026-11-27T10:41:00Z' })
    await waitFor(() => expect(reads(calls, '/api/v1/collections/projects/counts').length).toBe(2))
    expect(reads(calls, '/api/v1/admin/dashboard').length).toBeGreaterThan(0)
    expect(within(panel()).queryByRole('button', { name: /^Publish/ })).toBeNull()
  })

  it('says when the entry changed meanwhile and shows the latest version', async () => {
    setup()
    viewport(1920)
    const calls = stubFetch({
      'POST /api/v1/collections/projects/a/publish': () =>
        json(409, {
          error: { code: 'conflict', message: 'stale', details: { reason: 'stale_entry' } },
        }),
    })
    navigate('content/projects?selected=a', { replace: true })
    render(<CollectionList params={{ collection: 'projects' }} />)
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Publish VI' }))
    expect((await within(panel()).findByRole('alert')).textContent).toMatch(/changed/)
    await waitFor(() => expect(reads(calls, '/api/v1/collections/projects/a')).toHaveLength(2))
  })

  it('sends the user to the editor when the entry has errors', async () => {
    setup()
    viewport(1920)
    stubFetch({
      'POST /api/v1/collections/projects/a/publish': () =>
        json(422, { error: { code: 'validation_failed', message: 'x', details: [] } }),
    })
    navigate('content/projects?selected=a', { replace: true })
    render(<CollectionList params={{ collection: 'projects' }} />)
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Publish VI' }))
    expect((await within(panel()).findByRole('alert')).textContent).toMatch(/Open the entry/)
  })

  it('offers Submit for review without publish', async () => {
    setup(['projects.update'])
    viewport(1920)
    const calls = stubFetch({
      'POST /api/v1/collections/projects/a/review': () =>
        json(
          200,
          doc('a', { reviewRequestedAt: new Date().toISOString(), reviewRequestedBy: 'u1' }),
        ),
    })
    navigate('content/projects?selected=a', { replace: true })
    render(<CollectionList params={{ collection: 'projects' }} />)
    const qv = panel()
    await within(qv).findByRole('heading', { name: 'Kitchen renovation', level: 2 })
    expect(within(qv).queryByRole('button', { name: /^Publish/ })).toBeNull()
    fireEvent.click(within(qv).getByRole('button', { name: 'Submit for review' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true))
    await within(qv).findByText('In review')
    const row = rowOf(await titleLink('Kitchen renovation'))
    expect(row.textContent).toContain('In review')
  })

  it('with nothing selected, shows the counts as links to the matching filters', async () => {
    setup()
    viewport(1920)
    const calls = stubFetch()
    render(<CollectionList params={{ collection: 'projects' }} />)
    const qv = panel()
    await within(qv).findByRole('heading', { name: 'Projects at a glance' })
    const count = (name: RegExp) => within(qv).getByRole('link', { name }) as HTMLAnchorElement
    await waitFor(() => expect(count(/^Changes not live yet/).textContent).toContain('4'))
    expect(count(/^Waiting for review/).textContent).toContain('1')
    expect(count(/^No Tiếng Việt version/).textContent).toContain('5')
    expect(count(/^Published, nothing pending/).textContent).toContain('20')
    expect(within(qv).queryByRole('link', { name: /^No English version/ })).toBeNull()
    // The shortlist: one request for at most 5 entries with changes.
    const short = reads(calls, '/api/v1/collections/projects').filter(
      (c) => c.url.searchParams.get('limit') === '5',
    )
    expect(short).toHaveLength(1)
    expect(short[0]?.url.searchParams.get('status')).toBe('unpublished')
    expect(qv.textContent).toContain('Enter')

    const listed = () => reads(calls, '/api/v1/collections/projects').at(-1)?.url.searchParams
    fireEvent.click(count(/^Waiting for review/))
    await waitFor(() => expect(listed()?.get('review')).toBe('requested'))
    expect((screen.getByLabelText('Status') as HTMLSelectElement).value).toBe('review')
    fireEvent.click(count(/^No Tiếng Việt version/))
    await waitFor(() => expect(listed()?.get('missingLocale')).toBe('vi'))
    expect(listed()?.get('review')).toBeNull()
    fireEvent.click(count(/^Changes not live yet/))
    await waitFor(() => expect(listed()?.get('status')).toBe('unpublished'))
    fireEvent.click(count(/^Published, nothing pending/))
    await waitFor(() => expect(listed()?.get('status')).toBe('published'))
  })
})

describe('review fixes', () => {
  it('keeps a character typed while the search is written to the URL', async () => {
    setup()
    viewport(1440)
    const calls = stubFetch()
    render(<CollectionList params={{ collection: 'projects' }} />)
    const box = (await screen.findByRole('searchbox')) as HTMLInputElement
    // The moment the debounced "ab" goes to the URL, the user types "c".
    const off = beforeNavigate((to) => {
      if (to.includes('q=ab') && !to.includes('q=abc')) {
        fireEvent.input(box, { target: { value: 'abc' } })
      }
      return true
    })
    try {
      fireEvent.input(box, { target: { value: 'ab' } })
      await waitFor(() => expect(new URLSearchParams(window.location.search).get('q')).toBe('ab'))
      await waitFor(() => expect(new URLSearchParams(window.location.search).get('q')).toBe('abc'))
      expect(box.value).toBe('abc')
      await waitFor(() =>
        expect(
          reads(calls, '/api/v1/collections/projects').some(
            (c) => c.url.searchParams.get('q') === 'abc',
          ),
        ).toBe(true),
      )
    } finally {
      off()
    }
  })

  it('leaves Ctrl, Shift and Cmd+Enter on a row to the browser', async () => {
    setup()
    viewport(1920)
    stubFetch()
    render(<CollectionList params={{ collection: 'projects' }} />)
    const link = await titleLink('Kitchen renovation')
    for (const mod of [{ ctrlKey: true }, { shiftKey: true }, { metaKey: true }]) {
      // fireEvent returns false when the handler called preventDefault.
      expect(fireEvent.keyDown(link, { key: 'Enter', ...mod })).toBe(true)
      expect(window.location.pathname).toBe('/admin/content/projects')
    }
  })

  it('reloads a filtered list after a publish, so the row leaves it', async () => {
    setup()
    viewport(1920)
    let published = false
    const calls = stubFetch({
      'GET /api/v1/collections/projects': ({ url }) => {
        if (url.searchParams.get('limit') === '5') return json(200, { items: [], total: null })
        const items = published ? rows.slice(1) : rows
        return json(200, { items, total: items.length })
      },
      'POST /api/v1/collections/projects/a/publish': () => {
        published = true
        return json(
          200,
          doc('a', {
            updatedAt: '2026-11-28T08:00:00Z',
            status: { en: 'published', vi: 'published' },
            sharedChanged: false,
            sharedChangedFields: [],
          }),
        )
      },
    })
    navigate('content/projects?status=unpublished&selected=a', { replace: true })
    render(<CollectionList params={{ collection: 'projects' }} />)
    await titleLink('Kitchen renovation')
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Publish VI' }))
    const table = screen.getByRole('table')
    await waitFor(() =>
      expect(within(table).queryByRole('link', { name: 'Kitchen renovation' })).toBeNull(),
    )
    const lists = reads(calls, '/api/v1/collections/projects').filter(
      (c) => c.url.searchParams.get('limit') !== '5',
    )
    expect(lists).toHaveLength(2)
    expect(lists[1]?.url.searchParams.get('status')).toBe('unpublished')
    expect(reads(calls, '/api/v1/collections/projects/counts')).toHaveLength(2)
  })

  it('updates the row from the document reloaded after a conflict', async () => {
    setup()
    viewport(1920)
    let readsOfA = 0
    stubFetch({
      'GET /api/v1/collections/projects/a': () => {
        readsOfA++
        return json(
          200,
          readsOfA === 1
            ? doc('a')
            : doc('a', {
                updatedAt: '2026-11-28T09:00:00Z',
                status: { en: 'published', vi: 'published' },
                sharedChanged: false,
                sharedChangedFields: [],
              }),
        )
      },
      'POST /api/v1/collections/projects/a/publish': () =>
        json(409, {
          error: { code: 'conflict', message: 'stale', details: { reason: 'stale_entry' } },
        }),
    })
    navigate('content/projects?selected=a', { replace: true })
    render(<CollectionList params={{ collection: 'projects' }} />)
    const link = await titleLink('Kitchen renovation')
    expect(stamps(rowOf(link))).toEqual(['ENPublished', 'VIChanged', 'ALLShared'])
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Publish VI' }))
    await waitFor(() => expect(stamps(rowOf(link))).toEqual(['ENPublished', 'VIPublished']))
  })
})

describe('focus after the panel changes', () => {
  it('Close puts focus on the selected row, not the page', async () => {
    setup()
    viewport(1920)
    stubFetch()
    render(<CollectionList params={{ collection: 'projects' }} />)
    const link = await titleLink('Kitchen renovation')
    click(link)
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Close quick view' }))
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get('selected')).toBe(null),
    )
    expect(document.activeElement).toBe(link)
  })

  it('Escape inside the panel closes it and keeps focus on the row', async () => {
    setup()
    viewport(1920)
    stubFetch()
    render(<CollectionList params={{ collection: 'projects' }} />)
    const link = await titleLink('Kitchen renovation')
    click(link)
    const open = await within(panel()).findByRole('link', { name: 'Open' })
    open.focus()
    fireEvent.keyDown(open, { key: 'Escape' })
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get('selected')).toBe(null),
    )
    expect(document.activeElement).toBe(link)
  })

  it('picking an entry from the shortlist moves focus to its row', async () => {
    setup()
    viewport(1920)
    stubFetch()
    render(<CollectionList params={{ collection: 'projects' }} />)
    const pick = await within(panel()).findByRole('link', { name: 'Bathroom refit' })
    pick.focus()
    fireEvent.click(pick, { button: 0 })
    const row = await titleLink('Bathroom refit')
    await waitFor(() => expect(document.activeElement).toBe(row))
  })

  it('Close in the review queue puts focus on the selected row', async () => {
    setup()
    viewport(1920)
    stubFetch()
    navigate('reviews', { replace: true })
    render(<ReviewQueue />)
    const link = await titleLink('Bathroom refit')
    click(link)
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Close quick view' }))
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get('selected')).toBe(null),
    )
    expect(document.activeElement).toBe(link)
  })

  it('drops a queue row once it is published from the panel', async () => {
    setup()
    viewport(1920)
    const published = doc('b', {
      reviewRequestedAt: null,
      reviewRequestedBy: null,
      status: { en: 'published' },
    })
    stubFetch({ 'POST /api/v1/collections/projects/b/publish': () => json(200, published) })
    navigate('reviews', { replace: true })
    render(<ReviewQueue />)
    click(await titleLink('Bathroom refit'))
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Publish EN' }))
    await waitFor(() => expect(screen.queryByRole('table')).toBeNull())
  })
})

describe('review queue quick view', () => {
  it('shows the request and Publish for the selected entry', async () => {
    setup()
    viewport(1920)
    stubFetch()
    navigate('reviews', { replace: true })
    render(<ReviewQueue />)
    const qv = panel()
    expect(within(qv).getByText(/Enter/)).toBeTruthy()
    click(await titleLink('Bathroom refit'))
    expect(window.location.pathname).toBe('/admin/reviews')
    await within(qv).findByRole('heading', { name: 'Bathroom refit', level: 2 })
    expect(within(qv).getByText('In review')).toBeTruthy()
    await waitFor(() => expect(qv.textContent).toMatch(/Sent by Sam/))
    expect(within(qv).getByRole('button', { name: 'Publish EN' })).toBeTruthy()
  })
})

describe('docked media detail', () => {
  it('moves focus to the new item when another one is chosen', async () => {
    signIn(['media.read', 'media.update', 'media.delete'])
    viewport(1920)
    stubFetch({
      'GET /api/v1/media': () => json(200, { items: [media('m1'), media('m2')], next: null }),
      'GET /api/v1/media/m1': () => json(200, { ...media('m1'), usage: [] }),
      'GET /api/v1/media/m2': () => json(200, { ...media('m2'), usage: [] }),
    })
    render(<MediaLibrary />)
    fireEvent.click((await screen.findByText('m1.webp')).closest('button') as HTMLElement)
    const first = await screen.findByRole('region', { name: 'm1.webp' })
    await waitFor(() => expect(first.contains(document.activeElement)).toBe(true))
    const second = screen.getAllByText('m2.webp')[0]?.closest('button') as HTMLElement
    second.focus()
    fireEvent.click(second)
    const region = await screen.findByRole('region', { name: 'm2.webp' })
    await waitFor(() => expect(region.contains(document.activeElement)).toBe(true))
  })
})

describe('quick view publish split button', () => {
  const states = (status: EntryDocument['status'], extra: Partial<EntryDocument> = {}) => {
    // The publish answer keeps the same states, so the panel can be used twice.
    const same = () =>
      json(200, doc('a', { status, sharedChanged: false, sharedChangedFields: [], ...extra }))
    return stubFetch({
      'GET /api/v1/collections/projects/a': same,
      'POST /api/v1/collections/projects/a/publish': same,
    })
  }
  const open = async () => {
    navigate('content/projects?selected=a', { replace: true })
    render(<CollectionList params={{ collection: 'projects' }} />)
    await within(panel()).findByRole('heading', { name: 'Kitchen renovation', level: 2 })
  }
  const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST')

  it('publishes every pending language with the main button, or one from the caret', async () => {
    setup()
    viewport(1920)
    const calls = states({ en: 'draft', vi: 'draft' })
    await open()
    const qv = panel()
    fireEvent.click(await within(qv).findByRole('button', { name: 'Publish EN + VI' }))
    await waitFor(() => expect(posts(calls)).toHaveLength(1))
    expect(posts(calls)[0]?.body).toEqual({
      locales: ['en', 'vi'],
      expectedUpdatedAt: '2026-11-27T10:41:00Z',
    })
    await waitFor(() =>
      expect(within(qv).getByRole('button', { name: 'Publish EN + VI' })).toBeTruthy(),
    )
    fireEvent.click(within(qv).getByLabelText('More publish options'))
    expect(within(qv).getByText('Publish which languages?')).toBeTruthy()
    expect(within(qv).getByRole('menuitem', { name: /Only EN/ })).toBeTruthy()
    fireEvent.click(within(qv).getByRole('menuitem', { name: /Only VI/ }))
    await waitFor(() => expect(posts(calls)).toHaveLength(2))
    expect(posts(calls)[1]?.body).toEqual({
      locales: ['vi'],
      expectedUpdatedAt: '2026-11-27T10:41:00Z',
    })
  })

  it('names the one pending language and has no caret', async () => {
    setup()
    viewport(1920)
    states({ en: 'published', vi: 'changed' })
    await open()
    expect(await within(panel()).findByRole('button', { name: 'Publish VI' })).toBeTruthy()
    expect(within(panel()).queryByLabelText('More publish options')).toBeNull()
  })

  it('never publishes an empty language', async () => {
    setup()
    viewport(1920)
    const calls = states({ en: 'draft' })
    await open()
    expect(within(panel()).queryByLabelText('More publish options')).toBeNull()
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Publish EN' }))
    await waitFor(() => expect(posts(calls)).toHaveLength(1))
    expect(posts(calls)[0]?.body).toMatchObject({ locales: ['en'] })
  })

  it('publishes the published languages when only shared fields changed', async () => {
    setup()
    viewport(1920)
    const calls = states({ en: 'published', vi: 'published' }, { sharedChanged: true })
    await open()
    expect(within(panel()).queryByLabelText('More publish options')).toBeNull()
    fireEvent.click(await within(panel()).findByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(posts(calls)).toHaveLength(1))
    expect(posts(calls)[0]?.body).toMatchObject({ locales: ['en', 'vi'] })
  })

  it('offers Submit for review instead without publish', async () => {
    setup(['projects.update'])
    viewport(1920)
    states({ en: 'draft', vi: 'draft' })
    await open()
    expect(await within(panel()).findByRole('button', { name: 'Submit for review' })).toBeTruthy()
    expect(within(panel()).queryByLabelText('More publish options')).toBeNull()
  })
})

describe('quick view on a single-language site', () => {
  const oneLanguage = (perms = ['*']) => {
    setup(perms)
    bootstrap.value = {
      ...(bootstrap.value as NonNullable<typeof bootstrap.value>),
      locales: { default: 'en', available: ['en'], homePaths: { en: '/' } },
    }
    viewport(1920)
  }
  const states = (status: EntryDocument['status']) => {
    const same = () =>
      json(
        200,
        doc('a', {
          status,
          locales: { en: { title: 'Kitchen renovation', slug: 'kitchen-renovation' } },
          localeDates: { en: { publishedAt: null, draftUpdatedAt: '2026-11-27T10:41:00Z' } },
          sharedChanged: false,
          sharedChangedFields: [],
        }),
      )
    return stubFetch({
      'GET /api/v1/collections/projects/a': same,
      'POST /api/v1/collections/projects/a/publish': same,
    })
  }
  const open = async () => {
    navigate('content/projects?selected=a', { replace: true })
    render(<CollectionList params={{ collection: 'projects' }} />)
    await within(panel()).findByRole('heading', { name: 'Kitchen renovation', level: 2 })
  }
  const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST')

  it('publishes a draft with a plain Publish button and no caret', async () => {
    oneLanguage()
    const calls = states({ en: 'draft' })
    await open()
    const button = await within(panel()).findByRole('button', { name: 'Publish' })
    expect(within(panel()).queryByLabelText('More publish options')).toBeNull()
    expect(within(panel()).queryByRole('button', { name: /Publish options/ })).toBeNull()
    fireEvent.click(button)
    await waitFor(() => expect(posts(calls)).toHaveLength(1))
    expect(posts(calls)[0]?.url.pathname).toBe('/api/v1/collections/projects/a/publish')
    expect(posts(calls)[0]?.body).toEqual({
      locales: ['en'],
      expectedUpdatedAt: '2026-11-27T10:41:00Z',
    })
  })

  it('also says plain Publish for a changed language, without a caret', async () => {
    oneLanguage()
    states({ en: 'changed' })
    await open()
    expect(await within(panel()).findByRole('button', { name: 'Publish' })).toBeTruthy()
    expect(within(panel()).queryByLabelText('More publish options')).toBeNull()
  })

  it('shows one ALL status line and no EN marker', async () => {
    oneLanguage()
    states({ en: 'draft' })
    await open()
    const status = within(panel()).getByRole('heading', { name: 'Status' })
      .parentElement as HTMLElement
    expect(stamps(status)).toEqual(['ALLDraft'])
    expect(status.textContent).not.toContain('EN')
  })

  it('offers Submit for review without publish, with no caret', async () => {
    oneLanguage(['projects.update'])
    states({ en: 'draft' })
    await open()
    expect(await within(panel()).findByRole('button', { name: 'Submit for review' })).toBeTruthy()
    expect(within(panel()).queryByRole('button', { name: 'Publish' })).toBeNull()
    expect(within(panel()).queryByLabelText('More publish options')).toBeNull()
  })
})
