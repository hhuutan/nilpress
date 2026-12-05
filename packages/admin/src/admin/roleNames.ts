import { t } from '../lib/i18n'

export type RoleRecord = { id: string; name: string; builtin: boolean; permissions: string[] }

/** Built-in roles are named by id in the admin language; custom role names are single-language. */
export function roleName(role: Pick<RoleRecord, 'id' | 'name' | 'builtin'>): string {
  return role.builtin ? t(`role.${role.id}`) : role.name
}

/** A one-line description of a built-in role in the user editor; custom roles have none. */
export function roleBlurb(role: Pick<RoleRecord, 'id' | 'builtin'>): string | null {
  return role.builtin ? t(`role.${role.id}.desc`) : null
}
