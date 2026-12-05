import { RepoError } from '../content/types'
import { permissionIssue } from './permission'

export { permissionIssue }

export type BuiltinRoleId = 'owner' | 'admin' | 'editor' | 'viewer'

export const BUILTIN_ROLES: readonly {
  id: BuiltinRoleId
  name: string
  permissions: readonly string[]
}[] = Object.freeze([
  { id: 'owner', name: 'Owner', permissions: ['*'] },
  { id: 'admin', name: 'Admin', permissions: ['*'] },
  {
    id: 'editor',
    name: 'Editor',
    permissions: ['*.read', '*.create', '*.update', '*.publish', 'media.*'],
  },
  { id: 'viewer', name: 'Viewer', permissions: ['*.read'] },
] as const)

export type Role = { id: string; name: string; builtin: boolean; permissions: string[] }

type Issue = { path: string; code: string }
type RoleRow = { id: string; name: string | null; builtin: number | null }
type PermissionRow = { role_id: string; permission: string }

const ROLE_ID = /^[a-z][a-z0-9-]{0,62}$/
const ROLE_NAME_MAX = 100

function checkName(name: unknown, issues: Issue[]): void {
  if (typeof name !== 'string') issues.push({ path: 'name', code: 'type' })
  else if (name.trim() === '') issues.push({ path: 'name', code: 'required' })
  else if (name.length > ROLE_NAME_MAX) issues.push({ path: 'name', code: 'max_length' })
}

function checkPermissions(permissions: unknown, issues: Issue[]): void {
  if (!Array.isArray(permissions)) {
    issues.push({ path: 'permissions', code: 'type' })
    return
  }
  permissions.forEach((p, i) => {
    const code = typeof p === 'string' ? permissionIssue(p) : 'pattern'
    if (code !== null) issues.push({ path: `permissions.${i}`, code })
  })
}

function throwIfInvalid(issues: Issue[]): void {
  if (issues.length > 0) throw new RepoError('validation_failed', 'Invalid role', issues)
}

/**
 * The statements that insert missing built-in roles, as plain SQL and params so they can be
 * run through D1 bindings or rendered for `wrangler d1 execute`.
 */
export function seedBuiltinStatements(ts: string): { sql: string; params: unknown[] }[] {
  const stmts: { sql: string; params: unknown[] }[] = []
  for (const role of BUILTIN_ROLES) {
    // Permissions go in only while the role row is still absent, so re-seeding never
    // restores a permission that was removed from an edited built-in.
    for (const permission of role.permissions) {
      stmts.push({
        sql:
          'INSERT OR IGNORE INTO np_role_permissions (role_id, permission) ' +
          'SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM np_roles WHERE id = ?1)',
        params: [role.id, permission],
      })
    }
    stmts.push({
      sql:
        'INSERT OR IGNORE INTO np_roles (id, name, builtin, created_at, updated_at) ' +
        'VALUES (?, ?, 1, ?, ?)',
      params: [role.id, role.name, ts, ts],
    })
  }
  return stmts
}

/** Roles and their permissions (`np_roles`, `np_role_permissions`). */
export class RoleStore {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => string,
  ) {}

  /** Insert missing built-in roles. Existing ones, edited or not, are left alone. */
  async seedBuiltins(): Promise<void> {
    const stmts = seedBuiltinStatements(this.now()).map(({ sql, params }) =>
      this.db.prepare(sql).bind(...params),
    )
    await this.db.batch(stmts)
  }

  async list(): Promise<Role[]> {
    const [roles, perms] = await this.db.batch([
      this.db.prepare('SELECT id, name, builtin FROM np_roles ORDER BY id'),
      this.db.prepare('SELECT role_id, permission FROM np_role_permissions ORDER BY permission'),
    ])
    const byRole = new Map<string, string[]>()
    for (const p of (perms?.results ?? []) as PermissionRow[]) {
      const list = byRole.get(p.role_id) ?? []
      list.push(p.permission)
      byRole.set(p.role_id, list)
    }
    return ((roles?.results ?? []) as RoleRow[]).map((r) => toRole(r, byRole.get(r.id) ?? []))
  }

  async get(id: string): Promise<Role | null> {
    const [roles, perms] = await this.db.batch([
      this.db.prepare('SELECT id, name, builtin FROM np_roles WHERE id = ?').bind(id),
      this.db
        .prepare(
          'SELECT role_id, permission FROM np_role_permissions WHERE role_id = ? ORDER BY permission',
        )
        .bind(id),
    ])
    const row = (roles?.results ?? [])[0] as RoleRow | undefined
    if (!row) return null
    return toRole(
      row,
      ((perms?.results ?? []) as PermissionRow[]).map((p) => p.permission),
    )
  }

  async create(input: { id: string; name: string; permissions: string[] }): Promise<Role> {
    const issues: Issue[] = []
    if (typeof input.id !== 'string' || !ROLE_ID.test(input.id)) {
      issues.push({ path: 'id', code: 'pattern' })
    }
    checkName(input.name, issues)
    checkPermissions(input.permissions, issues)
    throwIfInvalid(issues)

    const ts = this.now()
    const permissions = [...new Set(input.permissions)]
    try {
      await this.db.batch([
        this.db
          .prepare(
            'INSERT INTO np_roles (id, name, builtin, created_at, updated_at) VALUES (?, ?, 0, ?, ?)',
          )
          .bind(input.id, input.name, ts, ts),
        ...this.permissionInserts(input.id, permissions),
      ])
    } catch (e) {
      if (e instanceof Error && e.message.includes('UNIQUE constraint failed: np_roles.id')) {
        throw new RepoError('conflict', `Role "${input.id}" already exists`, {
          reason: 'role_exists',
        })
      }
      throw e
    }
    return { id: input.id, name: input.name, builtin: false, permissions: permissions.sort() }
  }

  async update(id: string, input: { name?: string; permissions?: string[] }): Promise<Role> {
    const current = await this.get(id)
    if (!current) throw new RepoError('not_found', 'Role not found')
    if (id === 'owner' && input.permissions !== undefined) {
      throw new RepoError('bad_request', 'The owner role permissions cannot be edited')
    }
    const issues: Issue[] = []
    if (input.name !== undefined) checkName(input.name, issues)
    if (input.permissions !== undefined) checkPermissions(input.permissions, issues)
    throwIfInvalid(issues)

    const name = input.name ?? current.name
    const stmts = [
      this.db
        .prepare('UPDATE np_roles SET name = ?, updated_at = ? WHERE id = ?')
        .bind(name, this.now(), id),
    ]
    let permissions = current.permissions
    if (input.permissions !== undefined) {
      permissions = [...new Set(input.permissions)].sort()
      stmts.push(
        this.db.prepare('DELETE FROM np_role_permissions WHERE role_id = ?').bind(id),
        ...this.permissionInserts(id, permissions),
      )
    }
    await this.db.batch(stmts)
    return { ...current, name, permissions }
  }

  /** Delete a custom role and every assignment of it to a user. */
  async delete(id: string): Promise<void> {
    const current = await this.get(id)
    if (!current) throw new RepoError('not_found', 'Role not found')
    if (current.builtin) throw new RepoError('bad_request', 'Built-in roles cannot be deleted')
    await this.db.batch([
      this.db.prepare('DELETE FROM np_user_roles WHERE role_id = ?').bind(id),
      this.db.prepare('DELETE FROM np_role_permissions WHERE role_id = ?').bind(id),
      this.db.prepare('DELETE FROM np_roles WHERE id = ?').bind(id),
    ])
  }

  private permissionInserts(roleId: string, permissions: string[]): D1PreparedStatement[] {
    return permissions.map((p) =>
      this.db
        .prepare('INSERT INTO np_role_permissions (role_id, permission) VALUES (?, ?)')
        .bind(roleId, p),
    )
  }
}

function toRole(row: RoleRow, permissions: string[]): Role {
  return { id: row.id, name: row.name ?? row.id, builtin: row.builtin === 1, permissions }
}
