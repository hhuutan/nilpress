import type { RefObject } from 'preact'
import { useEffect, useRef } from 'preact/hooks'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Open modals, the topmost last: only it handles keys. */
const stack: HTMLElement[] = []

/**
 * Modal behavior for a layer: focus moves in, Tab stays inside, Escape calls `onClose`, and focus
 * returns to the element that had it when the layer closes. `active` (default true) lets a layer
 * that is always mounted, like the phone navigation, behave as a modal only while it is open.
 */
export function useModal(ref: RefObject<HTMLElement>, onClose: () => void, active = true): void {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const root = ref.current
    if (root === null || !active) return
    const previous = document.activeElement as HTMLElement | null
    const items = () => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
    const first = root.querySelector<HTMLElement>('[autofocus], [data-autofocus]') ?? items()[0]
    if (first !== undefined) first.focus()
    else {
      root.tabIndex = -1
      root.focus()
    }
    stack.push(root)
    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== root) return
      if (e.key === 'Escape') {
        e.stopPropagation()
        close.current()
        return
      }
      if (e.key !== 'Tab') return
      const list = items()
      if (list.length === 0) {
        e.preventDefault()
        return
      }
      const head = list[0] as HTMLElement
      const tail = list[list.length - 1] as HTMLElement
      const active = document.activeElement
      if (e.shiftKey && (active === head || !root.contains(active))) {
        e.preventDefault()
        tail.focus()
      } else if (!e.shiftKey && (active === tail || !root.contains(active))) {
        e.preventDefault()
        head.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      const at = stack.lastIndexOf(root)
      // A layer that is not on top closes under the one above it: leave that one's focus alone.
      const wasTop = at === stack.length - 1
      if (at >= 0) stack.splice(at, 1)
      if (wasTop && previous !== null && document.contains(previous)) previous.focus()
    }
  }, [ref, active])
}

/** True while a dialog or modal drawer is open (a docked panel leaves the key to it). */
export function modalOpen(): boolean {
  return document.querySelector('[aria-modal="true"]') !== null
}
