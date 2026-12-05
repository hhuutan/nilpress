import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/app'
import { ApiFailure } from '../src/lib/api'
import { setLocale } from '../src/lib/i18n'
import { beforeNavigate, navigate } from '../src/lib/router'
import { abandon, bootstrap, expired, hold, me, schema } from '../src/lib/session'
import { CacheBanner } from '../src/shell/CacheBanner'
import { SessionDialog } from '../src/shell/SessionDialog'
import { formCounts, refreshReviewCount, reviewCount } from '../src/shell/store'
import { collection, json, saltReply, signIn } from './fixtures'
import { quietDashboard } from './fixtures/dashboard'

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(async () => {
  fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/v1/forms/quote/counts')) return json(200, { new: 3, done: 9 })
    if (url.startsWith('/api/v1/admin/dashboard')) {
      return json(200, { ...quietDashboard, reviews: { total: 2, items: [] } })
    }
    return json(404, { error: { code: 'not_found', message: 'x' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  await setLocale('en')
  navigate('', { replace: true })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  me.value = null
  schema.value = null
  bootstrap.value = null
  reviewCount.value = null
  formCounts.value = {}
  expired.value = false
})

const nav = () => screen.getByRole('navigation', { name: 'Main' })
const inNav = (text: string | RegExp) => within(nav()).queryByRole('link', { name: text })

const order = () =>
  Array.from(nav().querySelectorAll('.nav__label, .nav__rule, a')).map((el) =>
    el.classList.contains('nav__rule')
      ? '---'
      : (el.textContent ?? '').replace(/\d+$|single$/, '').trim(),
  )

describe('Nav order', () => {
  it('puts Review queue under Dashboard and Media last in Content for an owner', async () => {
    signIn(['*'], {
      collections: [collection('projects'), collection('home', { singleton: true })],
    })
    render(<App />)
    const o = order()
    expect(o.slice(0, 3)).toEqual(['Dashboard', 'Review queue', 'Content'])
    const content = o.indexOf('Content')
    expect(o.slice(content + 1, o.indexOf('Forms'))).toEqual([
      o[content + 1],
      o[content + 2],
      '---',
      'Media',
    ])
    expect(o.filter((x) => x === 'Media')).toHaveLength(1)
    expect(o.filter((x) => x === 'Review queue')).toHaveLength(1)
    expect(o.indexOf('Forms')).toBeGreaterThan(o.indexOf('Media'))
  })

  it('omits Review queue for an editor who cannot publish, Media still last in Content', async () => {
    signIn(['media.read', 'projects.update'], undefined, 'editor')
    render(<App />)
    expect(order().slice(0, 5)).toEqual(['Dashboard', 'Content', 'Projects', '---', 'Media'])
    expect(order()).not.toContain('Review queue')
  })

  it('shows Content with only Media, no divider, for a media-only viewer', async () => {
    signIn(['media.read'], undefined, 'viewer')
    render(<App />)
    expect(order().slice(0, 3)).toEqual(['Dashboard', 'Content', 'Media'])
    expect(order()[3]).toBe('Forms')
  })

  it('draws no divider when Media is hidden', async () => {
    signIn(['projects.update'])
    render(<App />)
    expect(order().slice(0, 3)).toEqual(['Dashboard', 'Content', 'Projects'])
    expect(order()[3]).toBe('Forms')
  })
})

describe('Nav', () => {
  it('shows every group to an owner, and never Plugins or Backups', async () => {
    signIn(['*'], {
      collections: [
        collection('projects'),
        collection('home', { singleton: true }),
        collection('theme', { singleton: true, builtin: 'theme' }),
      ],
    })
    render(<App />)
    for (const name of [
      'Dashboard',
      'Projects',
      /Homepage|Home/,
      /Quote requests/,
      'Media',
      /Review queue/,
      'Site settings',
      'Theme options',
      'Redirects',
      'Users',
      'Roles',
      'Audit log',
    ]) {
      expect(inNav(name), String(name)).not.toBeNull()
    }
    expect(nav().textContent).toContain('single')
    expect(screen.queryByText(/Plugins|Backups/)).toBeNull()
    expect(screen.getByRole('link', { name: /View site/ }).getAttribute('href')).toBe('/')
  })

  it('gives a viewer Media but no admin, settings or review entries', async () => {
    signIn(['media.read', 'projects.update'], undefined, 'viewer')
    render(<App />)
    expect(inNav('Media')).not.toBeNull()
    expect(inNav('Projects')).not.toBeNull()
    for (const name of ['Users', 'Roles', 'Audit log', 'Site settings', /Review queue/]) {
      expect(inNav(name), String(name)).toBeNull()
    }
  })

  it('lists content only when the caller holds update or publish (R10)', async () => {
    signIn(['projects.read', 'home.publish'])
    render(<App />)
    expect(inNav('Projects')).toBeNull()
    expect(inNav(/^Home/)).not.toBeNull()
  })

  it('shows Theme options only when the schema has theme', async () => {
    signIn(['*'])
    const { unmount } = render(<App />)
    expect(inNav('Theme options')).toBeNull()
    unmount()
    signIn(['*'], {
      collections: [collection('theme', { singleton: true, builtin: 'theme' })],
    })
    render(<App />)
    expect(inNav('Theme options')).not.toBeNull()
  })

  it('shows the Forms count from /counts and the Review count from the dashboard', async () => {
    signIn(['*'])
    render(<App />)
    await waitFor(() => expect(inNav(/Quote requests/)?.textContent).toContain('3'))
    await waitFor(() => expect(inNav(/Review queue/)?.textContent).toContain('2'))
    fetchMock.mockImplementation(async () => json(200, { reviews: { total: 5, items: [] } }))
    await refreshReviewCount()
    await waitFor(() => expect(inNav(/Review queue/)?.textContent).toContain('5'))
  })

  it('links the review queue to /admin/reviews', async () => {
    signIn(['*'])
    render(<App />)
    expect(inNav(/Review queue/)?.getAttribute('href')).toBe('/admin/reviews')
    navigate('reviews')
    cleanup()
    render(<App />)
    expect(screen.getByRole('heading', { level: 1, name: 'Review queue' })).toBeTruthy()
  })

  it('marks the current screen', async () => {
    signIn(['*'])
    navigate('media')
    render(<App />)
    expect(inNav('Media')?.getAttribute('aria-current')).toBe('page')
    expect(inNav('Dashboard')?.getAttribute('aria-current')).toBeNull()
  })

  it('opens and closes the phone drawer', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
    signIn(['*'])
    const { container } = render(<App />)
    expect(container.querySelector('.app--nav-open')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    expect(container.querySelector('.app--nav-open')).not.toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(container.querySelector('.app--nav-open')).toBeNull())
  })
})

describe('routes', () => {
  it('renders Forbidden for /admin/users as an editor', async () => {
    signIn(['projects.update', 'media.read'], undefined, 'editor')
    navigate('users')
    render(<App />)
    expect(screen.getByRole('heading', { name: 'You don’t have access to Users' })).toBeTruthy()
    expect(screen.getByText(/“Manage users” permission/).textContent).toContain('(Editor)')
  })

  it('renders Forbidden for content the caller cannot update', async () => {
    signIn(['projects.read'])
    navigate('content/projects')
    render(<App />)
    expect(screen.getByRole('heading', { name: /don’t have access to Projects/ })).toBeTruthy()
  })

  it('shows the dashboard at /admin/', async () => {
    signIn(['*'])
    render(<App />)
    expect(screen.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeTruthy()
  })

  it('sends a signed-out visitor to the login route', async () => {
    navigate('media')
    render(<App />)
    await waitFor(() => expect(window.location.pathname).toBe('/admin/login'))
  })
})

describe('Sign out', () => {
  const signOutButton = () => screen.getByRole('menuitem', { name: 'Sign out' })

  it('asks before dropping unsaved changes and stops when the user declines', async () => {
    signIn(['*'])
    const off = beforeNavigate(() => false)
    render(<App />)
    fireEvent.click(signOutButton())
    await new Promise((r) => setTimeout(r, 20))
    off()
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/auth/logout'))).toBe(false)
    expect(me.value).not.toBeNull()
  })

  it('signs out once the guard allows leaving', async () => {
    signIn(['*'])
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes('/auth/logout') ? json(200, {}) : json(404, { error: { code: 'x' } }),
    )
    const guard = vi.fn(() => true)
    const off = beforeNavigate(guard)
    render(<App />)
    fireEvent.click(signOutButton())
    await waitFor(() => expect(window.location.pathname).toBe('/admin/login'))
    off()
    expect(guard).toHaveBeenCalled()
    expect(me.value).toBeNull()
  })
})

describe('CacheBanner', () => {
  it('explains short-TTL caching', () => {
    signIn(['*'], { cache: { mode: 'short-ttl', lastFailure: null } })
    render(<CacheBanner />)
    expect(screen.getByRole('status').textContent).toContain('may take up to 60 seconds')
  })

  it('names a failed purge with its date', () => {
    signIn(['*'], {
      cache: { mode: 'purge', lastFailure: { at: '2026-11-03T09:30:00Z', status: 403 } },
    })
    render(<CacheBanner />)
    const text = screen.getByRole('status').textContent ?? ''
    expect(text).toContain('Nov 2026')
    expect(text).toContain('403')
  })

  it('shows nothing when purging works', () => {
    signIn(['*'])
    const { container } = render(<CacheBanner />)
    expect(container.textContent).toBe('')
  })
})

describe('SessionDialog', () => {
  it('keeps what was typed on the screen through expiry, sign-in and resume', async () => {
    signIn(['*'])
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/salt') return saltReply()
      if (url === '/api/v1/auth/login') return json(200, { user: {}, permissions: [] })
      return json(404, { error: { code: 'not_found', message: 'x' } })
    })
    render(
      <>
        <input aria-label="Title" />
        <SessionDialog />
      </>,
    )
    const title = screen.getByLabelText('Title') as HTMLInputElement
    fireEvent.input(title, { target: { value: 'Half-written headline' } })

    const held = hold(new ApiFailure(401, 'unauthorized', 'x'))
    const dialog = await screen.findByRole('dialog', { name: 'Sign in again' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('linh@example.test')
    fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    await held
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(title.value).toBe('Half-written headline')
    expect(fetchMock.mock.calls.some((c) => c[0] === '/api/v1/auth/login')).toBe(true)
  })

  it('cancel abandons the held calls', async () => {
    signIn(['*'])
    render(<SessionDialog />)
    const failure = new ApiFailure(401, 'unauthorized', 'x')
    const held = hold(failure)
    const caught = held.catch((e) => e)
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(await caught).toBe(failure)
    expect(screen.queryByRole('dialog')).toBeNull()
    abandon()
  })

  it('says so when the password is wrong', async () => {
    signIn(['*'])
    fetchMock.mockImplementation(async () =>
      json(401, { error: { code: 'invalid_credentials', message: 'x' } }),
    )
    render(<SessionDialog />)
    void hold(new ApiFailure(401, 'unauthorized', 'x')).catch(() => undefined)
    fireEvent.input(await screen.findByLabelText('Password'), { target: { value: 'nope' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(
      await screen.findByText('That email and password don’t match. Check both and try again.'),
    ).toBeTruthy()
    abandon()
  })
})
