import { deriveClientKey, type User } from '@nilpress/core/shared'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Roles } from '../src/admin/Roles'
import { Users } from '../src/admin/Users'
import { App } from '../src/app'
import { setLocale } from '../src/lib/i18n'
import { holds } from '../src/lib/permissions'
import { navigate } from '../src/lib/router'
import { me, schema } from '../src/lib/session'
import { Toast } from '../src/ui/Toast'
import { collection, json, SALT, signIn, watchRequests } from './fixtures'

const user = (id: string, extra: Partial<User> = {}): User => ({
  id,
  email: `${id}@riverside.example`,
  name: id.toUpperCase(),
  disabled: false,
  roles: ['editor'],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...extra,
})

const role = (id: string, builtin: boolean, permissions: string[], name = id) => ({
  id,
  name,
  builtin,
  permissions,
})

const roles = [
  role('owner', true, ['*'], 'Owner'),
  role('admin', true, ['*'], 'Admin'),
  role('editor', true, ['*.read', '*.update'], 'Editor'),
  role('viewer', true, ['*.read'], 'Viewer'),
  role('sales', false, ['forms.quote.read'], 'Sales'),
]

let fetchMock: ReturnType<typeof vi.fn>
let users: User[]
let reply: (url: string, init: RequestInit) => Response | undefined
/** Resolves once the request has reached the stub (see `watchRequests`). */
let arrived: ReturnType<typeof watchRequests>['arrived']

const sent = (method: string, path: string) =>
  fetchMock.mock.calls
    .filter(
      (c) =>
        ((c[1] as RequestInit | undefined)?.method ?? 'GET') === method &&
        (c[0] as string) === `/api/v1${path}`,
    )
    .map((c) => JSON.parse(((c[1] as RequestInit).body as string) ?? 'null'))

beforeEach(async () => {
  await setLocale('en')
  users = [
    user('u1', { roles: ['owner'], name: 'Linh' }),
    user('u2', { roles: ['editor', 'sales'], name: 'Sam' }),
  ]
  reply = () => undefined
  fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    const custom = reply(url, init)
    if (custom !== undefined) return custom
    const method = init.method ?? 'GET'
    if (url === '/api/v1/users' && method === 'GET') return json(200, users)
    if (url === '/api/v1/roles' && method === 'GET') return json(200, roles)
    if (url === '/api/v1/users' && method === 'POST') {
      const body = JSON.parse(init.body as string)
      const created = user('u9', { email: body.email, name: body.name, roles: body.roles })
      users = [...users, created]
      return json(201, created)
    }
    return json(404, { error: { code: 'not_found', message: 'x' } })
  })
  const watched = watchRequests(fetchMock)
  vi.stubGlobal('fetch', watched.fetch)
  arrived = watched.arrived
  signIn(['*'], {
    collections: [
      collection('projects', { fields: [] }),
      collection('categories', {
        drafts: false,
        access: {
          read: 'public',
          create: 'categories.create',
          update: 'categories.update',
          delete: 'categories.delete',
          publish: 'categories.publish',
        },
      }),
      collection('home', { singleton: true }),
      collection('site', { singleton: true, builtin: 'site' }),
    ],
    permissions: [
      'audit.view',
      'categories.create',
      'categories.delete',
      'categories.update',
      'forms.quote.delete',
      'forms.quote.read',
      'forms.quote.update',
      'home.publish',
      'home.read',
      'home.update',
      'media.delete',
      'media.read',
      'media.update',
      'media.upload',
      'projects.create',
      'projects.delete',
      'projects.publish',
      'projects.read',
      'projects.update',
      'roles.manage',
      'settings.manage',
      'users.manage',
    ],
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  navigate('')
  me.value = null
  schema.value = null
})

describe('users', () => {
  it('lists people with localized built-in role names, you, and disabled', async () => {
    users = [...users, user('u3', { roles: ['viewer'], disabled: true, name: 'Tom' })]
    render(<Users params={{}} />)
    await screen.findByText('Sam')
    expect(screen.getByText('(you)')).toBeTruthy()
    expect(screen.getByText('Disabled')).toBeTruthy()
    expect(screen.getByText('Sales')).toBeTruthy()
    expect(screen.getByText('3 people can sign in to this site')).toBeTruthy()
  })

  it('creates a user with a credential and the caller’s current key', async () => {
    render(<Users params={{ id: 'new' }} />)
    await screen.findByRole('dialog', { name: 'Add user' })
    fireEvent.input(screen.getByLabelText(/^Email/), { target: { value: 'an@riverside.example' } })
    fireEvent.input(screen.getByLabelText(/^Name/), { target: { value: 'An' } })
    fireEvent.input(screen.getByLabelText(/^Temporary password/), {
      target: { value: 'maple-lantern-river-42' },
    })
    fireEvent.input(screen.getByLabelText(/^Your current password/), {
      target: { value: 'current-password-1' },
    })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Editor/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /^Sales/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add user' }))
    // Sent after two key derivations.
    await arrived('POST', '/api/v1/users')
    expect(sent('POST', '/users')).toHaveLength(1)
    const body = sent('POST', '/users')[0]
    expect(body).toMatchObject({
      email: 'an@riverside.example',
      name: 'An',
      roles: ['editor', 'sales'],
    })
    expect(body).not.toHaveProperty('password')
    expect(body.credential.salt).toHaveLength(22)
    expect(body.credential.key).toHaveLength(43)
    expect(body.credential.key).toBe(
      await deriveClientKey('maple-lantern-river-42', body.credential.salt),
    )
    expect(body.currentKey).toBe(await deriveClientKey('current-password-1', SALT))
    expect(JSON.stringify(body)).not.toContain('maple-lantern-river-42')
  })

  it('checks the password length and roles before sending', async () => {
    render(<Users params={{ id: 'new' }} />)
    await screen.findByRole('dialog', { name: 'Add user' })
    fireEvent.input(screen.getByLabelText(/^Email/), { target: { value: 'an@riverside.example' } })
    fireEvent.input(screen.getByLabelText(/^Temporary password/), { target: { value: 'short' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add user' }))
    expect(await screen.findByText('Use at least 12 characters.')).toBeTruthy()
    expect(screen.getByText('Choose at least one role.')).toBeTruthy()
    expect(sent('POST', '/users')).toHaveLength(0)
  })

  it('shows email_taken on the email field', async () => {
    reply = (url, init) =>
      url === '/api/v1/users' && init.method === 'POST'
        ? json(409, {
            error: { code: 'conflict', message: 'taken', details: { reason: 'email_taken' } },
          })
        : undefined
    render(<Users params={{ id: 'new' }} />)
    await screen.findByRole('dialog', { name: 'Add user' })
    fireEvent.input(screen.getByLabelText(/^Email/), { target: { value: 'sam@riverside.example' } })
    fireEvent.input(screen.getByLabelText(/^Temporary password/), {
      target: { value: 'maple-lantern-river-42' },
    })
    fireEvent.input(screen.getByLabelText(/^Your current password/), {
      target: { value: 'current-password-1' },
    })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Viewer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add user' }))
    await arrived('POST', '/api/v1/users')
    expect(await screen.findByText('Another user already has this email.')).toBeTruthy()
  })

  it('shows a localized message for 403 permission_not_held, not the server text', async () => {
    reply = (url, init) =>
      url === '/api/v1/users/u2' && init.method === 'PATCH'
        ? json(403, {
            error: {
              code: 'forbidden',
              message: 'You cannot manage permission "x" without holding it',
              details: { reason: 'permission_not_held' },
            },
          })
        : undefined
    render(<Users params={{ id: 'u2' }} />)
    await screen.findByRole('dialog', { name: 'Sam' })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Admin/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("You can't give or change a role")
    expect(alert.textContent).not.toContain('without holding')
  })

  it('explains the last-owner refusal', async () => {
    reply = (url, init) =>
      url === '/api/v1/users/u1' && init.method === 'PATCH'
        ? json(409, {
            error: { code: 'conflict', message: 'x', details: { reason: 'last_owner' } },
          })
        : undefined
    render(<Users params={{ id: 'u1' }} />)
    // The signed-in user is u1 in the fixtures, so this is the "(you)" drawer.
    await screen.findByRole('dialog', { name: 'Linh (you)' })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Owner/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /^Admin/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Linh is the only owner.')
    expect(alert.textContent).toContain('Make someone else an owner first')
  })

  it('hides reset, delete and disable on the current user', async () => {
    render(<Users params={{ id: 'u1' }} />)
    await screen.findByRole('dialog', { name: 'Linh (you)' })
    expect(screen.queryByRole('button', { name: /Reset password/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Delete user/ })).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('resets with the current key', async () => {
    reply = (url, init) =>
      url === '/api/v1/users/u2' && init.method === 'PATCH' ? json(200, users[1]) : undefined
    render(
      <>
        <Users params={{ id: 'u2' }} />
        <Toast />
      </>,
    )
    await screen.findByRole('dialog', { name: 'Sam' })
    fireEvent.click(screen.getByRole('button', { name: /Reset password/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Reset password for Sam' })
    expect(dialog.textContent).toContain(
      'ends every session, revokes every API token and deletes every passkey',
    )
    fireEvent.input(within(dialog).getByLabelText(/^Temporary password/), {
      target: { value: 'maple-lantern-river-42' },
    })
    fireEvent.input(within(dialog).getByLabelText(/^Your current password/), {
      target: { value: 'current-password-1' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset password' }))
    // Sent after two key derivations.
    await arrived('PATCH', '/api/v1/users/u2')
    expect(sent('PATCH', '/users/u2')).toHaveLength(1)
    const body = sent('PATCH', '/users/u2')[0]
    expect(Object.keys(body).sort()).toEqual(['credential', 'currentKey'])
    expect(body.credential.salt).toHaveLength(22)
    expect(body.credential.key).toHaveLength(43)
    expect(body.credential.key).toBe(
      await deriveClientKey('maple-lantern-river-42', body.credential.salt),
    )
    expect(body.currentKey).toBe(await deriveClientKey('current-password-1', SALT))
  })

  it('deletes after a confirm', async () => {
    reply = (url, init) =>
      url === '/api/v1/users/u2' && init.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : undefined
    render(<Users params={{ id: 'u2' }} />)
    await screen.findByRole('dialog', { name: 'Sam' })
    fireEvent.click(screen.getByRole('button', { name: /Delete user/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Delete Sam?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete user' }))
    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => (c[1] as RequestInit)?.method === 'DELETE')).toBe(
        true,
      ),
    )
  })

  it('pages the list on the client', async () => {
    users = Array.from({ length: 25 }, (_, i) => user(`p${i}`, { name: `Person ${i}` }))
    render(<Users params={{}} />)
    await screen.findByText('Person 0')
    expect(screen.queryByText('Person 20')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(await screen.findByText('Person 20')).toBeTruthy()
  })

  it('renders Forbidden for /admin/users as an editor', () => {
    signIn(['projects.update'], undefined, 'editor')
    navigate('users')
    render(<App />)
    expect(screen.getByRole('heading', { name: /don’t have access to Users/ })).toBeTruthy()
  })
})

describe('roles', () => {
  it('lists built-ins with a badge and member counts', async () => {
    render(<Roles params={{}} />)
    await screen.findByText('Sales')
    expect(screen.getAllByText('Built-in')).toHaveLength(4)
    expect(screen.getAllByText('1 person').length).toBeGreaterThan(0)
    expect(screen.getAllByText('No one yet')).toHaveLength(2)
  })

  it('omits member counts when the user list is refused', async () => {
    reply = (url) =>
      url === '/api/v1/users'
        ? json(403, { error: { code: 'forbidden', message: 'x' } })
        : undefined
    render(<Roles params={{}} />)
    await screen.findByText('Sales')
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(1))
    expect(screen.queryByText('No one yet')).toBeNull()
  })

  it('names built-in roles in Vietnamese by id', async () => {
    await setLocale('vi')
    render(<Roles params={{}} />)
    await screen.findByText('Sales')
    expect(screen.getByText('Chủ sở hữu')).toBeTruthy()
    expect(screen.getByText('Biên tập viên')).toBeTruthy()
  })

  it('builds the permission list from checkboxes and chips', async () => {
    reply = (url, init) =>
      url === '/api/v1/roles' && init.method === 'POST'
        ? json(201, role('writer', false, []))
        : undefined
    render(<Roles params={{ key: 'new' }} />)
    await screen.findByRole('heading', { level: 1, name: 'New role' })
    fireEvent.input(screen.getByLabelText(/^Role name/), { target: { value: 'Content writer' } })
    expect((screen.getByLabelText(/^Key/) as HTMLInputElement).value).toBe('content-writer')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Projects: read' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Projects: edit' }))
    const add = screen.getByLabelText('Add a permission')
    fireEvent.input(add, { target: { value: 'media.*' } })
    fireEvent.keyDown(add, { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Create role' }))
    await waitFor(() => expect(sent('POST', '/roles')).toHaveLength(1))
    expect(sent('POST', '/roles')[0]).toEqual({
      id: 'content-writer',
      name: 'Content writer',
      permissions: ['projects.read', 'projects.update', 'media.*'],
    })
  })

  it('ticks what a wildcard chip grants but not three-segment form permissions', async () => {
    reply = () => undefined
    render(<Roles params={{ key: 'viewer' }} />)
    await screen.findByRole('heading', { level: 1, name: 'Viewer' })
    expect(
      (screen.getByRole('checkbox', { name: 'Projects: read' }) as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      (screen.getByRole('checkbox', { name: 'Projects: edit' }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(
      (screen.getByRole('checkbox', { name: 'Quote requests: read' }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(holds(['*.read'], 'forms.quote.read')).toBe(false)
  })

  it('unticking a box a wildcard grants expands the wildcard', async () => {
    reply = (url, init) =>
      url === '/api/v1/roles/viewer' && init.method === 'PATCH'
        ? json(200, role('viewer', true, []))
        : undefined
    render(<Roles params={{ key: 'viewer' }} />)
    await screen.findByRole('heading', { level: 1, name: 'Viewer' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Home: read' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save role' }))
    await waitFor(() => expect(sent('PATCH', '/roles/viewer')).toHaveLength(1))
    const { permissions } = sent('PATCH', '/roles/viewer')[0]
    expect(permissions).toContain('projects.read')
    expect(permissions).toContain('media.read')
    expect(permissions).not.toContain('home.read')
    expect(permissions).not.toContain('*.read')
  })

  it('collapses the four media boxes into media.*', async () => {
    render(<Roles params={{ key: 'new' }} />)
    await screen.findByRole('heading', { level: 1, name: 'New role' })
    for (const name of ['View', 'Upload', 'Edit alt text', 'Delete']) {
      fireEvent.click(screen.getAllByRole('checkbox', { name })[0] as HTMLElement)
    }
    expect(screen.getByRole('button', { name: 'Remove media.*' })).toBeTruthy()
  })

  it('has no checkbox for a public read, nor for publish without drafts', async () => {
    render(<Roles params={{ key: 'new' }} />)
    await screen.findByRole('heading', { level: 1, name: 'New role' })
    expect(screen.queryByRole('checkbox', { name: 'Categories: read' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: 'Categories: publish' })).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'Categories: edit' })).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: 'Home: create' })).toBeNull()
  })

  it('shows the grammar hint for an invalid advanced permission', async () => {
    render(<Roles params={{ key: 'new' }} />)
    await screen.findByRole('heading', { level: 1, name: 'New role' })
    const add = screen.getByLabelText('Add a permission')
    fireEvent.input(add, { target: { value: 'projects publish' } })
    fireEvent.keyDown(add, { key: 'Enter' })
    expect(
      await screen.findByText(
        'Use letters, numbers and dashes, with a dot before the action: projects.publish',
      ),
    ).toBeTruthy()
    expect(add.getAttribute('aria-invalid')).toBe('true')
    expect(screen.queryByRole('button', { name: 'Remove projects publish' })).toBeNull()
  })

  it('shows the owner role read-only', async () => {
    const { container } = render(<Roles params={{ key: 'owner' }} />)
    expect(await screen.findByText('The owner role is built in.')).toBeTruthy()
    // The role editor stays one full-width block: no side-by-side panels.
    expect(container.querySelector('.page-body')?.classList).not.toContain('page-body--panels')
    expect(screen.queryByRole('button', { name: 'Save role' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Delete role/ })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('does not offer to delete a built-in, but does a custom role', async () => {
    const first = render(<Roles params={{ key: 'editor' }} />)
    await screen.findByRole('heading', { level: 1, name: 'Editor' })
    expect(screen.queryByRole('button', { name: /Delete role/ })).toBeNull()
    first.unmount()
    render(<Roles params={{ key: 'sales' }} />)
    await screen.findByRole('heading', { level: 1, name: 'Sales' })
    expect(screen.getByRole('button', { name: /Delete role/ })).toBeTruthy()
  })

  it('shows role_exists on the key field', async () => {
    reply = (url, init) =>
      url === '/api/v1/roles' && init.method === 'POST'
        ? json(409, {
            error: { code: 'conflict', message: 'x', details: { reason: 'role_exists' } },
          })
        : undefined
    render(<Roles params={{ key: 'new' }} />)
    await screen.findByRole('heading', { level: 1, name: 'New role' })
    fireEvent.input(screen.getByLabelText(/^Role name/), { target: { value: 'Sales' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create role' }))
    expect(await screen.findByText('A role with this key already exists.')).toBeTruthy()
  })
})

const failure = (status: number, code: string, details?: unknown) =>
  json(status, { error: { code, message: 'server text', details } })

describe('error mapping and request bodies', () => {
  it('shows the localized self_action message for a 400', async () => {
    reply = (url, init) =>
      url === '/api/v1/users/u2' && init.method === 'PATCH'
        ? failure(400, 'bad_request', { reason: 'self_action' })
        : undefined
    render(<Users params={{ id: 'u2' }} />)
    await screen.findByRole('dialog', { name: 'Sam' })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Viewer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("You can't do that to your own account")
    expect(alert.textContent).not.toContain('server text')
  })

  it('sends only the changed fields when editing a user', async () => {
    reply = (url, init) =>
      url === '/api/v1/users/u2' && init.method === 'PATCH' ? json(200, users[1]) : undefined
    render(<Users params={{ id: 'u2' }} />)
    await screen.findByRole('dialog', { name: 'Sam' })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Viewer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(sent('PATCH', '/users/u2')).toHaveLength(1))
    expect(sent('PATCH', '/users/u2')[0]).toEqual({ roles: ['editor', 'sales', 'viewer'] })
  })

  it('sends name and disabled alone when only those change', async () => {
    reply = (url, init) =>
      url === '/api/v1/users/u2' && init.method === 'PATCH' ? json(200, users[1]) : undefined
    render(<Users params={{ id: 'u2' }} />)
    await screen.findByRole('dialog', { name: 'Sam' })
    fireEvent.input(screen.getByLabelText(/^Name/), { target: { value: 'Sam K' } })
    fireEvent.click(screen.getByRole('switch'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(sent('PATCH', '/users/u2')).toHaveLength(1))
    expect(sent('PATCH', '/users/u2')[0]).toEqual({ name: 'Sam K', disabled: true })
  })

  it('maps 422 paths on user create to their fields', async () => {
    reply = (url, init) =>
      url === '/api/v1/users' && init.method === 'POST'
        ? failure(422, 'validation_failed', [{ path: 'email', code: 'pattern' }])
        : undefined
    render(<Users params={{ id: 'new' }} />)
    await screen.findByRole('dialog', { name: 'Add user' })
    fireEvent.input(screen.getByLabelText(/^Email/), { target: { value: 'not-an-email' } })
    fireEvent.input(screen.getByLabelText(/^Temporary password/), {
      target: { value: 'maple-lantern-river-42' },
    })
    fireEvent.input(screen.getByLabelText(/^Your current password/), {
      target: { value: 'current-password-1' },
    })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Viewer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add user' }))
    await arrived('POST', '/api/v1/users')
    const email = await screen.findByText('Enter a valid email address.')
    expect(email.closest('.field')?.querySelector('input')?.getAttribute('aria-invalid')).toBe(
      'true',
    )
    expect(screen.queryByText('server text')).toBeNull()
  })

  it('says the current password is wrong on its own field', async () => {
    reply = (url, init) =>
      url === '/api/v1/users' && init.method === 'POST'
        ? failure(401, 'invalid_credentials', undefined)
        : undefined
    render(<Users params={{ id: 'new' }} />)
    await screen.findByRole('dialog', { name: 'Add user' })
    fireEvent.input(screen.getByLabelText(/^Email/), { target: { value: 'an@riverside.example' } })
    fireEvent.input(screen.getByLabelText(/^Temporary password/), {
      target: { value: 'maple-lantern-river-42' },
    })
    fireEvent.input(screen.getByLabelText(/^Your current password/), {
      target: { value: 'not-it-at-all' },
    })
    fireEvent.click(screen.getByRole('checkbox', { name: /^Viewer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add user' }))
    await arrived('POST', '/api/v1/users')
    const wrong = await screen.findByText('That isn’t your current password.')
    expect(wrong.closest('.field')?.querySelector('input')?.getAttribute('aria-invalid')).toBe(
      'true',
    )
  })

  it('shows a localized message for permission_not_held on a role save', async () => {
    reply = (url, init) =>
      url === '/api/v1/roles/sales' && init.method === 'PATCH'
        ? failure(403, 'forbidden', { reason: 'permission_not_held' })
        : undefined
    render(<Roles params={{ key: 'sales' }} />)
    await screen.findByRole('heading', { level: 1, name: 'Sales' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Projects: read' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save role' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("You can't give or change permissions you don't have")
    expect(alert.textContent).not.toContain('server text')
  })
})
