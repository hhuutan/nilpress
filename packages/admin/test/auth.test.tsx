import { deriveClientKey } from '@nilpress/core/shared'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountPage } from '../src/auth/AccountPage'
import { LoginPage } from '../src/auth/LoginPage'
import { setLocale } from '../src/lib/i18n'
import { navigate } from '../src/lib/router'
import { bootstrap, expired, me, passwordSalt, schema } from '../src/lib/session'
import { loadTurnstile } from '../src/lib/turnstile'
import { Toast } from '../src/ui/Toast'
import { json, SALT, saltReply, signIn, watchRequests } from './fixtures'

const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
const bad = { error: { code: 'invalid_credentials', message: 'x' } }

let fetchMock: ReturnType<typeof vi.fn>
/** Resolves once the request has reached the stub (see `watchRequests`). */
let arrived: ReturnType<typeof watchRequests>['arrived']
let loadedBootstrap: unknown
let loadedSchema: unknown

function auth(over: Record<string, unknown> = {}) {
  bootstrap.value = {
    site: { name: 'Riverside Renovations', url: 'https://riverside.example' },
    locales: { default: 'en', available: ['en'], homePaths: { en: '/' } },
    auth: { turnstile: 'off', turnstileSiteKey: null, passkeys: false, ...over },
    adminLocales: ['en', 'vi'],
  } as never
}

beforeEach(async () => {
  signIn(['*'])
  loadedBootstrap = bootstrap.value
  loadedSchema = schema.value
  me.value = null
  schema.value = null
  auth()
  fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/v1/admin/bootstrap') return json(200, loadedBootstrap)
    if (url === '/api/v1/admin/schema') return json(200, loadedSchema)
    if (url === '/api/v1/auth/salt') return saltReply()
    return json(404, { error: { code: 'not_found', message: 'x' } })
  })
  const watched = watchRequests(fetchMock)
  vi.stubGlobal('fetch', watched.fetch)
  arrived = watched.arrived
  await setLocale('en')
  window.history.replaceState(null, '', '/admin/login')
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  for (const s of document.querySelectorAll('script')) s.remove()
  Reflect.deleteProperty(window, 'turnstile')
  me.value = null
  schema.value = null
  bootstrap.value = null
  expired.value = false
  navigate('', { replace: true })
})

const loginCalls = () =>
  fetchMock.mock.calls
    .filter((c) => c[0] === '/api/v1/auth/login')
    .map((c) => JSON.parse((c[1] as RequestInit).body as string))

function fill(email = 'linh@example.test', password = 'hunter2hunter2') {
  fireEvent.input(screen.getByLabelText('Email'), { target: { value: email } })
  fireEvent.input(screen.getByLabelText('Password'), { target: { value: password } })
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
}

describe('LoginPage', () => {
  it('signs in with a derived key and never sends the password', async () => {
    const pw = 'hunter2hunter2'
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/salt') return saltReply()
      if (url === '/api/v1/auth/login') return json(200, { user: {}, permissions: [] })
      if (url === '/api/v1/admin/bootstrap') return json(200, loadedBootstrap)
      return json(200, loadedSchema)
    })
    render(<LoginPage />)
    fill('linh@example.test', pw)
    await arrived('POST', '/api/v1/auth/login')
    expect(loginCalls()).toHaveLength(1)
    const urls = fetchMock.mock.calls.map((c) => c[0] as string)
    expect(urls.filter((u) => u.startsWith('/api/v1/auth/'))).toEqual([
      '/api/v1/auth/salt',
      '/api/v1/auth/login',
    ])
    expect(loginCalls()[0]).toEqual({
      email: 'linh@example.test',
      key: await deriveClientKey(pw, SALT),
    })
    for (const c of fetchMock.mock.calls) {
      expect(String((c[1] as RequestInit | undefined)?.body ?? '')).not.toContain(pw)
    }
  })

  it('shows the reset message for a pre-release password', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/v1/auth/salt'
        ? saltReply()
        : json(401, { error: { code: 'password_reset_required', message: 'x' } }),
    )
    render(<LoginPage />)
    fill()
    expect(await screen.findByText(/nilpress user set-password/)).toBeTruthy()
  })

  it('shows the generic message for a wrong password', async () => {
    fetchMock.mockImplementation(async () => json(401, bad))
    render(<LoginPage />)
    fill()
    expect(await screen.findByText(/don’t match/)).toBeTruthy()
  })

  it('loads one Turnstile script and retries with the widget token', async () => {
    auth({ turnstile: 'ready', turnstileSiteKey: 'site-key' })
    const render_ = vi.fn((_el: unknown, opts: { callback: (t: string) => void }) => {
      opts.callback('tok-1')
      return 'w1'
    })
    ;(window as unknown as { turnstile: unknown }).turnstile = {
      render: render_,
      reset: vi.fn(),
      remove: vi.fn(),
    }
    let first = true
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/salt') return saltReply()
      if (url === '/api/v1/auth/login') {
        if (first) {
          first = false
          return json(403, { error: { code: 'turnstile_required', message: 'x' } })
        }
        return json(401, bad)
      }
      return json(404, { error: { code: 'not_found', message: 'x' } })
    })
    render(<LoginPage />)
    fill()
    await waitFor(() => expect(render_).toHaveBeenCalledTimes(1))
    expect(render_.mock.calls[0]?.[1]).toMatchObject({ sitekey: 'site-key' })
    expect(document.querySelectorAll(`script[src="${TURNSTILE_SRC}"]`)).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(loginCalls()).toHaveLength(2))
    expect(loginCalls()[1]).toMatchObject({ turnstileToken: 'tok-1' })
    // Another round does not add a second script.
    await screen.findByText(/don’t match/)
    expect(
      document.querySelectorAll('script[src^="https://challenges.cloudflare.com"]'),
    ).toHaveLength(1)
  })

  it('injects nothing and says so when sign-in protection is misconfigured', async () => {
    auth({ turnstile: 'misconfigured' })
    fetchMock.mockImplementation(async () =>
      json(403, { error: { code: 'turnstile_required', message: 'x' } }),
    )
    render(<LoginPage />)
    fill()
    expect(await screen.findByText(/misconfigured/)).toBeTruthy()
    expect(document.querySelectorAll('script')).toHaveLength(0)
  })

  it('says so when Turnstile is asked for but is off or has no site key', async () => {
    fetchMock.mockImplementation(async () =>
      json(403, { error: { code: 'turnstile_required', message: 'x' } }),
    )
    const first = render(<LoginPage />)
    fill()
    expect(await screen.findByText(/Reload the page/)).toBeTruthy()
    first.unmount()
    auth({ turnstile: 'ready', turnstileSiteKey: null })
    render(<LoginPage />)
    fill()
    expect(await screen.findByText(/Reload the page/)).toBeTruthy()
    expect(document.querySelectorAll('script')).toHaveLength(0)
  })

  it('retries loading Turnstile after the script failed', async () => {
    const find = () => document.querySelector('script[src^="https://challenges.cloudflare.com"]')
    const failed = loadTurnstile()
    const dead = find()
    dead?.dispatchEvent(new Event('error'))
    await expect(failed).rejects.toThrow()
    expect(find()).toBeNull()
    const retry = loadTurnstile()
    const fresh = find()
    expect(fresh).not.toBeNull()
    expect(fresh).not.toBe(dead)
    const api = { render: vi.fn(), reset: vi.fn(), remove: vi.fn() }
    ;(window as unknown as { turnstile: unknown }).turnstile = api
    fresh?.dispatchEvent(new Event('load'))
    await expect(retry).resolves.toBe(api)
  })

  it('turns Retry-After into minutes', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code: 'too_many_attempts', message: 'x' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '900' },
        }),
    )
    render(<LoginPage />)
    fill()
    const alert = await screen.findByText(/Too many attempts/)
    expect(alert.closest('[role="alert"]')?.textContent).toContain('15')
  })

  it('goes to next only when it is inside /admin/', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/v1/auth/salt') return saltReply()
      if (url === '/api/v1/auth/login') return json(200, { user: {}, permissions: [] })
      if (url === '/api/v1/admin/bootstrap') return json(200, loadedBootstrap)
      return json(200, loadedSchema)
    })
    window.history.replaceState(null, '', '/admin/login?next=https%3A%2F%2Fevil.test%2F')
    const first = render(<LoginPage />)
    fill()
    await waitFor(() => expect(window.location.pathname).toBe('/admin/'))
    first.unmount()

    for (const bad of ['//evil.test/x', '/administrator/x', '/admin']) {
      window.history.replaceState(null, '', `/admin/login?next=${encodeURIComponent(bad)}`)
      const r = render(<LoginPage />)
      fill()
      await waitFor(() => expect(loginCalls().length).toBeGreaterThan(0))
      await waitFor(() => expect(window.location.pathname).toBe('/admin/'))
      r.unmount()
    }

    window.history.replaceState(null, '', '/admin/login?next=%2Fadmin%2Fcontent%2Fprojects')
    render(<LoginPage />)
    fill()
    await waitFor(() => expect(window.location.pathname).toBe('/admin/content/projects'))
  })

  it('has no passkey button when passkeys are off', () => {
    vi.stubGlobal('PublicKeyCredential', class {})
    render(<LoginPage />)
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).toBeNull()
  })

  it('shows nothing when the passkey prompt is cancelled', async () => {
    auth({ passkeys: true })
    vi.stubGlobal('PublicKeyCredential', class {})
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/v1/auth/passkeys/login/options'
        ? json(200, { challenge: 'Zg', rpId: 'riverside.example', userVerification: 'preferred' })
        : json(404, { error: { code: 'not_found', message: 'x' } }),
    )
    const get = vi.fn().mockRejectedValue(new DOMException('cancelled', 'NotAllowedError'))
    vi.stubGlobal('navigator', { ...navigator, credentials: { get } })
    render(<LoginPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }))
    await waitFor(() => expect(get).toHaveBeenCalled())
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Sign in with a passkey' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    )
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('AccountPage', () => {
  const tokens = [
    {
      id: 't1',
      name: 'Price list sync',
      permissions: ['projects.read'],
      createdAt: '2026-10-01T00:00:00Z',
      expiresAt: null,
      revokedAt: null,
    },
  ]
  function mount(permissions = ['projects.read', 'projects.update']) {
    signIn(permissions)
    auth({ passkeys: true })
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/v1/auth/tokens' && method === 'GET') return json(200, tokens)
      if (url === '/api/v1/auth/tokens' && method === 'POST') {
        return json(201, {
          token: 'SECRET-PLAINTEXT-123',
          record: { ...tokens[0], id: 't2', name: 'Backup', permissions: ['projects.read'] },
        })
      }
      if (url === '/api/v1/auth/passkeys') return json(200, [])
      if (url === '/api/v1/auth/passkeys/register/options') {
        return json(200, {
          challenge: 'Zg',
          rp: { id: 'riverside.example', name: 'Riverside Renovations' },
          user: { id: 'dTE', name: 'linh@example.test', displayName: 'Linh' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        })
      }
      return json(404, { error: { code: 'not_found', message: 'x' } })
    })
    return render(
      <>
        <AccountPage />
        <Toast />
      </>,
    )
  }

  it('marks its page body for the side-by-side panels on wide screens', async () => {
    const { container } = mount()
    await screen.findByRole('button', { name: 'Create token' })
    expect(container.querySelector('.page-body')?.classList).toContain('page-body--panels')
  })

  it('offers only the permissions the user holds', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Create token' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API token' })
    const boxes = [...dialog.querySelectorAll('input[type="checkbox"]')]
    expect(boxes.map((b) => b.closest('label')?.textContent)).toEqual([
      'projects.read',
      'projects.update',
    ])
  })

  /** The JSON bodies of the POSTs to `path`. */
  const posted = (path: string) =>
    fetchMock.mock.calls
      .filter((c) => c[0] === path && (c[1] as RequestInit | undefined)?.method === 'POST')
      .map((c) => JSON.parse(((c[1] as RequestInit).body as string | undefined) ?? 'null'))

  it('shows the plaintext token once and removes it when the dialog closes', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Create token' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API token' })
    fireEvent.input(dialog.querySelector('input[type="text"]') as HTMLInputElement, {
      target: { value: 'Backup' },
    })
    fireEvent.input(within(dialog).getByLabelText('Current password'), {
      target: { value: 'hunter2hunter2' },
    })
    fireEvent.click(dialog.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }))
    await arrived('POST', '/api/v1/auth/tokens')
    await screen.findByText('SECRET-PLAINTEXT-123')
    expect(screen.getByText(/only time/)).toBeTruthy()
    const post = fetchMock.mock.calls.filter(
      (c) => (c[1] as RequestInit | undefined)?.method === 'POST',
    )
    const body = JSON.parse(((post[0] as unknown[])[1] as RequestInit).body as string)
    expect(body).toEqual({
      name: 'Backup',
      permissions: ['projects.read'],
      currentKey: await deriveClientKey('hunter2hunter2', SALT),
    })
    fireEvent.click(screen.getByRole('button', { name: 'I’ve copied it' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.body.textContent).not.toContain('SECRET-PLAINTEXT-123')
  })

  it('offers an owner granular permissions and sends exactly the ticked ones', async () => {
    mount(['*'])
    schema.value = {
      ...(schema.value as NonNullable<typeof schema.value>),
      permissions: ['projects.read', 'projects.update', 'media.read', 'media.upload'],
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Create token' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API token' })
    const labels = [...dialog.querySelectorAll('input[type="checkbox"]')].map(
      (b) => b.closest('label')?.textContent,
    )
    expect(labels).toEqual(['media.read', 'media.upload', 'projects.read', 'projects.update'])
    fireEvent.input(dialog.querySelector('input[type="text"]') as HTMLInputElement, {
      target: { value: 'Sync' },
    })
    fireEvent.input(within(dialog).getByLabelText('Current password'), {
      target: { value: 'hunter2hunter2' },
    })
    const box = (label: string) =>
      [...dialog.querySelectorAll('input[type="checkbox"]')].find(
        (b) => b.closest('label')?.textContent === label,
      ) as HTMLInputElement
    fireEvent.click(box('projects.read'))
    fireEvent.click(box('media.read'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }))
    await arrived('POST', '/api/v1/auth/tokens')
    await screen.findByText('SECRET-PLAINTEXT-123')
    const posts = fetchMock.mock.calls.filter(
      (c) => (c[1] as RequestInit | undefined)?.method === 'POST',
    )
    const body = JSON.parse(((posts[0] as unknown[])[1] as RequestInit).body as string)
    expect(body.permissions).toEqual(['media.read', 'projects.read'])
  })

  it('shows an editor only what they hold, group grants included', async () => {
    mount(['projects.read', 'media.*'])
    schema.value = {
      ...(schema.value as NonNullable<typeof schema.value>),
      permissions: ['projects.read', 'projects.update', 'media.read', 'media.upload'],
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Create token' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API token' })
    expect(
      [...dialog.querySelectorAll('input[type="checkbox"]')].map(
        (b) => b.closest('label')?.textContent,
      ),
    ).toEqual(['media.*', 'media.read', 'media.upload', 'projects.read'])
  })

  it('asks for the current password before creating a token', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Create token' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API token' })
    const field = within(dialog).getByLabelText('Current password') as HTMLInputElement
    expect(field.type).toBe('password')
    expect(field.autocomplete).toBe('current-password')
    expect(within(dialog).getByText('Confirm it’s you before creating a token')).toBeTruthy()
  })

  it('says the current password is wrong, or tried too often, when creating a token', async () => {
    mount()
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url === '/api/v1/auth/tokens' && init?.method === 'POST' ? json(401, bad) : json(200, []),
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Create token' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API token' })
    fireEvent.input(dialog.querySelector('input[type="text"]') as HTMLInputElement, {
      target: { value: 'Backup' },
    })
    fireEvent.click(dialog.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement)
    fireEvent.input(within(dialog).getByLabelText('Current password'), {
      target: { value: 'not-it-at-all' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }))
    await arrived('POST', '/api/v1/auth/tokens')
    expect(await within(dialog).findByText('That isn’t your current password.')).toBeTruthy()

    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url === '/api/v1/auth/tokens' && init?.method === 'POST'
        ? json(429, { error: { code: 'too_many_attempts', message: 'x' } })
        : json(200, []),
    )
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }))
    await arrived('POST', '/api/v1/auth/tokens', 2)
    expect(
      await within(dialog).findByText('Too many wrong passwords. Try again in a few minutes.'),
    ).toBeTruthy()
  })

  it('asks a user without a password for nothing', async () => {
    mount()
    me.value = { ...(me.value as NonNullable<typeof me.value>), hasPassword: false }
    fireEvent.click(await screen.findByRole('button', { name: 'Create token' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API token' })
    expect(within(dialog).queryByLabelText('Current password')).toBeNull()
    fireEvent.input(dialog.querySelector('input[type="text"]') as HTMLInputElement, {
      target: { value: 'Backup' },
    })
    fireEvent.click(dialog.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }))
    await screen.findByText('SECRET-PLAINTEXT-123')
    expect(posted('/api/v1/auth/tokens')).toEqual([
      { name: 'Backup', permissions: ['projects.read'] },
    ])
  })

  it('posts register/options with the current password', async () => {
    vi.stubGlobal('PublicKeyCredential', class {})
    const create = vi.fn().mockRejectedValue(new DOMException('cancelled', 'NotAllowedError'))
    vi.stubGlobal('navigator', { ...navigator, credentials: { create } })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add a passkey' })
    expect(within(dialog).getByText('Confirm it’s you before adding a passkey')).toBeTruthy()
    fireEvent.input(within(dialog).getByLabelText('Current password'), {
      target: { value: 'hunter2hunter2' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    await arrived('POST', '/api/v1/auth/passkeys/register/options')
    await waitFor(() => expect(create).toHaveBeenCalled())
    expect(posted('/api/v1/auth/passkeys/register/options')).toEqual([
      { currentKey: await deriveClientKey('hunter2hunter2', SALT) },
    ])
  })

  it('says the tokens and passkeys survive a password change', async () => {
    mount()
    const panel = (await screen.findByRole('heading', { name: 'Password' })).closest('section')
    expect(
      within(panel as HTMLElement).getByText(
        'Changing your password signs you out everywhere else. Your API tokens and passkeys keep working: review them below.',
      ),
    ).toBeTruthy()
  })

  it('changes the password with the current key and a new credential', async () => {
    mount()
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url === '/api/v1/auth/password' && init?.method === 'POST'
        ? new Response(null, { status: 204 })
        : json(200, []),
    )
    fireEvent.input(await screen.findByLabelText('Current password'), {
      target: { value: 'hunter2hunter2' },
    })
    fireEvent.input(screen.getByLabelText('New password'), {
      target: { value: 'a brand new password' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    // Sent after two key derivations.
    await arrived('POST', '/api/v1/auth/password')
    expect(posted('/api/v1/auth/password')).toHaveLength(1)
    const [body] = posted('/api/v1/auth/password')
    expect(Object.keys(body).sort()).toEqual(['currentKey', 'newKey', 'newSalt'])
    expect(body.currentKey).toBe(await deriveClientKey('hunter2hunter2', SALT))
    expect(body.newSalt).toHaveLength(22)
    expect(body.newKey).toBe(await deriveClientKey('a brand new password', body.newSalt))
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('a brand new password')
  })

  it('loads the salt from /auth/me when the session does not have it yet', async () => {
    mount()
    passwordSalt.value = null
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/auth/me') return json(200, { passwordSalt: SALT })
      if (url === '/api/v1/auth/tokens' && init?.method === 'POST') {
        return json(201, { token: 'T', record: { ...tokens[0], id: 't2' } })
      }
      return json(200, [])
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Create token' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create API token' })
    fireEvent.input(dialog.querySelector('input[type="text"]') as HTMLInputElement, {
      target: { value: 'Backup' },
    })
    fireEvent.click(dialog.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement)
    fireEvent.input(within(dialog).getByLabelText('Current password'), {
      target: { value: 'hunter2hunter2' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }))
    await arrived('POST', '/api/v1/auth/tokens')
    expect(posted('/api/v1/auth/tokens')).toHaveLength(1)
    expect(posted('/api/v1/auth/tokens')[0].currentKey).toBe(
      await deriveClientKey('hunter2hunter2', SALT),
    )
  })

  it('rejects a short new password before calling the server', async () => {
    mount()
    fireEvent.input(await screen.findByLabelText('Current password'), { target: { value: 'old' } })
    fireEvent.input(screen.getByLabelText('New password'), { target: { value: 'short' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    expect(await screen.findByText(/Use at least 12/)).toBeTruthy()
    expect(fetchMock.mock.calls.some((c) => c[0] === '/api/v1/auth/password')).toBe(false)
  })
})
