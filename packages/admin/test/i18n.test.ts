import { afterEach, describe, expect, it, vi } from 'vitest'
import en from '../src/i18n/en.json'
import vi_ from '../src/i18n/vi.json'
import { detectLocale, label, setLocale, t } from '../src/lib/i18n'

afterEach(async () => {
  localStorage.clear()
  await setLocale('en')
})

describe('i18n', () => {
  it('ships identical key sets', () => {
    expect(Object.keys(vi_).sort()).toEqual(Object.keys(en).sort())
  })

  it('returns the key and warns once for a missing key', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(t('missing.key')).toBe('missing.key')
    expect(t('missing.key')).toBe('missing.key')
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('loads vi lazily and detects the language', async () => {
    expect(t('status.published')).toBe('Published')
    localStorage.setItem('np.adminLocale', 'vi')
    expect(detectLocale()).toBe('vi')
    await setLocale()
    expect(t('status.published')).toBe('Đã đăng')
    expect(label({ en: 'Projects', vi: 'Dự án' })).toBe('Dự án')
    expect(label({ de: 'Projekte', en: 'Projects' })).toBe('Projects')
  })

  it('falls back to the browser language', () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('vi-VN')
    expect(detectLocale()).toBe('vi')
    vi.restoreAllMocks()
  })

  it('fills placeholders', () => {
    expect(t('error.field_max', { max: 80 })).toBe('Use at most 80 characters.')
    expect(t('error.field_max', { other: 1 })).toBe('Use at most {max} characters.')
  })
})
