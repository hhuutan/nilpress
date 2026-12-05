import { can as coreCan, type Principal } from '@nilpress/core/shared'
import { me } from './session'

function principal(): Principal {
  const current = me.value
  if (current === null) return { kind: 'anonymous' }
  return { kind: 'user', id: current.user.id, permissions: new Set(current.permissions) }
}

/** Whether the signed-in user holds `perm`. Hides UI only: the API decides. */
export function can(perm: string): boolean {
  return coreCan(principal(), perm)
}

export function canAny(perms: readonly string[]): boolean {
  return perms.some(can)
}
