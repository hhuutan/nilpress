export type Principal =
  | { kind: 'anonymous' }
  | { kind: 'user' | 'token'; id: string; permissions: ReadonlySet<string> }

export const ANONYMOUS: Principal = Object.freeze({ kind: 'anonymous' as const })

/**
 * Checks whether a principal holds `permission`.
 * `'*'` grants everything; `'<prefix>.*'` grants any permission starting with `'<prefix>.'`;
 * `'*.<action>'` grants any two-segment permission `'<x>.<action>'` and nothing else: never a
 * permission with three segments (`'forms.quote.read'`) or another action, so `'audit.view'`
 * is held only through `'*'`, `'audit.*'` or itself;
 * other grants match exactly. Anonymous principals hold no permissions.
 * Routes check permissions through `requirePermission` (401 anonymous, 403 signed-in).
 */
export function can(p: Principal, permission: string): boolean {
  if (p.kind === 'anonymous') return false
  if (p.permissions.has('*') || p.permissions.has(permission)) return true
  const segments = permission.split('.')
  if (segments.length === 2 && segments[0] !== '' && p.permissions.has(`*.${segments[1]}`)) {
    return true
  }
  let dot = permission.lastIndexOf('.')
  while (dot > 0) {
    if (p.permissions.has(`${permission.slice(0, dot)}.*`)) return true
    dot = permission.lastIndexOf('.', dot - 1)
  }
  return false
}

/**
 * Whether `p` holding its permissions already grants everything a grant of `permission`
 * (possibly a wildcard) would. `can` answers for concrete permissions; a held `'*.*'` would
 * match a wildcard `'<prefix>.*'` through the `'*.<action>'` rule without granting any
 * concrete permission, so it never counts as cover. A `'*'` permission is covered by `'*'` only.
 */
export function covers(p: Principal, permission: string): boolean {
  if (p.kind === 'anonymous') return false
  const held = new Set(p.permissions)
  held.delete('*.*')
  return can({ ...p, permissions: held }, permission)
}
