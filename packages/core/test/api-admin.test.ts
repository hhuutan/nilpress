import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import { PasskeyStore } from '../src/auth/passkeys'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE, SessionStore } from '../src/auth/sessions'
import { TokenStore } from '../src/auth/tokens'
import { UserStore } from '../src/auth/users'
import { defineConfig } from '../src/content/define'
import { resolveConfig } from '../src/content/resolve'
import { TEST_SALT, testCredential } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { privateConfig as testConfig } from './helpers/fixture'

const input = defineConfig({ ...testConfig })
const cfg = resolveConfig(input)
const now = () => '2026-11-28T00:00:00.000Z'

const app = createApp(input, { now })
const SITE = 'https://example.test'
const API = '/api/v1'
const PASSWORD = 'correct-horse-battery'
const NEW_PASSWORD = 'a-brand-new-password'
/** Every user with a password here has `PASSWORD`, stored with `TEST_SALT`. */
const CREDENTIAL = await testCredential(PASSWORD)
const KEY = CREDENTIAL.key
const NEW_CREDENTIAL = await testCredential(NEW_PASSWORD)

let users: UserStore
let roles: RoleStore
let sessions: SessionStore
let tokens: TokenStore
let ownerId: string
let adminId: string
let editorId: string
/** Session tokens of the seeded owner and admin. */
let owner: string
let admin: string

type Req = { method?: string; cookie?: string; bearer?: string; body?: unknown; raw?: string }
// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any }

async function send(path: string, req: Req = {}): Promise<Res> {
  const method = req.method ?? 'GET'
  const headers: Record<string, string> = {}
  if (method !== 'GET') headers.origin = SITE
  if (req.cookie !== undefined) headers.cookie = `${SESSION_COOKIE}=${req.cookie}`
  if (req.bearer !== undefined) headers.authorization = `Bearer ${req.bearer}`
  let body: string | null = null
  if (req.raw !== undefined) body = req.raw
  else if (req.body !== undefined) body = JSON.stringify(req.body)
  if (body !== null) headers['content-type'] = 'application/json'
  const res = await app.request(`${API}${path}`, { method, headers, body }, env)
  const text = await res.text()
  return { status: res.status, body: text === '' ? null : JSON.parse(text) }
}

const code = (res: Res) => res.body?.error?.code

/** A user with these roles and a live session; returns `[userId, sessionToken]`. */
async function userWith(email: string, roleIds: string[]): Promise<[string, string]> {
  const id = (await users.create({ email, credential: CREDENTIAL, roles: roleIds })).id
  return [id, (await sessions.create(id)).token]
}

async function role(id: string, permissions: string[]): Promise<void> {
  await roles.create({ id, name: id, permissions })
}

beforeEach(async () => {
  await resetContent(env.DB, cfg)
  roles = new RoleStore(env.DB, now)
  await roles.seedBuiltins()
  users = new UserStore(env.DB, cfg.auth, now)
  sessions = new SessionStore(env.DB, cfg.auth, now)
  tokens = new TokenStore(env.DB, now)
  ;[ownerId, owner] = await userWith('owner@example.test', ['owner'])
  ;[adminId, admin] = await userWith('admin@example.test', ['admin'])
  editorId = (await users.create({ email: 'editor@example.test', roles: ['editor'] })).id
})

describe('users', () => {
  it('lets an admin create a user and list users', async () => {
    const created = await send('/users', {
      method: 'POST',
      cookie: admin,
      body: {
        email: ' New@Example.test ',
        name: 'New',
        credential: CREDENTIAL,
        currentKey: KEY,
        roles: ['editor'],
      },
    })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({
      email: 'new@example.test',
      name: 'New',
      roles: ['editor'],
    })
    expect(created.body).not.toHaveProperty('passwordHash')

    const list = await send('/users', { cookie: admin })
    expect(list.status).toBe(200)
    expect(list.body.map((u: { email: string }) => u.email)).toEqual([
      'admin@example.test',
      'editor@example.test',
      'new@example.test',
      'owner@example.test',
    ])
    const one = await send(`/users/${created.body.id}`, { cookie: admin })
    expect(one.status).toBe(200)
    expect(one.body).toEqual(created.body)
  })

  it('needs a principal and users.manage', async () => {
    const anon = await send('/users')
    expect(anon.status).toBe(401)
    expect(code(anon)).toBe('unauthorized')
    const post = { email: 'x@example.test', credential: CREDENTIAL, currentKey: KEY, roles: [] }
    expect((await send('/users', { method: 'POST', body: post })).status).toBe(401)
    const [, viewer] = await userWith('viewer@example.test', ['viewer'])
    const denied = await send('/users', { cookie: viewer })
    expect(denied.status).toBe(403)
    expect(code(denied)).toBe('forbidden')
    expect(denied.body.error.message).toBe('Missing permission "users.manage"')
    expect((await send(`/users/${adminId}`, { cookie: viewer })).status).toBe(403)
    expect((await send('/users', { method: 'POST', cookie: viewer, body: post })).status).toBe(403)
  })

  it('answers 404 for an unknown user', async () => {
    expect((await send('/users/nope', { cookie: admin })).status).toBe(404)
    const patch = await send('/users/nope', { method: 'PATCH', cookie: admin, body: { name: 'x' } })
    expect(code(patch)).toBe('not_found')
    expect((await send('/users/nope', { method: 'DELETE', cookie: admin })).status).toBe(404)
  })

  it('rejects malformed bodies with 400 and invalid fields with 422', async () => {
    const post = (body: Req) => send('/users', { method: 'POST', cookie: admin, ...body })
    expect(code(await post({ raw: '{nope' }))).toBe('bad_request')
    expect(code(await post({ body: [1] }))).toBe('bad_request')
    const invalid = await post({
      body: { email: 'bad', credential: CREDENTIAL, currentKey: KEY, roles: ['nope'] },
    })
    expect(invalid.status).toBe(422)
    expect(invalid.body.error.details).toEqual(
      expect.arrayContaining([
        { path: 'email', code: 'pattern' },
        { path: 'roles.0', code: 'unknown_role' },
      ]),
    )
    // The credential is checked first, before the current key is.
    const malformed = await post({
      body: { email: 'x@example.test', credential: { salt: 'short', key: KEY }, roles: [] },
    })
    expect(malformed.status).toBe(422)
    expect(malformed.body.error.details).toEqual([{ path: 'credential.salt', code: 'format' }])
    const noPassword = await post({ body: { email: 'x@example.test', roles: [] } })
    expect(noPassword.status).toBe(422)
    expect(noPassword.body.error.details).toEqual([{ path: 'credential', code: 'required' }])
    // A client of the password era: its password is not a credential.
    const old = await post({ body: { email: 'x@example.test', password: PASSWORD, roles: [] } })
    expect(old.body.error.details).toEqual([{ path: 'credential', code: 'required' }])
    expect((await post({ body: { email: 1, credential: 2, roles: 'x' } })).status).toBe(422)

    const patch = (body: unknown) =>
      send(`/users/${editorId}`, { method: 'PATCH', cookie: admin, body })
    expect((await patch({ disabled: 'yes' })).status).toBe(422)
    expect((await patch({ roles: [1] })).status).toBe(422)
    expect((await patch({ credential: 42 })).status).toBe(422)
    const weak = await patch({ credential: { salt: TEST_SALT, key: 'short' } })
    expect(weak.status).toBe(422)
    expect(weak.body.error.details).toEqual([{ path: 'credential.key', code: 'format' }])
    expect(
      code(await send(`/users/${editorId}`, { method: 'PATCH', cookie: admin, raw: 'x' })),
    ).toBe('bad_request')
  })

  it('updates a user and maps a duplicate email to 409', async () => {
    const res = await send(`/users/${editorId}`, {
      method: 'PATCH',
      cookie: admin,
      body: { name: 'Ed', roles: ['viewer'] },
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: editorId, name: 'Ed', roles: ['viewer'] })
    const dup = await send(`/users/${editorId}`, {
      method: 'PATCH',
      cookie: admin,
      body: { email: 'admin@example.test' },
    })
    expect(dup.status).toBe(409)
  })

  it('refuses a self password reset, by session or by token, and changes nothing', async () => {
    const { token } = await tokens.create(adminId, { name: 'ops', permissions: ['users.manage'] })
    const before = await users.getByEmail('admin@example.test')
    for (const req of [{ cookie: admin }, { bearer: token }]) {
      const res = await send(`/users/${adminId}`, {
        method: 'PATCH',
        ...req,
        body: { name: 'Changed', credential: NEW_CREDENTIAL, currentKey: KEY },
      })
      expect(res.status).toBe(400)
      expect(code(res)).toBe('bad_request')
      expect(res.body.error.message).toBe('Use /api/v1/auth/password to change your own password')
    }
    expect(await users.getByEmail('admin@example.test')).toEqual(before)
    expect((await send('/auth/me', { cookie: admin })).status).toBe(200)
  })

  it('deletes a user but never the caller', async () => {
    expect((await send(`/users/${editorId}`, { method: 'DELETE', cookie: admin })).status).toBe(204)
    expect(await users.get(editorId)).toBeNull()
    const self = await send(`/users/${adminId}`, { method: 'DELETE', cookie: admin })
    expect(self.status).toBe(400)
    expect(code(self)).toBe('bad_request')
  })
})

describe('privilege escalation', () => {
  let manager: string

  beforeEach(async () => {
    await role('user-manager', ['users.manage'])
    ;[, manager] = await userWith('manager@example.test', ['user-manager'])
  })

  it('stops a users.manage-only manager from assigning a role they do not cover', async () => {
    const post = (roleIds: string[]) =>
      send('/users', {
        method: 'POST',
        cookie: manager,
        body: { email: 'x@example.test', credential: CREDENTIAL, currentKey: KEY, roles: roleIds },
      })
    const editor = await post(['editor'])
    expect(editor.status).toBe(403)
    expect(code(editor)).toBe('forbidden')
    expect((await post(['admin'])).status).toBe(403)
    expect(await users.getByEmail('x@example.test')).toBeNull()

    const patch = await send(`/users/${editorId}`, {
      method: 'PATCH',
      cookie: manager,
      body: { roles: ['editor', 'admin'] },
    })
    expect(patch.status).toBe(403)

    // A role whose permissions they hold is fine.
    expect((await post(['user-manager'])).status).toBe(201)
  })

  it('stops a manager from editing, resetting, disabling or deleting a user with more rights', async () => {
    const patch = (id: string, body: unknown) =>
      send(`/users/${id}`, { method: 'PATCH', cookie: manager, body })
    const reset = await patch(adminId, { credential: NEW_CREDENTIAL, currentKey: KEY })
    expect(reset.status).toBe(403)
    expect(code(reset)).toBe('forbidden')
    expect((await patch(adminId, { disabled: true })).status).toBe(403)
    expect((await patch(adminId, { email: 'mine@example.test' })).status).toBe(403)
    expect((await patch(adminId, { roles: [] })).status).toBe(403)
    expect((await send(`/users/${adminId}`, { method: 'DELETE', cookie: manager })).status).toBe(
      403,
    )
    const stored = await users.getByEmail('admin@example.test')
    expect(stored).toMatchObject({ disabled: false, roles: ['admin'] })
    // The old password still works, so the reset did not happen.
    const login = await app.request(
      `${API}/auth/login`,
      {
        method: 'POST',
        headers: { origin: SITE, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'admin@example.test', key: KEY }),
      },
      env,
    )
    expect(login.status).toBe(200)

    // A disabled admin holds no permissions, but their roles still count.
    await users.update(adminId, { disabled: true })
    expect((await patch(adminId, { disabled: false })).status).toBe(403)

    // A peer with no more rights than the manager can be managed.
    const [peerId] = await userWith('peer@example.test', ['user-manager'])
    const ok = await patch(peerId, {
      name: 'Peer',
      credential: NEW_CREDENTIAL,
      currentKey: KEY,
      disabled: true,
    })
    expect(ok.status).toBe(200)
    expect((await send(`/users/${peerId}`, { method: 'DELETE', cookie: manager })).status).toBe(204)
  })

  it('limits an admin-owned token narrowed to users.manage to what the token covers', async () => {
    const { token } = await tokens.create(adminId, { name: 'ops', permissions: ['users.manage'] })
    const assign = await send(`/users/${editorId}`, {
      method: 'PATCH',
      bearer: token,
      body: { roles: ['editor'] },
    })
    expect(assign.status).toBe(403)
    expect(code(assign)).toBe('forbidden')
    const create = await send('/users', {
      method: 'POST',
      bearer: token,
      body: { email: 'x@example.test', credential: CREDENTIAL, currentKey: KEY, roles: ['editor'] },
    })
    expect(create.status).toBe(403)
    expect(await users.getByEmail('x@example.test')).toBeNull()
  })

  it('stops a users.manage-only manager from changing or deleting the owner', async () => {
    const patch = await send(`/users/${ownerId}`, {
      method: 'PATCH',
      cookie: manager,
      body: { name: 'Renamed' },
    })
    expect(patch.status).toBe(403)
    expect(code(patch)).toBe('forbidden')
    const del = await send(`/users/${ownerId}`, { method: 'DELETE', cookie: manager })
    expect(del.status).toBe(403)
    expect(await users.get(ownerId)).toMatchObject({ name: null, roles: ['owner'] })
  })

  it('stops a manager without roles.manage from creating roles', async () => {
    const res = await send('/roles', {
      method: 'POST',
      cookie: manager,
      body: { id: 'readers', name: 'Readers', permissions: ['projects.read'] },
    })
    expect(res.status).toBe(403)
    // Listing roles needs roles.manage or users.manage.
    expect((await send('/roles', { cookie: manager })).status).toBe(200)
    const [, viewer] = await userWith('viewer@example.test', ['viewer'])
    expect((await send('/roles', { cookie: viewer })).status).toBe(403)
    expect((await send('/roles')).status).toBe(401)
  })

  it('lets a role manager create, edit and delete only roles they cover', async () => {
    await role('role-manager', ['roles.manage', 'projects.*'])
    const [, rm] = await userWith('rm@example.test', ['role-manager'])
    const create = (id: string, permissions: string[]) =>
      send('/roles', { method: 'POST', cookie: rm, body: { id, name: id, permissions } })

    const readers = await create('readers', ['projects.read'])
    expect(readers.status).toBe(201)
    expect(readers.body).toEqual({
      id: 'readers',
      name: 'readers',
      builtin: false,
      permissions: ['projects.read'],
    })
    expect((await create('projects-all', ['projects.*'])).status).toBe(201)
    expect(code(await create('mixed', ['users.manage', 'projects.read']))).toBe('forbidden')
    expect((await create('star', ['*'])).status).toBe(403)
    expect((await create('reads', ['*.read'])).status).toBe(403)
    expect((await create('cats', ['categories.*'])).status).toBe(403)
    expect(await roles.get('mixed')).toBeNull()

    const patch = (id: string, body: unknown) =>
      send(`/roles/${id}`, { method: 'PATCH', cookie: rm, body })
    const renamed = await patch('readers', { name: 'Readers', permissions: ['projects.update'] })
    expect(renamed.status).toBe(200)
    expect(renamed.body).toMatchObject({ name: 'Readers', permissions: ['projects.update'] })
    expect((await patch('readers', { permissions: ['users.manage'] })).status).toBe(403)
    // The editor role is not covered, so it cannot be edited, even down to covered permissions.
    expect((await patch('editor', { permissions: ['projects.read'] })).status).toBe(403)
    expect((await patch('editor', { name: 'Writer' })).status).toBe(403)
    expect((await roles.get('editor'))?.permissions).toContain('*.read')

    await role('managers', ['users.manage'])
    expect((await send('/roles/managers', { method: 'DELETE', cookie: rm })).status).toBe(403)
    expect((await send('/roles/readers', { method: 'DELETE', cookie: rm })).status).toBe(204)
    expect(await roles.get('readers')).toBeNull()
  })

  it('does not let a held "*.*" cover "<prefix>.*"', async () => {
    await role('odd', ['roles.manage', '*.*'])
    const [, odd] = await userWith('odd@example.test', ['odd'])
    const res = await send('/roles', {
      method: 'POST',
      cookie: odd,
      body: { id: 'projects-all', name: 'All projects', permissions: ['projects.*'] },
    })
    expect(res.status).toBe(403)
  })

  it('keeps the owner role to owners', async () => {
    const grant = await send(`/users/${editorId}`, {
      method: 'PATCH',
      cookie: admin,
      body: { roles: ['owner'] },
    })
    expect(grant.status).toBe(403)
    expect(code(grant)).toBe('forbidden')
    const create = await send('/users', {
      method: 'POST',
      cookie: admin,
      body: { email: 'o2@example.test', credential: CREDENTIAL, currentKey: KEY, roles: ['owner'] },
    })
    expect(create.status).toBe(403)

    const patchOwner = (body: unknown) =>
      send(`/users/${ownerId}`, { method: 'PATCH', cookie: admin, body })
    expect((await patchOwner({ disabled: true })).status).toBe(403)
    expect((await patchOwner({ name: 'Renamed' })).status).toBe(403)
    expect((await patchOwner({ credential: NEW_CREDENTIAL, currentKey: KEY })).status).toBe(403)
    expect((await patchOwner({ roles: ['admin'] })).status).toBe(403)
    expect((await send(`/users/${ownerId}`, { method: 'DELETE', cookie: admin })).status).toBe(403)
    expect(await users.get(ownerId)).toMatchObject({ disabled: false, roles: ['owner'] })
  })

  it('lets an owner create another owner', async () => {
    const res = await send('/users', {
      method: 'POST',
      cookie: owner,
      body: { email: 'o2@example.test', credential: CREDENTIAL, currentKey: KEY, roles: ['owner'] },
    })
    expect(res.status).toBe(201)
    expect(res.body.roles).toEqual(['owner'])
  })

  it('lets an owner grant and revoke owner, but not remove the last one', async () => {
    const demote = await send(`/users/${ownerId}`, {
      method: 'PATCH',
      cookie: owner,
      body: { roles: ['admin'] },
    })
    expect(demote.status).toBe(409)
    expect(code(demote)).toBe('conflict')
    const disable = await send(`/users/${ownerId}`, {
      method: 'PATCH',
      cookie: owner,
      body: { disabled: true },
    })
    expect(disable.status).toBe(409)

    // Owner status comes from the caller's roles, also for an API token.
    const { token } = await tokens.create(ownerId, { name: 'ops', permissions: ['*'] })
    const grant = await send(`/users/${adminId}`, {
      method: 'PATCH',
      bearer: token,
      body: { roles: ['admin', 'owner'] },
    })
    expect(grant.status).toBe(200)
    expect(grant.body.roles).toEqual(['admin', 'owner'])
    const revoke = await send(`/users/${adminId}`, {
      method: 'PATCH',
      cookie: owner,
      body: { roles: ['admin'] },
    })
    expect(revoke.status).toBe(200)
  })
})

describe('removing access takes effect immediately', () => {
  let editor: string
  let editorToken: string

  beforeEach(async () => {
    await users.setPassword(editorId, CREDENTIAL)
    editor = (await sessions.create(editorId)).token
    editorToken = (await tokens.create(editorId, { name: 'ci', permissions: ['projects.read'] }))
      .token
  })

  const me = (cookie: string) => send('/auth/me', { cookie })
  const read = (req: Req) => send('/collections/projects', req)

  it('rejects the session and token of a user who is disabled, demoted or reset', async () => {
    expect((await me(editor)).status).toBe(200)
    expect((await read({ cookie: editor })).status).toBe(200)
    expect((await read({ bearer: editorToken })).status).toBe(200)

    const patch = (body: unknown) =>
      send(`/users/${editorId}`, { method: 'PATCH', cookie: admin, body })
    expect((await patch({ disabled: true })).status).toBe(200)
    expect((await me(editor)).status).toBe(401)
    expect((await read({ bearer: editorToken })).status).toBe(401)

    // Re-enabled: the old session is gone for good, the token works again.
    expect((await patch({ disabled: false })).status).toBe(200)
    expect((await me(editor)).status).toBe(401)
    expect((await read({ bearer: editorToken })).status).toBe(200)

    editor = (await sessions.create(editorId)).token
    expect((await patch({ roles: [] })).status).toBe(200)
    expect(code(await read({ cookie: editor }))).toBe('forbidden')
    expect(code(await read({ bearer: editorToken }))).toBe('forbidden')

    expect((await patch({ roles: ['editor'] })).status).toBe(200)
    expect((await read({ cookie: editor })).status).toBe(200)
    expect((await patch({ credential: NEW_CREDENTIAL, currentKey: KEY })).status).toBe(200)
    expect((await me(editor)).status).toBe(401)
    expect((await read({ bearer: editorToken })).status).toBe(401)
    const login = await send('/auth/login', {
      method: 'POST',
      body: { email: 'editor@example.test', key: NEW_CREDENTIAL.key },
    })
    expect(login.status).toBe(200)
  })

  it('ends every session, token and passkey of a user an admin resets', async () => {
    const passkeys = new PasskeyStore(env.DB, now)
    await passkeys.add(
      editorId,
      { credentialId: 'cred-1', publicKey: 'pk', alg: -7, counter: 0 },
      'Laptop',
    )
    expect(await passkeys.listForUser(editorId)).toHaveLength(1)
    // Another user's token and passkey are left alone.
    const adminToken = (await tokens.create(adminId, { name: 'ops', permissions: ['*'] })).token
    await passkeys.add(
      adminId,
      { credentialId: 'cred-2', publicKey: 'pk', alg: -7, counter: 0 },
      'Key',
    )

    const res = await send(`/users/${editorId}`, {
      method: 'PATCH',
      cookie: admin,
      body: { credential: NEW_CREDENTIAL, currentKey: KEY },
    })
    expect(res.status).toBe(200)
    expect((await me(editor)).status).toBe(401)
    const byToken = await read({ bearer: editorToken })
    expect(byToken.status).toBe(401)
    expect(code(byToken)).toBe('unauthorized')
    expect((await tokens.list(editorId))[0]?.revokedAt).toBe(now())
    expect(await passkeys.listForUser(editorId)).toEqual([])

    expect((await read({ bearer: adminToken })).status).toBe(200)
    expect(await passkeys.listForUser(adminId)).toHaveLength(1)
  })

  it('keeps the tokens and passkeys of a user who changes their own password', async () => {
    const passkeys = new PasskeyStore(env.DB, now)
    await passkeys.add(
      editorId,
      { credentialId: 'cred-1', publicKey: 'pk', alg: -7, counter: 0 },
      'Laptop',
    )
    const changed = await send('/auth/password', {
      method: 'POST',
      cookie: editor,
      body: { currentKey: KEY, newSalt: TEST_SALT, newKey: NEW_CREDENTIAL.key },
    })
    expect(changed.status).toBe(204)
    expect((await read({ bearer: editorToken })).status).toBe(200)
    expect(await passkeys.listForUser(editorId)).toHaveLength(1)
  })

  it('rejects the session and token of a deleted user', async () => {
    expect((await send(`/users/${editorId}`, { method: 'DELETE', cookie: admin })).status).toBe(204)
    expect((await me(editor)).status).toBe(401)
    expect((await read({ bearer: editorToken })).status).toBe(401)
  })
})

describe('roles', () => {
  it('lists, creates, edits and deletes roles', async () => {
    const list = await send('/roles', { cookie: admin })
    expect(list.status).toBe(200)
    expect(list.body.map((r: { id: string }) => r.id)).toEqual([
      'admin',
      'editor',
      'owner',
      'viewer',
    ])
    const create = (body: unknown) => send('/roles', { method: 'POST', cookie: admin, body })
    expect(
      (await create({ id: 'authors', name: 'Authors', permissions: ['*.create'] })).status,
    ).toBe(201)
    expect((await create({ id: 'authors', name: 'Again', permissions: [] })).status).toBe(409)
    expect((await create({ id: 'Bad Id', name: '', permissions: 'x' })).status).toBe(422)
    expect((await create({ id: 'odd', name: 'Odd', permissions: [1] })).status).toBe(422)
    const long = await create({ id: 'long', name: 'n'.repeat(101), permissions: ['x'.repeat(201)] })
    expect(long.status).toBe(422)
    expect(code(long)).toBe('validation_failed')
    expect(long.body.error.details).toEqual([
      { path: 'name', code: 'max_length' },
      { path: 'permissions.0', code: 'max_length' },
    ])
    expect(code(await send('/roles', { method: 'POST', cookie: admin, raw: '[' }))).toBe(
      'bad_request',
    )

    const patch = (id: string, body: unknown) =>
      send(`/roles/${id}`, { method: 'PATCH', cookie: admin, body })
    expect((await patch('authors', { permissions: ['*.create', '*.update'] })).body).toMatchObject({
      permissions: ['*.create', '*.update'],
    })
    expect((await patch('authors', { permissions: [null] })).status).toBe(422)
    expect((await patch('owner', { permissions: ['projects.read'] })).status).toBe(400)
    expect((await patch('nope', { name: 'x' })).status).toBe(404)

    expect((await send('/roles/editor', { method: 'DELETE', cookie: admin })).status).toBe(400)
    expect((await send('/roles/nope', { method: 'DELETE', cookie: admin })).status).toBe(404)
    expect((await send('/roles/authors', { method: 'DELETE', cookie: admin })).status).toBe(204)
  })

  it('needs roles.manage to change roles', async () => {
    const [, viewer] = await userWith('viewer@example.test', ['viewer'])
    const body = { id: 'x', name: 'x', permissions: [] }
    expect((await send('/roles', { method: 'POST', cookie: viewer, body })).status).toBe(403)
    expect(
      (await send('/roles/viewer', { method: 'PATCH', cookie: viewer, body: { name: 'V' } }))
        .status,
    ).toBe(403)
    expect((await send('/roles/viewer', { method: 'DELETE', cookie: viewer })).status).toBe(403)
    expect((await send('/roles', { method: 'POST', body })).status).toBe(401)
  })
})

describe('editing implies reading', () => {
  it('lets update permission read a non-public collection', async () => {
    await role('updater', ['projects.update'])
    const [, updater] = await userWith('updater@example.test', ['updater'])
    const created = await send('/collections/projects', {
      method: 'POST',
      cookie: admin,
      body: { data: {}, locales: { en: { title: 'Hello' } } },
    })
    expect(created.status).toBe(201)
    const { id } = created.body

    expect((await send('/collections/projects', { cookie: updater })).status).toBe(200)
    expect((await send(`/collections/projects/${id}`, { cookie: updater })).status).toBe(200)

    await role('publisher', ['projects.publish'])
    const [, publisher] = await userWith('publisher@example.test', ['publisher'])
    expect((await send('/collections/projects', { cookie: publisher })).status).toBe(200)

    await role('other', ['categories.update'])
    const [, other] = await userWith('other@example.test', ['other'])
    expect((await send('/collections/projects', { cookie: other })).status).toBe(403)
  })
})
