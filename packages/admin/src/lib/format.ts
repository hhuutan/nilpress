import { locale, t } from './i18n'

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

function startOfDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** BCP 47 tag for Intl: English dates read day-first ("3 Nov"). */
function tag(): string {
  return locale.value === 'en' ? 'en-GB' : locale.value
}

function capitalize(s: string): string {
  return s.charAt(0).toLocaleUpperCase(tag()) + s.slice(1)
}

/**
 * A date for people: "Just now", "5 minutes ago", "2 hours ago", "Yesterday", "3 days ago", then
 * "3 Nov" (with the year when it is not this one), in the admin language.
 */
export function relativeDate(iso: string | number | Date, now: number = Date.now()): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  const lang = tag()
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
  const diff = now - then
  if (diff < 0) return absoluteDate(then, now)
  if (diff < MINUTE) return t('date.just_now')
  if (diff < HOUR) return rtf.format(-Math.floor(diff / MINUTE), 'minute')
  if (diff < DAY && startOfDay(then) === startOfDay(now)) {
    return rtf.format(-Math.floor(diff / HOUR), 'hour')
  }
  const days = Math.round((startOfDay(now) - startOfDay(then)) / DAY)
  if (days < 7) return days === 1 ? t('date.yesterday') : capitalize(rtf.format(-days, 'day'))
  return absoluteDate(then, now)
}

function absoluteDate(then: number, now: number): string {
  const sameYear = new Date(then).getFullYear() === new Date(now).getFullYear()
  return new Intl.DateTimeFormat(tag(), {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(then)
}

/** A full date and time for people ("3 Nov 2026, 14:05"), in the admin language. */
export function dateTime(iso: string | number | Date): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return new Intl.DateTimeFormat(tag(), { dateStyle: 'medium', timeStyle: 'short' }).format(d)
}

const sameDay = (a: number, b: number) => startOfDay(a) === startOfDay(b)

/** A day for people: "12 Nov" (with the year when it is not this one). */
export function shortDate(iso: string | number | Date, now: number = Date.now()): string {
  const then = new Date(iso).getTime()
  return Number.isNaN(then) ? '' : absoluteDate(then, now)
}

/** The time of day for today ("10:41"), else the day ("3 Nov"). */
export function clock(iso: string | number | Date, now: number = Date.now()): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  if (!sameDay(then, now)) return absoluteDate(then, now)
  return new Intl.DateTimeFormat(tag(), { timeStyle: 'short' }).format(then)
}

/** "today, 10:41" for today, else the full date and time. */
export function dayTime(iso: string | number | Date, now: number = Date.now()): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  if (!sameDay(then, now)) return dateTime(then)
  return t('date.today_at', {
    time: new Intl.DateTimeFormat(tag(), { timeStyle: 'short' }).format(then),
  })
}

/** A calendar day ("18 Oct 2026"); a date-only value ("2026-10-18") is that day in any time zone. */
export function fullDate(value: string): string {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value)
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value
  return new Intl.DateTimeFormat(tag(), {
    dateStyle: 'medium',
    ...(dateOnly ? { timeZone: 'UTC' } : {}),
  }).format(d)
}
