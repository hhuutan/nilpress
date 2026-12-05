import { useEffect, useState } from 'preact/hooks'

/** Phones: sidebar becomes a drawer, tables lists, dialogs bottom sheets. */
export const NARROW_QUERY = '(max-width: 767px)'

/** Wide screens: detail drawers dock next to their list instead of covering it. */
export const DOCK_QUERY = '(min-width: 1600px)'

/** Very wide screens: the entry editor gets its search-preview column. */
export const CONTEXT_QUERY = '(min-width: 1800px)'

function useQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const update = () => setMatches(mq.matches)
    update()
    mq.addEventListener?.('change', update)
    return () => mq.removeEventListener?.('change', update)
  }, [query])
  return matches
}

/** True below 768px, and follows the viewport. */
export function useNarrow(): boolean {
  return useQuery(NARROW_QUERY)
}

/** True from 1600px, and follows the viewport. */
export function useDockable(): boolean {
  return useQuery(DOCK_QUERY)
}

/** True from 1800px, and follows the viewport. */
export function useContextColumn(): boolean {
  return useQuery(CONTEXT_QUERY)
}
