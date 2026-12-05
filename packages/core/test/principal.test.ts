import { expect, it } from 'vitest'
import { ApiError } from '../src/api/errors'
import { requirePermission } from '../src/api/permissions'
import { ANONYMOUS, can, covers } from '../src/auth/principal'

const u = (perms: string[]) => ({ kind: 'user', id: 'u1', permissions: new Set(perms) }) as const

it('matches wildcard and exact permissions', () => {
  expect(can(u(['*']), 'projects.publish')).toBe(true)
  expect(can(u(['projects.*']), 'projects.update')).toBe(true)
  expect(can(u(['projects.*']), 'projects.a.b')).toBe(true)
  expect(can(u(['projects.*']), 'projectsx.update')).toBe(false)
  expect(can(u(['projects.*']), 'projects')).toBe(false)
  expect(can(u(['projects.update']), 'projects.publish')).toBe(false)
  expect(can(u(['projects.update']), 'projects.update')).toBe(true)
})

it('denies anonymous principals everything', () => {
  expect(can(ANONYMOUS, 'projects.read')).toBe(false)
  expect(can(ANONYMOUS, '*')).toBe(false)
  expect(Object.isFrozen(ANONYMOUS)).toBe(true)
})

it('grants two-segment permissions through a leading wildcard', () => {
  expect(can(u(['*.read']), 'projects.read')).toBe(true)
  expect(can(u(['*.read']), 'forms.quote.read')).toBe(false)
  expect(can(u(['*.read']), 'projects.update')).toBe(false)
  expect(can(u(['*.read']), 'read')).toBe(false)
  expect(can(u(['*.read']), '.read')).toBe(false)
  expect(can(u(['*.read']), 'media.read')).toBe(true)
  // `*.<action>` never reaches another action or a three-segment permission.
  expect(can(u(['*.read']), 'audit.view')).toBe(false)
  expect(can(u(['*.read']), 'forms.quote.read')).toBe(false)
  expect(can(u(['audit.*']), 'audit.view')).toBe(true)
  expect(can(u(['audit.view']), 'audit.view')).toBe(true)
})

const thrown = (fn: () => void): ApiError => {
  try {
    fn()
  } catch (err) {
    if (err instanceof ApiError) return err
    throw err
  }
  throw new Error('expected an ApiError')
}

it('answers 401 to anonymous callers and 403 to signed-in callers without the permission', () => {
  const anon = thrown(() => requirePermission(ANONYMOUS, 'media.read'))
  expect([anon.status, anon.code, anon.message]).toEqual([401, 'unauthorized', 'Sign in first'])
  // Anonymous is 401 even when the permission list is empty.
  expect(thrown(() => requirePermission(ANONYMOUS, [])).status).toBe(401)

  const denied = thrown(() => requirePermission(u(['media.read']), 'audit.view'))
  expect([denied.status, denied.code, denied.message]).toEqual([
    403,
    'forbidden',
    'Missing permission "audit.view"',
  ])
  const either = thrown(() => requirePermission(u([]), ['roles.manage', 'users.manage']))
  expect(either.message).toBe('Missing permission "roles.manage" or "users.manage"')

  expect(() => requirePermission(u(['*.read']), 'media.read')).not.toThrow()
  expect(() =>
    requirePermission(u(['users.manage']), ['roles.manage', 'users.manage']),
  ).not.toThrow()
  const token = { kind: 'token', id: 't1', permissions: new Set(['*']) } as const
  expect(() => requirePermission(token, 'audit.view')).not.toThrow()
})

it('covers a permission only when the holder grants everything it grants', () => {
  expect(covers(u(['*']), '*')).toBe(true)
  expect(covers(u(['projects.*']), '*')).toBe(false)
  expect(covers(u(['forms.*']), 'forms.quote.*')).toBe(true)
  expect(covers(u(['projects.*']), 'projects.read')).toBe(true)
  expect(covers(u(['*.read']), '*.read')).toBe(true)
  expect(covers(u(['*.read']), 'projects.*')).toBe(false)
  expect(covers(u(['projects.*']), '*.read')).toBe(false)
  // A held '*.*' matches the string '<prefix>.*' through the '*.<action>' rule, but grants no
  // concrete permission such as 'forms.quote.read', so it never covers '<prefix>.*'.
  expect(can(u(['*.*']), 'forms.*')).toBe(true)
  expect(can(u(['*.*']), 'forms.quote.read')).toBe(false)
  expect(covers(u(['*.*']), 'forms.*')).toBe(false)
  expect(covers(u(['*.*']), '*.read')).toBe(false)
  expect(covers(u(['*.*', 'forms.*']), 'forms.*')).toBe(true)
  expect(covers(ANONYMOUS, 'projects.read')).toBe(false)
})
