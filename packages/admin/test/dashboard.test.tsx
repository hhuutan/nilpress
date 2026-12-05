import type { AdminDashboard } from '@nilpress/core/shared'
import { cleanup, render, screen, waitFor } from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Dashboard } from '../src/content/Dashboard'
import { setLocale } from '../src/lib/i18n'
import { bootstrap, me, schema } from '../src/lib/session'
import { collection, json, signIn } from './fixtures'
import { editorDashboard, entry, ownerDashboard, quietDashboard } from './fixtures/dashboard'

let fetchMock: ReturnType<typeof vi.fn>

function serve(dashboard: AdminDashboard) {
  fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/v1/admin/dashboard')) return json(200, dashboard)
    if (url.startsWith('/api/v1/admin/people')) {
      return json(200, { items: [{ id: 'u2', name: 'Sam' }] })
    }
    return json(404, { error: { code: 'not_found', message: 'x' } })
  })
  vi.stubGlobal('fetch', fetchMock)
}

const headings = () =>
  screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent?.trim())

beforeEach(async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
  await setLocale('en')
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  me.value = null
  schema.value = null
  bootstrap.value = null
})

describe('Dashboard', () => {
  it('shows five blocks to an owner, in the designed order', async () => {
    signIn(['*'], { collections: [collection('projects', { localized: true })] })
    serve(ownerDashboard)
    render(<Dashboard />)
    await screen.findByRole('heading', { name: 'Your site' })
    expect(headings().map((h) => h?.replace(/\d+$/, '').trim())).toEqual([
      'New quote requests',
      'Waiting for your review',
      'Changes not live yet',
      'Recently edited',
      'Your site',
    ])
    expect(await screen.findByText(/sent by Sam/)).toBeTruthy()
  })

  it('marks the wide "Changes not live" block and the site strip, with the strip last in the DOM', async () => {
    signIn(['*'], { collections: [collection('projects', { localized: true })] })
    serve(ownerDashboard)
    const { container } = render(<Dashboard />)
    await screen.findByRole('heading', { name: 'Your site' })
    const panels = [...container.querySelectorAll('.dash .panel')]
    expect(panels.map((p) => p.getAttribute('aria-labelledby'))).toEqual([
      'd-form-quote',
      'd-review',
      'd-drafts',
      'd-recent',
      'd-site',
    ])
    expect(container.querySelector('#d-drafts')?.closest('.panel')?.classList).toContain(
      'dash__wide',
    )
    expect(panels[panels.length - 1]?.classList).toContain('dash__site')
  })

  it('offers Upload photos and a New menu of the collections the caller can create in', async () => {
    signIn(['media.upload', 'projects.create', 'projects.update'], {
      collections: [
        collection('projects', { localized: true }),
        collection('services', { localized: true }),
      ],
    })
    serve(quietDashboard)
    render(<Dashboard />)
    await screen.findByRole('heading', { name: 'Your site' })
    expect(screen.getByRole('link', { name: 'Upload photos' }).getAttribute('href')).toBe(
      '/admin/media',
    )
    const items = screen.getAllByRole('menuitem').map((a) => a.getAttribute('href'))
    expect(items).toEqual(['/admin/content/projects/new'])
  })

  it('shows an editor without publish "Sent for review" and "Your changes not live yet"', async () => {
    signIn(['projects.update'], { collections: [collection('projects', { localized: true })] })
    serve(editorDashboard)
    render(<Dashboard />)
    await screen.findByRole('heading', { name: 'Your site' })
    const names = headings().map((h) => h?.replace(/\d+$/, '').trim())
    expect(names).toContain('Sent for review')
    expect(names).toContain('Your changes not live yet')
    expect(names).not.toContain('Waiting for your review')
    expect(names).not.toContain('Changes not live yet')
  })

  it('shows "Sent for review" to a reviewer who also has pending requests of their own', async () => {
    signIn(['*'], { collections: [collection('projects', { localized: true })] })
    serve({ ...ownerDashboard, sentForReview: editorDashboard.sentForReview })
    render(<Dashboard />)
    await screen.findByRole('heading', { name: 'Your site' })
    const names = headings().map((h) => h?.replace(/\d+$/, '').trim())
    expect(names).toContain('Waiting for your review')
    expect(names).toContain('Sent for review')
  })

  it('hides "Sent for review" from a reviewer with nothing sent', async () => {
    signIn(['*'], { collections: [collection('projects', { localized: true })] })
    serve({ ...ownerDashboard, sentForReview: { items: [] } })
    render(<Dashboard />)
    await screen.findByRole('heading', { name: 'Your site' })
    expect(headings().map((h) => h?.replace(/\d+$/, '').trim())).not.toContain('Sent for review')
  })

  it('shows only "Your site" when every block is null', async () => {
    signIn(['projects.update'])
    serve(quietDashboard)
    render(<Dashboard />)
    await screen.findByRole('heading', { name: 'Your site' })
    expect(headings()).toEqual(['Your site'])
  })

  it('says plainly when a block is clear', async () => {
    signIn(['*'])
    serve({
      ...ownerDashboard,
      submissions: [{ form: 'quote', initialStatus: 'new', total: 0, items: [] }],
      reviews: { total: 0, items: [] },
      notLive: { items: [] },
    })
    render(<Dashboard />)
    await screen.findByText(/No new requests/)
    expect(screen.getByText('Nothing to review.')).toBeTruthy()
    expect(screen.getByText('Everything you edited is live.')).toBeTruthy()
  })

  it('renders a submission phone as a tel: link', async () => {
    signIn(['*'])
    serve(ownerDashboard)
    render(<Dashboard />)
    const call = await screen.findByRole('link', { name: 'Call' })
    expect(call.getAttribute('href')).toBe('tel:+84912345678')
    expect(screen.getAllByRole('link', { name: 'Call' })).toHaveLength(1)
    expect(screen.getByText(/3 photos/)).toBeTruthy()
  })

  it('links each home path under Your site', async () => {
    signIn(['*'])
    bootstrap.value = {
      site: { name: 'Riverside', url: 'https://riverside.example' },
      locales: { default: 'en', available: ['en', 'vi'], homePaths: { en: '/', vi: '/vi' } },
      auth: { turnstile: 'off', turnstileSiteKey: null, passkeys: false },
      adminLocales: ['en', 'vi'],
    }
    serve(quietDashboard)
    render(<Dashboard />)
    await waitFor(() => screen.getByRole('link', { name: /riverside\.example/ }))
    expect(screen.getByRole('link', { name: /riverside\.example/ }).getAttribute('href')).toBe(
      `${location.origin}/`,
    )
    expect(
      screen.getByRole('link', { name: /Tiếng Việt version \(\/vi\)/ }).getAttribute('href'),
    ).toBe(`${location.origin}/vi`)
  })

  it('marks a shared-only change on a dashboard row', async () => {
    signIn(['*'], { collections: [collection('projects', { localized: true })] })
    serve({
      ...ownerDashboard,
      notLive: { items: [entry('n1', { title: 'Colors only', sharedChanged: true })] },
    })
    render(<Dashboard />)
    const link = await screen.findByRole('link', { name: 'Colors only' })
    const row = link.closest('li, tr, article, div') as HTMLElement
    expect(row.textContent).toContain('ALLShared')
  })

  it('shows one ALL marker on a dashboard row of a collection without localized fields', async () => {
    signIn(['*'], { collections: [collection('projects', { localized: false })] })
    serve({
      ...ownerDashboard,
      notLive: {
        items: [
          entry('n1', { title: 'Live options', status: { en: 'published' } }),
          entry('n2', {
            title: 'Edited options',
            status: { en: 'published' },
            sharedChanged: true,
          }),
        ],
      },
    })
    render(<Dashboard />)
    const text = async (name: string) =>
      (await screen.findByRole('link', { name })).closest('li, tr, article, div')?.textContent
    expect(await text('Live options')).toContain('ALLPublished')
    expect(await text('Live options')).not.toContain('EN')
    const edited = await text('Edited options')
    expect(edited).toContain('ALLShared')
    expect(edited).not.toContain('EN')
  })

  it('shows one ALL marker on a dashboard row of a single-language site', async () => {
    signIn(['*'], { collections: [collection('projects', { localized: true })] })
    bootstrap.value = {
      ...(bootstrap.value as NonNullable<typeof bootstrap.value>),
      locales: { default: 'en', available: ['en'], homePaths: { en: '/' } },
    }
    serve({
      ...ownerDashboard,
      notLive: { items: [entry('n1', { title: 'Live options', status: { en: 'draft' } })] },
    })
    render(<Dashboard />)
    const text = (await screen.findByRole('link', { name: 'Live options' })).closest(
      'li, tr, article, div',
    )?.textContent
    expect(text).toContain('ALLDraft')
    expect(text).not.toContain('EN')
  })

  it('does not claim "all clear" when core left collections out', async () => {
    signIn(['*'])
    serve({
      ...ownerDashboard,
      reviews: { total: 0, items: [] },
      notLive: { items: [] },
      recent: { items: [] },
      truncated: true,
    })
    render(<Dashboard />)
    await screen.findByText(/left out/)
    expect(screen.queryByText('Nothing to review.')).toBeNull()
    expect(screen.queryByText('Everything you edited is live.')).toBeNull()
    expect(screen.queryByText('Nothing edited yet.')).toBeNull()
  })

  it('decides "you" by user id, so a colleague named "you" is still attributed by name', async () => {
    signIn(['*'])
    serve({
      ...ownerDashboard,
      notLive: {
        items: [
          entry('x1', { title: 'Mine', updatedBy: 'u1' }),
          entry('x2', { title: 'Theirs', updatedBy: 'u2' }),
        ],
      },
    })
    fetchMock.mockImplementation(async (url: string) =>
      url.startsWith('/api/v1/admin/dashboard')
        ? json(200, {
            ...ownerDashboard,
            notLive: {
              items: [entry('x1', { updatedBy: 'u1' }), entry('x2', { updatedBy: 'u2' })],
            },
          })
        : json(200, { items: [{ id: 'u2', name: 'Sam' }] }),
    )
    render(<Dashboard />)
    await screen.findByText(/edited by you/)
    await screen.findByText(/edited by Sam/)
    expect(screen.getAllByText(/edited by you/)).toHaveLength(1)
  })
})
