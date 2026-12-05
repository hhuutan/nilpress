const PERMISSION = /^(\*|[a-z0-9*][a-z0-9_.*-]*)$/
const PERMISSION_MAX = 200

/**
 * The issue code for a permission string that breaks the grammar shared by roles and API
 * tokens (at most 200 characters), or null when it is valid. Dependency-free, so the browser
 * bundle shares it through `@nilpress/core/shared`.
 */
export function permissionIssue(permission: string): 'max_length' | 'pattern' | null {
  if (permission.length > PERMISSION_MAX) return 'max_length'
  return PERMISSION.test(permission) ? null : 'pattern'
}
