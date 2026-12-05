import { type ComponentChildren, h, type JSX, type VNode } from 'preact'
import { useEffect, useState } from 'preact/hooks'

const PREFIX = '/admin/'

export type Params = Record<string, string>
export type Location = { path: string; search: string }
type Guard = (to: string) => boolean

function current(): Location {
  const p = window.location.pathname
  const path = p.startsWith(PREFIX) ? p.slice(PREFIX.length) : ''
  return { path: path.replace(/\/+$/, ''), search: window.location.search }
}

let lastHref = ''
let location: Location = current()
const listeners = new Set<(l: Location) => void>()
const guards = new Set<Guard>()

function publish(): void {
  location = current()
  lastHref = window.location.href
  for (const l of listeners) l(location)
}

/** Runs `fn(to)` before every in-app navigation; returning false blocks it. Returns an unregister. */
export function beforeNavigate(fn: Guard): () => void {
  guards.add(fn)
  return () => guards.delete(fn)
}

/** Asks the registered guards (the unsaved-changes prompt) whether the app may leave for `to`. */
export function canLeave(to: string): boolean {
  return allowed(to)
}

function allowed(to: string): boolean {
  for (const g of guards) if (!g(to)) return false
  return true
}

/** Navigates to an admin path such as `/content/projects/abc?x=1`. Returns false when blocked. */
export function navigate(to: string, opts: { replace?: boolean } = {}): boolean {
  const clean = to.replace(/^\/+/, '')
  if (!allowed(clean)) return false
  const href = `${PREFIX}${clean}`
  if (opts.replace === true) window.history.replaceState(null, '', href)
  else window.history.pushState(null, '', href)
  publish()
  return true
}

window.addEventListener('popstate', () => {
  const now = current()
  if (!allowed(now.path)) {
    // Undo the browser's move: put the previous URL back without a new guard run.
    window.history.pushState(null, '', lastHref)
    return
  }
  publish()
})
lastHref = window.location.href

/** Matches `content/:collection/:id` against a path; null when it does not match. */
export function matchRoute(pattern: string, path: string): Params | null {
  const want = pattern.split('/').filter(Boolean)
  const have = path.split('/').filter(Boolean)
  if (want.length !== have.length) return null
  const params: Params = {}
  for (let i = 0; i < want.length; i++) {
    const w = want[i] as string
    const v = have[i] as string
    if (w.startsWith(':')) {
      try {
        params[w.slice(1)] = decodeURIComponent(v)
      } catch {
        return null // A malformed escape is a path that does not exist.
      }
    } else if (w !== v) return null
  }
  return params
}

export type Route = Location & { pattern: string | null; params: Params }

/** The current location, and the first of `patterns` it matches with its params. */
export function useRoute(patterns: readonly string[] = []): Route {
  const [loc, setLoc] = useState(location)
  useEffect(() => {
    listeners.add(setLoc)
    setLoc(location)
    return () => {
      listeners.delete(setLoc)
    }
  }, [])
  for (const pattern of patterns) {
    const params = matchRoute(pattern, loc.path)
    if (params !== null) return { ...loc, pattern, params }
  }
  return { ...loc, pattern: null, params: {} }
}

/** An in-app link: plain clicks navigate without a reload, modified clicks behave as usual. */
export function Link(props: {
  to: string
  replace?: boolean
  class?: string
  children?: ComponentChildren
  'aria-current'?: 'page' | 'true' | undefined
  role?: JSX.AriaRole
}): VNode {
  const { to, replace, children, ...rest } = props
  const attrs: JSX.AnchorHTMLAttributes<HTMLAnchorElement> = {
    ...rest,
    href: `${PREFIX}${to.replace(/^\/+/, '')}`,
    onClick: (e: MouseEvent) => {
      if (
        e.defaultPrevented ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey
      ) {
        return
      }
      e.preventDefault()
      navigate(to, replace === undefined ? {} : { replace })
    },
  }
  return h('a', attrs, children)
}
