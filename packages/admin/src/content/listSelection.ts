import type { EntrySummary } from '@nilpress/core/shared'
import type { JSX } from 'preact'
import { navigate, useRoute } from '../lib/router'
import { useDockable } from '../ui/media'
import { entryHref } from './entries'

/** The URL parameter that keeps the selected row, so reload and Back keep it. */
export const SELECTED = 'selected'

/** `path` with the current query, changed by `patch` (`null` drops a key). */
export function withQuery(path: string, patch: Record<string, string | null>): string {
  const params = new URLSearchParams(window.location.search)
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === '') params.delete(key)
    else params.set(key, value)
  }
  const qs = params.toString()
  return qs === '' ? path : `${path}?${qs}`
}

const titleLink = (row: Element | null | undefined) =>
  row?.querySelector<HTMLElement>('.t-title a') ?? null

/** Focus the selected row's title link: where the keyboard user was before the panel. */
export function focusSelectedRow(): void {
  document.querySelector<HTMLElement>('.table a[aria-current="true"]')?.focus()
}

let rowFocusNext = false
/** A pick from the panel's shortlist: focus the new row once the selection has rendered. */
export function requestRowFocus(): void {
  rowFocusNext = true
}
/** True once after `requestRowFocus`. */
export function takeRowFocus(): boolean {
  const was = rowFocusNext
  rowFocusNext = false
  return was
}

/**
 * List B's selection (from 1600px, where the quick view docks): a click on a row selects it,
 * Enter or a double-click opens it, Arrow Up/Down move the selection. Below 1600px nothing
 * changes and a row's link opens the editor. Keyboard and assistive-technology activation of the
 * title link (a click with `detail` 0) still opens it, and so do modified and middle clicks.
 */
export function useListSelection(opts: {
  /** The list's own admin path, e.g. `content/projects`. */
  path: string
  rows: readonly EntrySummary[]
  /** What identifies a row in the URL (the queue spans collections). */
  keyOf: (row: EntrySummary) => string
}) {
  const docked = useDockable()
  const route = useRoute()
  const selected = docked ? new URLSearchParams(route.search).get(SELECTED) : null

  const select = (key: string | null) => {
    navigate(withQuery(opts.path, { [SELECTED]: key }), { replace: true })
  }
  const open = (row: EntrySummary) => {
    navigate(entryHref(row))
  }

  const rowAttrs = (row: EntrySummary): JSX.HTMLAttributes<HTMLTableRowElement> => {
    if (!docked) return {}
    const key = opts.keyOf(row)
    return {
      class: selected === key ? 'is-selected' : undefined,
      onClickCapture: (e: MouseEvent) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        if (e.detail === 0) return
        e.preventDefault()
        if (e.detail >= 2) {
          open(row)
          return
        }
        titleLink(e.currentTarget as Element)?.focus()
        if (selected !== key) select(key)
      },
      onKeyDown: (e: KeyboardEvent) => {
        const tr = e.currentTarget as HTMLElement
        if (e.key === 'Enter') {
          // With a modifier the browser opens the link in a new tab or window.
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
          e.preventDefault()
          open(row)
        } else if (e.key === ' ') {
          e.preventDefault()
          select(key)
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const at = opts.rows.indexOf(row)
          const next = opts.rows[e.key === 'ArrowDown' ? at + 1 : at - 1]
          if (next === undefined) return
          e.preventDefault()
          select(opts.keyOf(next))
          const sibling = e.key === 'ArrowDown' ? tr.nextElementSibling : tr.previousElementSibling
          titleLink(sibling)?.focus()
        }
      },
    }
  }

  return { docked, selected, select, open, rowAttrs }
}
