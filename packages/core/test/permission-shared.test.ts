import { describe, expect, it } from 'vitest'
import { permissionIssue } from '../src/shared'

describe('permissionIssue through @nilpress/core/shared', () => {
  it('accepts the grammar roles and tokens share', () => {
    for (const p of ['*', 'media.*', '*.read', 'projects.read', 'forms.quote.read']) {
      expect(permissionIssue(p)).toBeNull()
    }
  })

  it('names what breaks it', () => {
    expect(permissionIssue('projects publish')).toBe('pattern')
    expect(permissionIssue('Projects.read')).toBe('pattern')
    expect(permissionIssue('')).toBe('pattern')
    expect(permissionIssue(`a.${'b'.repeat(200)}`)).toBe('max_length')
  })
})
