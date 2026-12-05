import { afterEach, describe, expect, it } from 'vitest'
import { beforeNavigate, matchRoute, navigate } from '../src/lib/router'

afterEach(() => window.history.replaceState(null, '', '/admin/'))

describe('router', () => {
  it('matches params', () => {
    expect(matchRoute('content/:collection/:id', '/admin/content/projects/abc'.slice(7))).toEqual({
      collection: 'projects',
      id: 'abc',
    })
    expect(matchRoute('content/:collection', 'media')).toBeNull()
  })

  it('treats a malformed percent escape as not found instead of throwing', () => {
    expect(matchRoute('content/:collection/:id', 'content/projects/%E0%A4%A')).toBeNull()
  })

  it('navigates under /admin/ and lets beforeNavigate block', () => {
    expect(navigate('/content/projects/abc')).toBe(true)
    expect(window.location.pathname).toBe('/admin/content/projects/abc')
    const off = beforeNavigate(() => false)
    expect(navigate('/media')).toBe(false)
    expect(window.location.pathname).toBe('/admin/content/projects/abc')
    off()
    expect(navigate('/media', { replace: true })).toBe(true)
    expect(window.location.pathname).toBe('/admin/media')
  })
})
