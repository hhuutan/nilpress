import { afterEach, describe, expect, it } from 'vitest'
import { relativeDate } from '../src/lib/format'
import { setLocale } from '../src/lib/i18n'

const NOW = new Date(2026, 10, 28, 15, 0, 0).getTime()
const ago = (ms: number) => NOW - ms
const MIN = 60_000
const HOUR = 60 * MIN

afterEach(() => setLocale('en'))

describe('relativeDate', () => {
  it('formats in English', async () => {
    await setLocale('en')
    expect(relativeDate(ago(10_000), NOW)).toBe('Just now')
    expect(relativeDate(ago(5 * MIN), NOW)).toBe('5 minutes ago')
    expect(relativeDate(ago(2 * HOUR), NOW)).toBe('2 hours ago')
    expect(relativeDate(new Date(2026, 10, 27, 23, 0), NOW)).toBe('Yesterday')
    expect(relativeDate(new Date(2026, 10, 25, 9, 0), NOW)).toBe('3 days ago')
    expect(relativeDate(new Date(2026, 10, 3, 9, 0), NOW)).toBe('3 Nov')
    expect(relativeDate(new Date(2025, 10, 3, 9, 0), NOW)).toBe('3 Nov 2025')
  })

  it('formats in Vietnamese', async () => {
    await setLocale('vi')
    expect(relativeDate(ago(10_000), NOW)).toBe('Vừa xong')
    expect(relativeDate(ago(5 * MIN), NOW)).toBe('5 phút trước')
    expect(relativeDate(ago(2 * HOUR), NOW)).toBe('2 giờ trước')
    expect(relativeDate(new Date(2026, 10, 27, 23, 0), NOW)).toBe('Hôm qua')
    expect(relativeDate(new Date(2026, 10, 3, 9, 0), NOW)).toBe('3 thg 11')
  })
})
