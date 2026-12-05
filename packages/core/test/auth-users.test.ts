import { env } from 'cloudflare:test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthConfig } from '../src/auth/config'
import { checkVerifier } from '../src/auth/password'
import { BUILTIN_ROLES, RoleStore } from '../src/auth/roles'
import { SessionStore } from '../src/auth/sessions'
import { UserStore } from '../src/auth/users'
import { resolveConfig } from '../src/content/resolve'
import { RepoError } from '../src/content/types'
import { TEST_SALT, testCredential, testKey } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const cfg = resolveConfig(testConfig)
const auth: AuthConfig = { sessionIdleDays: 7, sessionMaxDays: 30 }
const now = () => '2026-11-28T00:00:00.000Z'
const PASSWORD = 'long-enough-pass'
const CREDENTIAL = await testCredential(PASSWORD)
const EDITOR_PERMS = ['*.read', '*.create', '*.update', '*.publish', 'media.*']

let roles: RoleStore
let users: UserStore

beforeEach(async () => {
  await resetContent(env.DB, cfg)
  roles = new RoleStore(env.DB, now)
  users = new UserStore(env.DB, auth, now)
  await roles.seedBuiltins()
})

async function rejection(p: Promise<unknown>): Promise<RepoError> {
  try {
    await p
  } catch (e) {
    if (e instanceof RepoError) return e
    throw e
  }
  throw new Error('expected a RepoError')
}

const count = async (sql: string, ...binds: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...binds)
    .first<number>('n')) as number

describe('RoleStore', () => {
  it('seeds the built-in roles idempotently', async () => {
    await roles.seedBuiltins()
    const list = await roles.list()
    expect(list.map((r) => r.id).sort()).toEqual(['admin', 'editor', 'owner', 'viewer'])
    expect(list.every((r) => r.builtin)).toBe(true)
    const editor = await roles.get('editor')
    expect(editor?.permissions.sort()).toEqual([...EDITOR_PERMS].sort())
    expect(BUILTIN_ROLES.map((r) => r.id)).toEqual(['owner', 'admin', 'editor', 'viewer'])
  })

  it('keeps edits to built-in roles when re-seeding', async () => {
    await roles.update('editor', { name: 'Writer', permissions: ['*.read'] })
    await roles.seedBuiltins()
    const editor = await roles.get('editor')
    expect(editor).toMatchObject({ name: 'Writer', builtin: true, permissions: ['*.read'] })
  })

  it('creates, updates and deletes a custom role', async () => {
    const created = await roles.create({
      id: 'reviewer',
      name: 'Reviewer',
      permissions: ['projects.read', 'projects.publish'],
    })
    expect(created).toEqual({
      id: 'reviewer',
      name: 'Reviewer',
      builtin: false,
      permissions: ['projects.publish', 'projects.read'],
    })
    const updated = await roles.update('reviewer', { permissions: ['projects.*'] })
    expect(updated.permissions).toEqual(['projects.*'])
    expect(updated.name).toBe('Reviewer')
    await roles.delete('reviewer')
    expect(await roles.get('reviewer')).toBeNull()
    expect(
      await count('SELECT count(*) AS n FROM np_role_permissions WHERE role_id = ?', 'reviewer'),
    ).toBe(0)
  })

  it('caps role names at 100 and permissions at 200 characters', async () => {
    const longName = 'n'.repeat(101)
    const longPermission = `projects.${'p'.repeat(192)}`
    const e = await rejection(
      roles.create({ id: 'long', name: longName, permissions: [longPermission] }),
    )
    expect(e.code).toBe('validation_failed')
    expect(e.details).toEqual([
      { path: 'name', code: 'max_length' },
      { path: 'permissions.0', code: 'max_length' },
    ])
    const u = await rejection(roles.update('editor', { name: longName }))
    expect(u.details).toEqual([{ path: 'name', code: 'max_length' }])
    expect(
      await roles.create({
        id: 'max',
        name: 'n'.repeat(100),
        permissions: [longPermission.slice(1)],
      }),
    ).toMatchObject({ id: 'max' })
  })

  it('rejects a duplicate role id with conflict', async () => {
    expect((await rejection(roles.create({ id: 'editor', name: 'X', permissions: [] }))).code).toBe(
      'conflict',
    )
  })

  it('rejects invalid role ids and permissions', async () => {
    for (const id of ['Bad', 'a b']) {
      const e = await rejection(roles.create({ id, name: 'X', permissions: [] }))
      expect(e.code).toBe('validation_failed')
    }
    const e = await rejection(roles.create({ id: 'ok', name: 'X', permissions: ['DROP TABLE'] }))
    expect(e.code).toBe('validation_failed')
    expect(e.details).toEqual([{ path: 'permissions.0', code: 'pattern' }])
    const u = await rejection(roles.update('editor', { permissions: ['DROP TABLE'] }))
    expect(u.code).toBe('validation_failed')
  })

  it('protects built-in roles', async () => {
    expect((await rejection(roles.delete('viewer'))).code).toBe('bad_request')
    expect((await rejection(roles.update('owner', { permissions: ['*.read'] }))).code).toBe(
      'bad_request',
    )
    expect((await roles.update('owner', { name: 'Site owner' })).name).toBe('Site owner')
    expect((await rejection(roles.update('nope', { name: 'X' }))).code).toBe('not_found')
    expect((await rejection(roles.delete('nope'))).code).toBe('not_found')
  })

  it('removes user assignments when a role is deleted', async () => {
    await roles.create({ id: 'reviewer', name: 'Reviewer', permissions: ['projects.read'] })
    const u = await users.create({ email: 'r@example.test', roles: ['reviewer', 'viewer'] })
    await roles.delete('reviewer')
    expect((await users.get(u.id))?.roles).toEqual(['viewer'])
  })
})

describe('UserStore', () => {
  it('normalizes the email and never returns the hash', async () => {
    const u = await users.create({
      email: ' Ann@Example.TEST ',
      credential: CREDENTIAL,
      roles: ['editor'],
    })
    expect(u).toEqual({
      id: u.id,
      email: 'ann@example.test',
      name: null,
      disabled: false,
      roles: ['editor'],
      createdAt: now(),
      updatedAt: now(),
    })
    expect(await users.get(u.id)).toEqual(u)
    expect(await users.list()).toEqual([u])
    const byEmail = await users.getByEmail('  ANN@example.test')
    expect(byEmail).toMatchObject({ id: u.id, email: 'ann@example.test' })
    expect(await checkVerifier(CREDENTIAL.key, byEmail?.passwordHash as string)).toBe('ok')
    expect(await users.getByEmail('nobody@example.test')).toBeNull()
  })

  it('rejects a duplicate email with conflict', async () => {
    await users.create({ email: 'ann@example.test', credential: CREDENTIAL, roles: ['editor'] })
    const e = await rejection(
      users.create({ email: 'ANN@example.test', credential: CREDENTIAL, roles: [] }),
    )
    expect(e.code).toBe('conflict')
    const other = await users.create({ email: 'bob@example.test', roles: [] })
    expect((await rejection(users.update(other.id, { email: 'ann@example.test' }))).code).toBe(
      'conflict',
    )
  })

  it('validates email, credential and roles', async () => {
    const bad = await rejection(users.create({ email: 'not-an-email', roles: [] }))
    expect(bad.code).toBe('validation_failed')
    expect(bad.details).toEqual([{ path: 'email', code: 'pattern' }])
    const malformed = await rejection(
      users.create({
        email: 'a@example.test',
        credential: { salt: 'short', key: CREDENTIAL.key },
        roles: [],
      }),
    )
    expect(malformed.details).toEqual([{ path: 'credential.salt', code: 'format' }])
    const role = await rejection(users.create({ email: 'a@example.test', roles: ['ghost'] }))
    expect(role.code).toBe('validation_failed')
    expect(role.details).toEqual([{ path: 'roles.0', code: 'unknown_role' }])
    expect(await count('SELECT count(*) AS n FROM np_users')).toBe(0)
  })

  it('computes effective permissions, empty when disabled or unknown', async () => {
    const u = await users.create({
      email: 'ed@example.test',
      credential: CREDENTIAL,
      roles: ['editor'],
    })
    expect([...(await users.permissionsOf(u.id))].sort()).toEqual([...EDITOR_PERMS].sort())
    const disabled = await users.update(u.id, { disabled: true })
    expect(disabled.disabled).toBe(true)
    expect((await users.permissionsOf(u.id)).size).toBe(0)
    expect((await users.permissionsOf('nobody')).size).toBe(0)
    const none = await users.create({ email: 'none@example.test', roles: [] })
    expect((await users.permissionsOf(none.id)).size).toBe(0)
  })

  it('unions permissions across roles', async () => {
    await roles.create({ id: 'media', name: 'Media', permissions: ['media.*', 'forms.read'] })
    const u = await users.create({ email: 'v@example.test', roles: ['viewer', 'media'] })
    expect([...(await users.permissionsOf(u.id))].sort()).toEqual([
      '*.read',
      'forms.read',
      'media.*',
    ])
  })

  it('updates name and roles', async () => {
    const u = await users.create({ email: 'v@example.test', roles: ['viewer'] })
    const later = () => '2026-11-29T00:00:00.000Z'
    const updated = await new UserStore(env.DB, auth, later).update(u.id, {
      name: 'Vee',
      roles: ['editor', 'viewer'],
    })
    expect(updated).toMatchObject({ name: 'Vee', roles: ['editor', 'viewer'], updatedAt: later() })
    expect((await rejection(users.update(u.id, { roles: ['ghost'] }))).code).toBe(
      'validation_failed',
    )
    expect((await rejection(users.update('nope', { name: 'X' }))).code).toBe('not_found')
  })

  it('sets a password, peppered or not, and rewrites one peppered', async () => {
    const u = await users.create({ email: 'p@example.test', roles: [] })
    const hashOf = async () => (await users.getByEmail('p@example.test'))?.passwordHash as string
    expect(await hashOf()).toBeNull()
    const bad = { salt: TEST_SALT, key: 'short' }
    expect((await rejection(users.setPassword(u.id, bad))).details).toEqual([
      { path: 'credential.key', code: 'format' },
    ])
    await users.setPassword(u.id, CREDENTIAL)
    const plain = await hashOf()
    expect(plain).toMatch(/^pbkdf2c-sha256\$600000\$/)
    expect(await checkVerifier(CREDENTIAL.key, plain)).toBe('ok')
    expect(await checkVerifier(await testKey('wrong password'), plain)).toBe('mismatch')

    await users.setPassword(u.id, CREDENTIAL, { pepper: 'pepper' })
    const peppered = await hashOf()
    expect(peppered).toMatch(/^pbkdf2c-sha256-p\$600000\$/)
    expect(await checkVerifier(CREDENTIAL.key, peppered, 'pepper')).toBe('ok')

    // The rewrite applies only to the hash it was computed from.
    await users.rehashStatement(u.id, 'not-the-current-hash', plain).run()
    expect(await hashOf()).toBe(peppered)
    await users.rehashStatement(u.id, peppered, plain).run()
    expect(await hashOf()).toBe(plain)
    expect((await rejection(users.setPassword('nope', CREDENTIAL))).code).toBe('not_found')
  })

  it('ends the other sessions of a self-service change in the same batch', async () => {
    const u = await users.create({ email: 'p@example.test', roles: [] })
    const sessions = new SessionStore(env.DB, auth, now)
    const kept = await sessions.create(u.id)
    const ended = await sessions.create(u.id)
    await users.setPassword(u.id, CREDENTIAL, { keepSession: kept.token })
    expect(await sessions.resolve(kept.token)).toEqual({ userId: u.id })
    expect(await sessions.resolve(ended.token)).toBeNull()
  })

  it('deletes a user with their roles, sessions, tokens and passkeys', async () => {
    const u = await users.create({ email: 'd@example.test', roles: ['editor', 'viewer'] })
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO np_sessions (token_hash, user_id, created_at, last_seen_at, expires_at, absolute_expires_at)
         VALUES ('h1', ?, 'x', 'x', 'x', 'x')`,
      ).bind(u.id),
      env.DB.prepare(
        `INSERT INTO np_api_tokens (id, user_id, name, secret_hash, permissions, created_at)
         VALUES ('t1', ?, 'ci', 's1', '[]', 'x')`,
      ).bind(u.id),
      env.DB.prepare(
        `INSERT INTO np_passkeys (id, user_id, public_key, alg, counter, created_at)
         VALUES ('k1', ?, 'pk', -7, 0, 'x')`,
      ).bind(u.id),
    ])
    await users.delete(u.id)
    expect(await users.get(u.id)).toBeNull()
    for (const table of ['np_user_roles', 'np_sessions', 'np_api_tokens', 'np_passkeys']) {
      expect(await count(`SELECT count(*) AS n FROM ${table} WHERE user_id = ?`, u.id)).toBe(0)
    }
    expect((await rejection(users.delete(u.id))).code).toBe('not_found')
  })

  describe('last owner protection', () => {
    it('refuses to demote, disable or delete the only enabled owner', async () => {
      const owner = await users.create({ email: 'o@example.test', roles: ['owner'] })
      const writes = [
        () => users.update(owner.id, { roles: ['admin'] }),
        () => users.update(owner.id, { disabled: true }),
        () => users.update(owner.id, { name: 'Renamed', roles: [] }),
        () => users.delete(owner.id),
      ]
      for (const write of writes) {
        const e = await rejection(write())
        expect(e.code).toBe('conflict')
        expect(e.message).toBe('At least one enabled owner is required')
        // The batch rolled back: the owner is unchanged.
        expect(await users.get(owner.id)).toEqual(owner)
      }
    })

    it('counts only enabled owners', async () => {
      const a = await users.create({ email: 'a@example.test', roles: ['owner'] })
      const b = await users.create({ email: 'b@example.test', roles: ['owner'] })
      await users.update(b.id, { disabled: true })
      expect((await rejection(users.update(a.id, { roles: ['admin'] }))).code).toBe('conflict')
    })

    it('allows demoting one of two owners, then protects the other', async () => {
      const a = await users.create({ email: 'a@example.test', roles: ['owner'] })
      const b = await users.create({ email: 'b@example.test', roles: ['owner'] })
      expect((await users.update(a.id, { roles: ['admin'] })).roles).toEqual(['admin'])
      expect((await rejection(users.delete(b.id))).code).toBe('conflict')
      expect(await users.update(b.id, { name: 'Still owner' })).toMatchObject({ roles: ['owner'] })
    })

    it('lets only one of two concurrent demotions of the last two owners through', async () => {
      const a = await users.create({ email: 'a@example.test', roles: ['owner'] })
      const b = await users.create({ email: 'b@example.test', roles: ['owner'] })
      const results = await Promise.allSettled([
        users.update(a.id, { roles: ['admin'] }),
        users.update(b.id, { roles: ['admin'] }),
      ])
      const rejected = results.filter((r) => r.status === 'rejected')
      expect(rejected).toHaveLength(1)
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'conflict' })
      const owners = (await users.list()).filter((u) => !u.disabled && u.roles.includes('owner'))
      expect(owners).toHaveLength(1)
    })

    it('guards a write planned on a stale read that missed the target becoming an owner', async () => {
      // A concurrent request promoted `b` and demoted `a` after this write read `b`.
      const a = await users.create({ email: 'a@example.test', roles: ['owner'] })
      const b = await users.create({ email: 'b@example.test', roles: ['admin'] })
      const stale = await users.get(b.id)
      await users.update(b.id, { roles: ['owner'] })
      await users.update(a.id, { roles: ['admin'] })
      const get = vi.spyOn(users, 'get')
      for (const write of [
        () => users.update(b.id, { disabled: true }),
        () => users.update(b.id, { roles: ['admin'] }),
        () => users.delete(b.id),
      ]) {
        get.mockResolvedValueOnce(stale)
        expect((await rejection(write())).code).toBe('conflict')
      }
      get.mockRestore()
      expect(await users.get(b.id)).toMatchObject({ disabled: false, roles: ['owner'] })
    })

    it('does not block writes on a database without owners', async () => {
      const ed = await users.create({ email: 'e@example.test', roles: ['editor'] })
      expect((await users.update(ed.id, { disabled: true, roles: [] })).disabled).toBe(true)
      await users.delete(ed.id)
      expect(await users.get(ed.id)).toBeNull()
    })
  })
})
