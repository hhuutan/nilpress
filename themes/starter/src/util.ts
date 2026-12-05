import type { EntryView, MediaRef } from '@nilpress/core'

/** A string field value, or `''`. */
export const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** `v` as an image when the loader resolved it into one (a URL and a size), else `null`. */
export function mediaOf(v: unknown): MediaRef | null {
  if (typeof v !== 'object' || v === null) return null
  const m = v as Partial<MediaRef>
  return typeof m.url === 'string' &&
    typeof m.width === 'number' &&
    typeof m.height === 'number' &&
    m.url !== ''
    ? (m as MediaRef)
    : null
}

/** The resolved images of an `images` field. */
export function mediaList(v: unknown): MediaRef[] {
  return Array.isArray(v) ? v.flatMap((m) => mediaOf(m) ?? []) : []
}

/** The entries of a loader result held in `data[key]`. */
export const entries = (data: Record<string, unknown>, key: string): EntryView[] =>
  Array.isArray(data[key]) ? (data[key] as EntryView[]) : []

/** `text` with each `{name}` replaced by `values[name]`. */
export const fill = (text: string, values: Record<string, string | number>): string =>
  text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  )

/** A group field value as an object (empty when it is not set). */
export const groupOf = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
