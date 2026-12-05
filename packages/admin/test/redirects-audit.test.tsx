import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuditLog } from '../src/admin/AuditLog'
import { Redirects } from '../src/admin/Redirects'
import { App } from '../src/app'
import { setLocale } from '../src/lib/i18n'
import { navigate } from '../src/lib/router'
import { me, schema } from '../src/lib/session'
import { Toast } from '../src/ui/Toast'
import { json, signIn } from './fixtures'

const redirect = (from: string, to: string | null, code: number, source = 'manual') => ({
  from,
  to,
  code,
  source,
  createdAt: '2026-01-01T00:00:00Z',
})

let fetchMock: ReturnType<typeof vi.fn>
let redirects: ReturnType<typeof redirect>[]
let reply: (url: string, init: RequestInit) => Response | undefined

const sent = (method: string, path: string) =>
  fetchMock.mock.calls
    .filter(
      (c) =>
        ((c[1] as RequestInit | undefined)?.method ?? 'GET') === method &&
        (c[0] as string) === `/api/v1${path}`,
    )
    .map((c) => JSON.parse(((c[1] as RequestInit).body as string) ?? 'null'))

const auditRow = (id: string, action: string, targetType: string, extra = {}) => ({
  id,
  at: '2026-11-20T10:00:00Z',
  actor: 'u2',
  action,
  targetType,
  targetId: 'abc',
  summary: {},
  ...extra,
})

beforeEach(async () => {
  await setLocale('en')
  redirects = [
    redirect('/gone', null, 410),
    redirect('/old', '/new', 301, 'auto'),
    redirect('/blog/a', 'https://example.test/a', 302),
  ]
  reply = () => undefined
  fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    const custom = reply(url, init)
    if (custom !== undefined) return custom
    const method = init.method ?? 'GET'
    if (url === '/api/v1/redirects' && method === 'GET') return json(200, redirects)
    if (url.startsWith('/api/v1/redirects/') && method === 'PUT') {
      const body = JSON.parse(init.body as string)
      return json(200, redirect('/x', body.to ?? null, body.code))
    }
    if (url.startsWith('/api/v1/redirects/') && method === 'DELETE')
      return new Response(null, { status: 204 })
    if (url.startsWith('/api/v1/audit')) {
      return json(200, { items: [auditRow('a1', 'entry.afterSave', 'entry:projects')], next: null })
    }
    if (url.startsWith('/api/v1/admin/people')) {
      return json(200, { items: [{ id: 'u2', name: 'Sam' }] })
    }
    return json(404, { error: { code: 'not_found', message: 'x' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  signIn(['*'], undefined)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  navigate('')
  me.value = null
  schema.value = null
})

const fill = (label: RegExp, value: string) =>
  fireEvent.input(screen.getByLabelText(label), { target: { value } })

describe('redirects', () => {
  it('lists redirects with code and source', async () => {
    render(<Redirects params={{}} />)
    await screen.findByText('/gone')
    expect(screen.getByText('Automatic')).toBeTruthy()
    expect(screen.getAllByText('Manual')).toHaveLength(2)
    expect(screen.getByText('410')).toBeTruthy()
  })

  it('filters by path on the client', async () => {
    render(<Redirects params={{}} />)
    await screen.findByText('/gone')
    fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'blog' } })
    expect(screen.queryByText('/gone')).toBeNull()
    expect(screen.getByText('/blog/a')).toBeTruthy()
  })

  it('adds a redirect with PUT to the encoded From', async () => {
    render(<Redirects params={{}} />)
    await screen.findByText('/gone')
    fireEvent.click(screen.getByRole('button', { name: /Add redirect/ }))
    await screen.findByRole('dialog')
    fill(/^From/, '/old-page')
    fill(/^To/, '/new-page')
    fireEvent.click(screen.getByRole('button', { name: 'Save redirect' }))
    await waitFor(() => expect(sent('PUT', '/redirects/%2Fold-page')).toHaveLength(1))
    expect(sent('PUT', '/redirects/%2Fold-page')[0]).toEqual({ to: '/new-page', code: 301 })
  })

  it('sends a 410 without to', async () => {
    render(<Redirects params={{}} />)
    await screen.findByText('/gone')
    fireEvent.click(screen.getByRole('button', { name: /Add redirect/ }))
    await screen.findByRole('dialog')
    fill(/^From/, '/removed')
    fireEvent.change(screen.getByLabelText(/^Type/), { target: { value: '410' } })
    expect(screen.queryByLabelText(/^To/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save redirect' }))
    await waitFor(() => expect(sent('PUT', '/redirects/%2Fremoved')).toHaveLength(1))
    expect(sent('PUT', '/redirects/%2Fremoved')[0]).toEqual({ code: 410 })
  })

  it('changes a 410 row to a 301 with to', async () => {
    render(<Redirects params={{}} />)
    await screen.findByText('/gone')
    fireEvent.click(screen.getByRole('button', { name: /^Change to redirect: \/gone/ }))
    await screen.findByRole('dialog')
    fill(/^To/, '/back')
    fireEvent.click(screen.getByRole('button', { name: 'Save redirect' }))
    await waitFor(() => expect(sent('PUT', '/redirects/%2Fgone')).toHaveLength(1))
    expect(sent('PUT', '/redirects/%2Fgone')[0]).toEqual({ to: '/back', code: 301 })
  })

  it('refuses //evil.test and bad From client-side', async () => {
    render(<Redirects params={{}} />)
    await screen.findByText('/gone')
    fireEvent.click(screen.getByRole('button', { name: /Add redirect/ }))
    await screen.findByRole('dialog')
    fill(/^From/, '/a')
    fill(/^To/, '//evil.test')
    fireEvent.click(screen.getByRole('button', { name: 'Save redirect' }))
    expect(await screen.findByText(/must start with a single/)).toBeTruthy()
    fill(/^To/, '/ok')
    fill(/^From/, 'no-slash')
    fireEvent.click(screen.getByRole('button', { name: 'Save redirect' }))
    await waitFor(() => expect(screen.getAllByText(/single/).length).toBeGreaterThan(0))
    expect(
      fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT'),
    ).toHaveLength(0)
  })

  it('shows a 400 on the form', async () => {
    reply = (_url, init) =>
      init.method === 'PUT'
        ? json(400, {
            error: { code: 'bad_request', message: 'A redirect cannot point to itself' },
          })
        : undefined
    render(<Redirects params={{}} />)
    await screen.findByText('/gone')
    fireEvent.click(screen.getByRole('button', { name: /Add redirect/ }))
    await screen.findByRole('dialog')
    fill(/^From/, '/a')
    fill(/^To/, '/b')
    fireEvent.click(screen.getByRole('button', { name: 'Save redirect' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('A redirect cannot point to itself')
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('deletes a redirect after confirming', async () => {
    render(
      <>
        <Redirects params={{}} />
        <Toast />
      </>,
    )
    await screen.findByText('/old')
    fireEvent.click(screen.getAllByRole('button', { name: /^Delete/ })[1] as HTMLElement)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: 'Delete redirect' }))
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          (c) => c[0] === '/api/v1/redirects/%2Fold' && (c[1] as RequestInit).method === 'DELETE',
        ),
      ).toBe(true),
    )
    await waitFor(() => expect(screen.queryByText('/old')).toBeNull())
  })

  it('renders Forbidden for an editor', () => {
    signIn(['projects.update'], undefined, 'editor')
    navigate('settings/redirects')
    render(<App />)
    expect(screen.getByRole('heading', { name: /don’t have access/ })).toBeTruthy()
  })
})

describe('audit log', () => {
  it('shows time, actor name, readable action and target', async () => {
    render(<AuditLog params={{}} />)
    await screen.findByText('Sam')
    expect(screen.getByText('Saved')).toBeTruthy()
    expect(screen.getAllByText(/Projects/).length).toBeGreaterThan(0)
  })

  it('omits the id of a singleton row', async () => {
    reply = (url) =>
      url.startsWith('/api/v1/audit')
        ? json(200, {
            items: [
              { ...auditRow('a1', 'entry.afterSave', 'entry:home'), targetId: '_' },
              auditRow('a2', 'entry.afterSave', 'entry:projects'),
            ],
            next: null,
          })
        : undefined
    render(<AuditLog params={{}} />)
    await screen.findAllByText('Saved')
    expect(screen.queryByText('_')).toBeNull()
    expect(screen.getByText('abc')).toBeTruthy()
  })

  it('falls back to the raw action when unknown', async () => {
    reply = (url) =>
      url.startsWith('/api/v1/audit')
        ? json(200, { items: [auditRow('a1', 'plugin.did.thing', 'plugin')], next: null })
        : undefined
    render(<AuditLog params={{}} />)
    expect(await screen.findByText('plugin.did.thing')).toBeTruthy()
  })

  it('changes the query with the target type filter', async () => {
    render(<AuditLog params={{}} />)
    await screen.findByText('Sam')
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: 'media' } })
    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('target_type=media'))).toBe(
        true,
      ),
    )
  })

  it('pages with the keyset cursor', async () => {
    reply = (url) => {
      if (!url.startsWith('/api/v1/audit')) return undefined
      return url.includes('before=')
        ? json(200, { items: [auditRow('a2', 'media.uploaded', 'media')], next: null })
        : json(200, {
            items: [auditRow('a1', 'auth.login', 'auth')],
            next: '2026-11-20T10:00:00Z,a1',
          })
    }
    render(<AuditLog params={{}} />)
    await screen.findByText('Signed in')
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    await screen.findByText('Uploaded')
    expect(
      fetchMock.mock.calls.some((c) =>
        String(c[0]).includes('before=2026-11-20T10%3A00%3A00Z%2Ca1'),
      ),
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /Previous/ }))
    await screen.findByText('Signed in')
  })

  it('renders Forbidden for a viewer', () => {
    signIn(['projects.read'], undefined, 'viewer')
    navigate('audit')
    render(<App />)
    expect(screen.getByRole('heading', { name: /don’t have access to Audit log/ })).toBeTruthy()
  })
})
