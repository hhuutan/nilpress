import type { AdminField } from '@nilpress/core/shared'
import { type Signal, signal } from '@preact/signals'
import { type ComponentChildren, createContext, type VNode } from 'preact'
import { useContext, useEffect, useRef } from 'preact/hooks'
import { get } from '../lib/api'

/** A media item as `/api/v1/media` returns it (the admin never builds media URLs itself). */
export type MediaItem = {
  id: string
  kind: 'image' | 'file'
  mime: string
  filename: string
  size: number
  width: number | null
  height: number | null
  /** locale -> alt text. */
  alt: Record<string, string>
  createdAt: string
  updatedAt: string
  /** The file, or the largest image variant. */
  url: string
  /** Ascending widths; empty for files. */
  variants: { width: number; height: number; url: string; size: number }[]
}

/** The page shape of `GET /api/v1/media`. */
export type MediaPage = { items: MediaItem[]; next: string | null }

const MAX_IDS = 100

/** The smallest variant's URL (a thumbnail), else the file's own. */
export function thumbUrl(item: MediaItem): string {
  return item.variants[0]?.url ?? item.url
}

/** The id of every media item held by an `image`, `images`, `file` or `richText` value. */
function collect(fields: AdminField[], values: Record<string, unknown>, out: Set<string>): void {
  for (const field of fields) {
    const value = values[field.name]
    if (value === undefined || value === null) continue
    switch (field.kind) {
      case 'image':
      case 'file':
        if (typeof value === 'string' && value !== '') out.add(value)
        break
      case 'images':
        if (Array.isArray(value)) {
          for (const id of value) if (typeof id === 'string' && id !== '') out.add(id)
        }
        break
      case 'group':
        if (typeof value === 'object' && !Array.isArray(value)) {
          collect(field.fields ?? [], value as Record<string, unknown>, out)
        }
        break
      case 'richText':
        richTextIds(value, out)
        break
      default:
        break
    }
  }
}

/** Walks a rich-text value for `image` nodes; no editor needed. */
function richTextIds(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const child of node) richTextIds(child, out)
    return
  }
  if (typeof node !== 'object' || node === null) return
  const record = node as Record<string, unknown>
  if (record.type === 'image' && typeof record.mediaId === 'string') out.add(record.mediaId)
  for (const child of Object.values(record)) {
    if (typeof child === 'object' && child !== null) richTextIds(child, out)
  }
}

/**
 * The media ids an entry uses: `image`, `images` and `file` values (at any group depth) and the
 * image nodes of `richText` values, across every scope given (the shared values and each
 * language's values). Sorted and unique.
 */
export function collectMediaIds(
  fields: AdminField[],
  scopes: readonly Record<string, unknown>[],
): string[] {
  const out = new Set<string>()
  for (const scope of scopes) collect(fields, scope, out)
  return [...out].sort()
}

export type MediaIndex = {
  /** Every item known so far, by id. Reading `.value` in a component subscribes it. */
  items: Signal<Readonly<Record<string, MediaItem>>>
  /** Ids the server answered without an item (deleted media). */
  missing: Signal<ReadonlySet<string>>
  get(id: string): MediaItem | undefined
  /** Adds or replaces items (new uploads, picks and edits); never fetches. */
  add(items: readonly MediaItem[]): void
  /**
   * Asks for the items not known yet. Ids asked for in the same task go out together as one
   * `GET /media?ids=` request (chunked at 100).
   */
  ensure(ids: readonly string[]): void
  /** Forgets everything (tests; an editor is discarded instead). */
  reset(): void
}

export function createMediaIndex(): MediaIndex {
  const items = signal<Readonly<Record<string, MediaItem>>>({})
  const missing = signal<ReadonlySet<string>>(new Set())
  const asked = new Set<string>()
  let queue: string[] = []
  let timer: ReturnType<typeof setTimeout> | undefined

  const add = (more: readonly MediaItem[]) => {
    if (more.length === 0) return
    const next = { ...items.value }
    for (const item of more) {
      next[item.id] = item
      asked.add(item.id)
    }
    items.value = next
  }

  async function fetchChunk(ids: string[]): Promise<void> {
    try {
      const page = await get<MediaPage>('/media', { ids })
      add(page.items)
      const found = new Set(page.items.map((i) => i.id))
      const gone = ids.filter((id) => !found.has(id))
      if (gone.length > 0) missing.value = new Set([...missing.value, ...gone])
    } catch {
      // Decoration only: let a later call try again.
      for (const id of ids) asked.delete(id)
    }
  }

  function flush(): void {
    timer = undefined
    const ids = queue
    queue = []
    for (let i = 0; i < ids.length; i += MAX_IDS) void fetchChunk(ids.slice(i, i + MAX_IDS))
  }

  return {
    items,
    missing,
    get: (id) => items.value[id],
    add,
    ensure(ids) {
      for (const id of ids) {
        if (id === '' || asked.has(id)) continue
        asked.add(id)
        queue.push(id)
      }
      if (queue.length > 0 && timer === undefined) timer = setTimeout(flush, 0)
    },
    reset() {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      queue = []
      asked.clear()
      items.value = {}
      missing.value = new Set()
    },
  }
}

/** Used where no editor provides an index (the library and picker on their own). */
export const sharedMediaIndex = createMediaIndex()
const MediaIndexContext = createContext<MediaIndex>(sharedMediaIndex)

/**
 * One index per editor. `ids` is everything the entry uses (`collectMediaIds`); the provider asks
 * for it once, and the field widgets, rich text and the SEO alt warning read from it.
 */
export function MediaIndexProvider(props: {
  ids: readonly string[]
  index?: MediaIndex
  children?: ComponentChildren
}): VNode {
  const own = useRef<MediaIndex | null>(null)
  if (own.current === null) own.current = props.index ?? createMediaIndex()
  const index = own.current
  const key = props.ids.join(',')
  useEffect(() => index.ensure(props.ids), [index, key])
  return <MediaIndexContext.Provider value={index}>{props.children}</MediaIndexContext.Provider>
}

export function useMediaIndex(): MediaIndex {
  return useContext(MediaIndexContext)
}
