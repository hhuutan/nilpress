import { describe, expect, it, vi } from 'vitest'

describe('i18n when the Vietnamese chunk fails to load', () => {
  it('falls back to English instead of throwing', async () => {
    vi.resetModules()
    vi.doMock('../src/i18n/vi.json', () => {
      throw new Error('chunk failed')
    })
    const i18n = await import('../src/lib/i18n')
    await expect(i18n.setLocale('vi')).resolves.toBeUndefined()
    expect(i18n.locale.value).toBe('en')
    expect(i18n.t('status.published')).toBe('Published')
    vi.doUnmock('../src/i18n/vi.json')
  })
})
