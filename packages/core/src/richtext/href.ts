const SAFE_HREF_RE = /^(?:https?:|mailto:|tel:)/i

// Browsers normalise backslashes and strip control characters (e.g. `/\\host` -> `//host`).
function hasUnsafeHrefChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c <= 0x1f || c === 0x7f || c === 0x5c) return true
  }
  return false
}

/**
 * `href` when it is safe to put in a link: an `http(s):`, `mailto:` or `tel:` URL, or a site
 * path (`/…`, not `//…`), without control characters or backslashes. Otherwise `null`.
 */
export function safeHref(href: string | undefined): string | null {
  if (href === undefined || hasUnsafeHrefChars(href)) return null
  if (SAFE_HREF_RE.test(href)) return href
  if (href.startsWith('/') && !href.startsWith('//')) return href
  return null
}
