import { afterEach, describe, expect, it } from 'vitest'
import { can, canAny } from '../src/lib/perms'
import { me } from '../src/lib/session'

afterEach(() => {
  me.value = null
})

describe('perms', () => {
  it('follows the core wildcard rules', () => {
    me.value = { user: { id: 'u1' } as never, permissions: ['*.read'], hasPassword: true }
    expect(can('audit.view')).toBe(false)
    expect(can('media.read')).toBe(true)
    expect(canAny(['audit.view', 'media.read'])).toBe(true)
  })

  it('grants nothing when signed out', () => {
    expect(can('media.read')).toBe(false)
  })
})
