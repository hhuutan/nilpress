import { useEffect, useRef } from 'preact/hooks'
import { t } from './i18n'
import { beforeNavigate, navigate } from './router'

let quiet = false

/**
 * Navigates without the unsaved-changes prompt: the editor's own moves (a new entry taking its
 * address after the first save, leaving a deleted entry).
 */
export function navigateQuietly(to: string, opts: { replace?: boolean } = {}): boolean {
  quiet = true
  try {
    return navigate(to, opts)
  } finally {
    quiet = false
  }
}

/**
 * While `dirty` is true, in-app navigation asks first (a confirm prompt) and leaving the page
 * triggers the browser's `beforeunload` prompt.
 */
export function useUnsavedChanges(dirty: boolean): void {
  const current = useRef(dirty)
  current.current = dirty
  useEffect(() => {
    const off = beforeNavigate(() => quiet || !current.current || confirm(t('unsaved.confirm')))
    const onUnload = (e: BeforeUnloadEvent) => {
      if (!current.current) return
      e.preventDefault()
      // Older browsers show the prompt only when returnValue is set.
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onUnload)
    return () => {
      off()
      window.removeEventListener('beforeunload', onUnload)
    }
  }, [])
}
