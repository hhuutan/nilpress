import type { EntrySummary } from '@nilpress/core/shared'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CollectionList } from '../src/content/CollectionList'
import { ReviewQueue } from '../src/content/ReviewQueue'
import { setLocale } from '../src/lib/i18n'
import { navigate } from '../src/lib/router'
import { bootstrap, me, schema } from '../src/lib/session'
import { collection, json, signIn } from './fixtures'
import { entry } from './fixtures/dashboard'
import { categoryViews, listPage } from './fixtures/list'

let fetchMock: ReturnType<typeof vi.fn>
const urls = () => fetchMock.mock.calls.map((c) => c[0] as string)

function serve(page: { items: EntrySummary[]; total: number } = listPage) {
  fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/v1/collections/projects')) return json(200, page)
    if (url.startsWith('/api/v1/collections/categories')) return json(200, categoryViews)
    if (url.startsWith('/api/v1/reviews')) return json(200, { items: page.items })
    if (url.startsWith('/api/v1/admin/people')) {
      return json(200, {
        items: [
          { id: 'u1', name: 'Linh' },
          { id: 'u2', name: 'Sam' },
        ],
      })
    }
    return json(404, { error: { code: 'not_found', message: 'x' } })
  })
  vi.stubGlobal('fetch', fetchMock)
}

const projects = collection('projects', {
  localized: true,
  fields: [
    {
      name: 'category',
      kind: 'relation',
      label: 'Category',
      help: null,
      required: false,
      localized: false,
      constraints: {},
      to: 'categories',
    },
  ],
})

function setup(extra: Parameters<typeof collection>[1] = {}, perms = ['*']) {
  signIn(perms, {
    collections: [{ ...projects, ...extra }, collection('categories', { titleField: 'name' })],
  })
  bootstrap.value = {
    site: { name: 'Riverside', url: 'https://riverside.example' },
    locales: { default: 'en', available: ['en', 'vi'], homePaths: { en: '/', vi: '/vi' } },
    auth: { turnstile: 'off', turnstileSiteKey: null, passkeys: false },
    adminLocales: ['en', 'vi'],
  }
}

beforeEach(async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
  await setLocale('en')
  // The list keeps its filters in the URL: start each test without any.
  navigate('content/projects', { replace: true })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  me.value = null
  schema.value = null
  bootstrap.value = null
})

const stamps = (row: HTMLElement) =>
  [...row.querySelectorAll('.st')].map((s) => s.textContent?.replace(/\s+/g, ' '))

describe('CollectionList', () => {
  it('shows each language as code and word, and Empty without a row', async () => {
    setup()
    serve()
    render(<CollectionList params={{ collection: 'projects' }} />)
    const kitchen = (await screen.findByRole('link', { name: 'Kitchen renovation' })).closest(
      'tr',
    ) as HTMLElement
    expect(stamps(kitchen)).toEqual(['ENPublished', 'VIChanged'])
    const bathroom = screen
      .getByRole('link', { name: 'Bathroom refit' })
      .closest('tr') as HTMLElement
    expect(stamps(bathroom)).toEqual(['ENDraft', 'VIEmpty'])
    expect(bathroom.textContent).toContain('In review')
    expect(bathroom.textContent).toContain('bathroom-refit')
    await waitFor(() => expect(bathroom.textContent).toContain('Linh'))
    expect(screen.getByText('1–2 of 24')).toBeTruthy()
  })

  it('marks a shared-only change with ALL Shared next to the language markers', async () => {
    setup()
    serve({
      items: [entry('s1', { title: 'Shared only', sharedChanged: true })],
      total: 1,
    })
    render(<CollectionList params={{ collection: 'projects' }} />)
    const row = (await screen.findByRole('link', { name: 'Shared only' })).closest(
      'tr',
    ) as HTMLElement
    expect(stamps(row)).toEqual(['ENPublished', 'VIPublished', 'ALLShared'])
  })

  it('shows one ALL marker, never a language, for a collection without localized fields', async () => {
    setup({ localized: false })
    serve({
      items: [
        entry('a1', { title: 'Live options', status: { en: 'published' } }),
        entry('a2', { title: 'Draft options', status: { en: 'draft' } }),
        entry('a3', { title: 'Edited options', status: { en: 'published' }, sharedChanged: true }),
        entry('a4', { title: 'Changed options', status: { en: 'changed' } }),
      ],
      total: 4,
    })
    render(<CollectionList params={{ collection: 'projects' }} />)
    const row = async (name: string) =>
      (await screen.findByRole('link', { name })).closest('tr') as HTMLElement
    expect(stamps(await row('Live options'))).toEqual(['ALLPublished'])
    expect(stamps(await row('Draft options'))).toEqual(['ALLDraft'])
    expect(stamps(await row('Edited options'))).toEqual(['ALLShared'])
    expect(stamps(await row('Changed options'))).toEqual(['ALLShared'])
  })

  it('shows one ALL marker for a localized collection on a single-language site', async () => {
    setup()
    bootstrap.value = {
      ...(bootstrap.value as NonNullable<typeof bootstrap.value>),
      locales: { default: 'en', available: ['en'], homePaths: { en: '/' } },
    }
    serve({
      items: [
        entry('a1', { title: 'Live', status: { en: 'published' } }),
        entry('a2', { title: 'Draft', status: { en: 'draft' } }),
        entry('a3', { title: 'Changed', status: { en: 'changed' } }),
      ],
      total: 3,
    })
    render(<CollectionList params={{ collection: 'projects' }} />)
    const row = async (name: string) =>
      (await screen.findByRole('link', { name })).closest('tr') as HTMLElement
    expect(stamps(await row('Live'))).toEqual(['ALLPublished'])
    expect(stamps(await row('Draft'))).toEqual(['ALLDraft'])
    expect(stamps(await row('Changed'))).toEqual(['ALLShared'])
    expect((await row('Live')).textContent).not.toContain('EN')
  })

  it('asks for the drafts of every language and names relation titles in one request', async () => {
    setup()
    serve()
    render(<CollectionList params={{ collection: 'projects' }} />)
    await screen.findByText('Kitchens')
    expect(screen.getByText('Bathrooms')).toBeTruthy()
    const lists = urls().filter((u) => u.startsWith('/api/v1/collections/projects'))
    expect(lists).toHaveLength(1)
    expect(lists[0]).toContain('version=draft')
    expect(lists[0]).toContain('locale=*')
    const titles = urls().filter((u) => u.startsWith('/api/v1/collections/categories'))
    expect(titles).toHaveLength(1)
    expect(titles[0]).toContain('ids=cat1%2Ccat2')
  })

  it('combines Language and Status in one request', async () => {
    setup()
    serve()
    render(<CollectionList params={{ collection: 'projects' }} />)
    await screen.findByRole('link', { name: 'Kitchen renovation' })
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'vi' } })
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'unpublished' } })
    await waitFor(() =>
      expect(urls().some((u) => u.includes('locale=*&hasLocale=vi&status=unpublished'))).toBe(true),
    )
  })

  it('has no search box when the collection is not searchable', async () => {
    setup({ searchable: false })
    serve()
    render(<CollectionList params={{ collection: 'projects' }} />)
    await screen.findByRole('link', { name: 'Kitchen renovation' })
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('searches, sorts and shows New only with create', async () => {
    setup({}, ['projects.update'])
    serve()
    render(<CollectionList params={{ collection: 'projects' }} />)
    await screen.findByRole('link', { name: 'Kitchen renovation' })
    expect(screen.queryByRole('link', { name: 'New' })).toBeNull()
    expect(screen.getByRole('searchbox')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: '-created_at' } })
    await waitFor(() => expect(urls().some((u) => u.includes('sort=-created_at'))).toBe(true))
  })

  it('shows the empty state with New when there are no entries', async () => {
    setup()
    serve({ items: [], total: 0 })
    render(<CollectionList params={{ collection: 'projects' }} />)
    await screen.findByRole('heading', { name: 'No projects yet' })
    expect(screen.getAllByRole('link', { name: 'New' }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('pages with Next', async () => {
    setup()
    serve()
    render(<CollectionList params={{ collection: 'projects' }} />)
    await screen.findByRole('link', { name: 'Kitchen renovation' })
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    await waitFor(() => expect(urls().some((u) => u.includes('offset=20'))).toBe(true))
  })
})

describe('ReviewQueue', () => {
  it('lists requests with who sent them', async () => {
    setup()
    serve({
      items: [
        entry('r1', {
          title: 'Bathroom refit',
          status: { en: 'draft' },
          reviewRequestedAt: new Date().toISOString(),
          reviewRequestedBy: 'u2',
        }),
      ],
      total: 1,
    })
    render(<ReviewQueue />)
    const row = (await screen.findByRole('link', { name: 'Bathroom refit' })).closest(
      'tr',
    ) as HTMLElement
    await waitFor(() => expect(row.textContent).toContain('Sam'))
    expect(stamps(row)).toEqual(['ENDraft', 'VIEmpty'])
  })

  it('says plainly when nothing waits', async () => {
    setup()
    serve({ items: [], total: 0 })
    render(<ReviewQueue />)
    await screen.findByText('Nothing to review.')
  })
})
