import { useEffect, useRef, useState } from 'preact/hooks'
import { get } from '../lib/api'
import { type MediaItem, type MediaPage, useMediaIndex } from './mediaIndex'

const DEBOUNCE_MS = 300

/** `value`, delayed until it has stopped changing for 300 ms (the first value is immediate). */
export function useDebounced<T>(value: T): T {
  const [shown, setShown] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setShown(value), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [value])
  return shown
}

export type MediaKind = 'image' | 'file'

export type MediaList = {
  items: MediaItem[]
  loading: boolean
  loadingMore: boolean
  failed: boolean
  hasMore: boolean
  loadMore: () => void
  retry: () => void
  /** Puts a new upload first. */
  prepend: (item: MediaItem) => void
  replace: (item: MediaItem) => void
  remove: (id: string) => void
}

/**
 * A page of media, newest first, with the keyset "load more" (`before` = the previous page's
 * `next`). Changing `kind` or `q` starts over. Everything loaded also goes into the media index.
 */
export function useMediaList(kind: MediaKind | undefined, q: string): MediaList {
  const index = useMediaIndex()
  const [items, setItems] = useState<MediaItem[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const seq = useRef(0)

  useEffect(() => {
    const mine = ++seq.current
    setLoading(true)
    setFailed(false)
    get<MediaPage>('/media', { kind, q: q === '' ? undefined : q })
      .then((page) => {
        if (mine !== seq.current) return
        index.add(page.items)
        setItems(page.items)
        setNext(page.next)
        setLoading(false)
      })
      .catch(() => {
        if (mine !== seq.current) return
        setFailed(true)
        setLoading(false)
      })
  }, [kind, q, attempt, index])

  const loadMore = () => {
    if (next === null || loadingMore) return
    const mine = seq.current
    setLoadingMore(true)
    get<MediaPage>('/media', { kind, q: q === '' ? undefined : q, before: next })
      .then((page) => {
        if (mine !== seq.current) return
        index.add(page.items)
        setItems((prev) => [...prev, ...page.items.filter((i) => !prev.some((p) => p.id === i.id))])
        setNext(page.next)
      })
      .catch(() => {
        if (mine === seq.current) setFailed(true)
      })
      .finally(() => setLoadingMore(false))
  }

  return {
    items,
    loading,
    loadingMore,
    failed,
    hasMore: next !== null,
    loadMore,
    retry: () => setAttempt((n) => n + 1),
    prepend: (item) => setItems((prev) => [item, ...prev.filter((p) => p.id !== item.id)]),
    replace: (item) => setItems((prev) => prev.map((p) => (p.id === item.id ? item : p))),
    remove: (id) => setItems((prev) => prev.filter((p) => p.id !== id)),
  }
}
