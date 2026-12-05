import { type Context, Hono } from 'hono'
import type { NilpressAppEnv } from '../app'
import { type Credential, checkCredential, pepperOf } from '../auth/password'
import { covers, type Principal } from '../auth/principal'
import { type Role, RoleStore } from '../auth/roles'
import { SessionStore } from '../auth/sessions'
import { type User, UserStore, type UserUpdateInput } from '../auth/users'
import type { ResolvedConfig } from '../content/resolve'
import { jsonBody } from './body'
import { ApiError } from './errors'
import { requirePermission } from './permissions'
import { confirmPassword } from './reauth'

type Ctx = Context<NilpressAppEnv>
type Caller = Extract<Principal, { kind: 'user' | 'token' }>

export type AdminRoutesOptions = { now: () => string }

const OWNER = 'owner'

/** 403 `forbidden` with a `details.reason`: `owner_only` or `permission_not_held`. */
const forbidden = (message: string, reason: 'owner_only' | 'permission_not_held') =>
  new ApiError('forbidden', message, { details: { reason } })

/** 400 for an action a user may not take on their own account. */
const selfAction = (message: string) =>
  new ApiError('bad_request', message, { details: { reason: 'self_action' } })

/** The signed-in caller holding any of `permission`: 401 when anonymous, else 403 without. */
function requireCaller(c: Ctx, permission: string | readonly string[]): Caller {
  const principal = c.get('principal')
  requirePermission(principal, permission)
  return principal
}

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string')

/**
 * Escalation rule: a caller may only hand out, take away or edit permissions they hold
 * themselves (see `covers`).
 */
function requireCovered(caller: Caller, permissions: Iterable<string>): void {
  for (const permission of permissions) {
    if (!covers(caller, permission)) {
      throw forbidden(
        `You cannot manage permission "${permission}" without holding it`,
        'permission_not_held',
      )
    }
  }
}

/** The union of the permissions of these roles; unknown ids add nothing. */
function permissionsOfRoles(all: Role[], roleIds: Iterable<string>): Set<string> {
  const byId = new Map(all.map((r) => [r.id, r.permissions]))
  const out = new Set<string>()
  for (const id of roleIds) for (const p of byId.get(id) ?? []) out.add(p)
  return out
}

/** Owner rule: whether the caller's user holds `owner`, for session and token callers alike. */
async function holdsOwner(users: UserStore, caller: Caller): Promise<boolean> {
  return (await users.get(caller.id))?.roles.includes(OWNER) ?? false
}

/**
 * Guards a change to `target` (PATCH or DELETE): an owner can only be touched by an owner,
 * and every permission the target holds through their roles (disabled or not) must be covered.
 */
async function requireCanManageUser(
  users: UserStore,
  allRoles: Role[],
  caller: Caller,
  target: User,
): Promise<void> {
  if (target.roles.includes(OWNER) && !(await holdsOwner(users, caller))) {
    throw forbidden('Only an owner can change an owner', 'owner_only')
  }
  requireCovered(caller, permissionsOfRoles(allRoles, target.roles))
}

/**
 * Guards setting a user's roles from `before` to `after`: granting or revoking `owner` needs an
 * owner, and every permission of the new roles must be covered. Malformed `after` is left to
 * the store's validation.
 */
async function requireCanAssignRoles(
  users: UserStore,
  allRoles: Role[],
  caller: Caller,
  before: string[],
  after: unknown,
): Promise<void> {
  if (!isStringArray(after)) return
  if (before.includes(OWNER) !== after.includes(OWNER) && !(await holdsOwner(users, caller))) {
    throw forbidden('Only an owner can grant or revoke the owner role', 'owner_only')
  }
  requireCovered(caller, permissionsOfRoles(allRoles, after))
}

/**
 * Checks the `credential` of a request (the client-derived key of the new password and its
 * salt) up front, so an invalid one changes nothing else. The password policy is the client's
 * to enforce: the server never sees the password.
 */
function requireCredential(value: unknown): Credential {
  const issues: { path: string; code: string }[] = []
  if (value === undefined) issues.push({ path: 'credential', code: 'required' })
  const credential = value === undefined ? null : checkCredential(value, 'credential', issues)
  if (credential === null)
    throw new ApiError('validation_failed', 'Invalid user', { details: issues })
  return credential
}

/**
 * The users and roles admin API (`/users`, `/roles`). Mount under `/api/v1`; expects the
 * `principal` variable to be set.
 */
export function adminRoutes(
  config: ResolvedConfig,
  opts: AdminRoutesOptions,
): Hono<NilpressAppEnv> {
  const { now } = opts
  const routes = new Hono<NilpressAppEnv>()
  const userStore = (c: Ctx) => new UserStore(c.env.DB, config.auth, now)
  const roleStore = (c: Ctx) => new RoleStore(c.env.DB, now)

  /** The caller, who must hold `users.manage`, with the stores a user route needs. */
  const usersContext = (c: Ctx) => {
    const caller = requireCaller(c, 'users.manage')
    return { caller, users: userStore(c), roles: roleStore(c) }
  }

  /** The user named by the path, or 404. */
  const targetOf = async (c: Ctx, users: UserStore): Promise<User> => {
    const target = await users.get(c.req.param('id') ?? '')
    if (target === null) throw new ApiError('not_found', 'User not found')
    return target
  }

  routes.get('/users', async (c) => {
    const { users } = usersContext(c)
    return c.json(await users.list())
  })

  routes.get('/users/:id', async (c) => {
    const { users } = usersContext(c)
    return c.json(await targetOf(c, users))
  })

  routes.post('/users', async (c) => {
    const { caller, users, roles } = usersContext(c)
    const body = await jsonBody(c)
    await requireCanAssignRoles(users, await roles.list(), caller, [], body.roles)
    const credential = requireCredential(body.credential)
    // A new account is a lasting credential: a stolen session or token alone must not add one.
    await confirmPassword(c, caller.id, body.currentKey, now)
    // The store validates the other fields' types.
    const user = await users.create(
      {
        email: body.email as string,
        name: (body.name ?? null) as string | null,
        credential,
        roles: body.roles as string[],
      },
      { pepper: pepperOf(c.env) },
    )
    c.get('emit')({ type: 'user.changed', id: user.id, actor: caller.id, action: 'create' })
    return c.json(user, 201)
  })

  routes.patch('/users/:id', async (c) => {
    const { caller, users, roles } = usersContext(c)
    const body = await jsonBody(c)
    // A reset asks for the caller's own password, not the target's, so the caller's own one
    // changes through /auth/password only, which also needs a session.
    if (c.req.param('id') === caller.id && body.credential !== undefined) {
      throw selfAction('Use /api/v1/auth/password to change your own password')
    }
    const target = await targetOf(c, users)
    const allRoles = await roles.list()
    await requireCanManageUser(users, allRoles, caller, target)
    if (body.roles !== undefined) {
      await requireCanAssignRoles(users, allRoles, caller, target.roles, body.roles)
    }
    const credential = body.credential === undefined ? null : requireCredential(body.credential)
    // A reset takes over the account: a stolen session or token alone must not do it.
    if (credential !== null) await confirmPassword(c, caller.id, body.currentKey, now)

    const input: UserUpdateInput = {}
    if (body.email !== undefined) input.email = body.email as string
    if (body.name !== undefined) input.name = body.name as string | null
    if (body.disabled !== undefined) input.disabled = body.disabled as boolean
    if (body.roles !== undefined) input.roles = body.roles as string[]
    if (Object.keys(input).length > 0) await users.update(target.id, input)
    // A reset is account recovery: it also ends every session, revokes every API token and
    // deletes every passkey. A disable ends every session only; API tokens are kept, as the
    // resolver refuses them for a disabled user and their permissions follow the user's roles.
    if (credential !== null) {
      await users.resetPassword(target.id, credential, { pepper: pepperOf(c.env) })
    } else if (input.disabled === true) {
      await new SessionStore(c.env.DB, config.auth, now).deleteForUser(target.id)
    }
    c.get('emit')({ type: 'user.changed', id: target.id, actor: caller.id, action: 'update' })
    return c.json(await targetOf(c, users))
  })

  routes.delete('/users/:id', async (c) => {
    const { caller, users, roles } = usersContext(c)
    if (c.req.param('id') === caller.id) {
      throw selfAction('You cannot delete yourself')
    }
    const target = await targetOf(c, users)
    await requireCanManageUser(users, await roles.list(), caller, target)
    await users.delete(target.id)
    c.get('emit')({ type: 'user.changed', id: target.id, actor: caller.id, action: 'delete' })
    return c.body(null, 204)
  })

  /** The caller, who must hold `roles.manage`, with the role store. */
  const rolesContext = (c: Ctx) => {
    const caller = requireCaller(c, 'roles.manage')
    return { caller, roles: roleStore(c) }
  }

  /** The role named by the path, or 404. */
  const roleOf = async (c: Ctx, roles: RoleStore): Promise<Role> => {
    const role = await roles.get(c.req.param('id') ?? '')
    if (role === null) throw new ApiError('not_found', 'Role not found')
    return role
  }

  routes.get('/roles', async (c) => {
    requirePermission(c.get('principal'), ['roles.manage', 'users.manage'])
    return c.json(await roleStore(c).list())
  })

  routes.post('/roles', async (c) => {
    const { caller, roles } = rolesContext(c)
    const body = await jsonBody(c)
    if (isStringArray(body.permissions)) requireCovered(caller, body.permissions)
    const role = await roles.create({
      id: body.id as string,
      name: body.name as string,
      permissions: body.permissions as string[],
    })
    c.get('emit')({ type: 'role.changed', id: role.id, actor: caller.id, action: 'create' })
    return c.json(role, 201)
  })

  routes.patch('/roles/:id', async (c) => {
    const { caller, roles } = rolesContext(c)
    const body = await jsonBody(c)
    const role = await roleOf(c, roles)
    requireCovered(caller, role.permissions)
    if (isStringArray(body.permissions)) requireCovered(caller, body.permissions)
    const input: { name?: string; permissions?: string[] } = {}
    if (body.name !== undefined) input.name = body.name as string
    if (body.permissions !== undefined) input.permissions = body.permissions as string[]
    const updated = await roles.update(role.id, input)
    c.get('emit')({ type: 'role.changed', id: role.id, actor: caller.id, action: 'update' })
    return c.json(updated)
  })

  routes.delete('/roles/:id', async (c) => {
    const { caller, roles } = rolesContext(c)
    const role = await roleOf(c, roles)
    requireCovered(caller, role.permissions)
    await roles.delete(role.id)
    c.get('emit')({ type: 'role.changed', id: role.id, actor: caller.id, action: 'delete' })
    return c.body(null, 204)
  })

  return routes
}
