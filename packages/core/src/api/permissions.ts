import { can, type Principal } from '../auth/principal'
import type { ResolvedCollection } from '../content/resolve'
import { ApiError } from './errors'

/**
 * The single permission check of every route: 401 `unauthorized` for an anonymous caller,
 * 403 `forbidden` for a signed-in caller holding none of `permission` (an array means "any of").
 */
export function requirePermission(
  principal: Principal,
  permission: string | readonly string[],
): asserts principal is Extract<Principal, { kind: 'user' | 'token' }> {
  if (principal.kind === 'anonymous') throw new ApiError('unauthorized', 'Sign in first')
  const anyOf = typeof permission === 'string' ? [permission] : permission
  if (!anyOf.some((p) => can(principal, p))) {
    throw new ApiError('forbidden', `Missing permission "${anyOf.join('" or "')}"`)
  }
}

/**
 * Whether `principal` may edit `col` (update or publish permission): editors see drafts and
 * whole documents, through the API and in previews. Always false for anonymous principals.
 */
export function canEditCollection(principal: Principal, col: ResolvedCollection): boolean {
  return can(principal, col.access.update) || can(principal, col.access.publish)
}
