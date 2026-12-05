import { Hono } from 'hono'
import type { NilpressAppEnv } from '../app'
import type { ResolvedConfig } from '../content/resolve'
import type { Precomputed } from '../site/precompute'
import { isAlternateHost } from '../site/public'

/** The Turnstile widget's origin: its script and its frame. */
const TURNSTILE = 'https://challenges.cloudflare.com'
/** Hashed build files under `/admin/assets/` never change. */
const IMMUTABLE = 'public, max-age=31536000, immutable'

/**
 * The headers of every admin URL: the admin CSP (images also from the media domain, when one is
 * set), `noindex`, `same-origin` referrers, `nosniff` and `no-store`. Deep links get them from
 * the Worker; files served as static assets get them from `adminHeadersFile`.
 */
export function adminHeaders(config: ResolvedConfig): Record<string, string> {
  const img = ["'self'", 'data:', 'blob:']
  if (config.media.publicBaseUrl !== null) img.push(config.media.publicBaseUrl)
  const csp = [
    "default-src 'self'",
    `script-src 'self' ${TURNSTILE}`,
    `frame-src ${TURNSTILE}`,
    "style-src 'self'",
    `img-src ${img.join(' ')}`,
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
  return {
    'Content-Security-Policy': csp,
    'X-Robots-Tag': 'noindex',
    'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  }
}

/**
 * The `_headers` file of the admin build, for the paths static assets serve before the Worker
 * runs (`/admin/`, `/admin/index.html`, `/admin/assets/*`, and the redirect of `/admin` to
 * `/admin/`, which `/admin/*` does not match): every admin path gets `adminHeaders`, and the
 * hashed assets swap `no-store` for a year-long immutable cache (`! Cache-Control` detaches
 * the header the first rule attached).
 */
export function adminHeadersFile(config: ResolvedConfig): string {
  const headers = Object.entries(adminHeaders(config)).map(([name, value]) => `  ${name}: ${value}`)
  return [
    '/admin',
    ...headers,
    '',
    '/admin/*',
    ...headers,
    '',
    '/admin/assets/*',
    '  ! Cache-Control',
    `  Cache-Control: ${IMMUTABLE}`,
    '',
  ].join('\n')
}

/**
 * The admin app's deep links: `/admin` → `/admin/`; on the `www.` (or apex) alternate host a
 * redirect to the site host; under `/admin/assets/` a 404 (a missing hashed file is never
 * answered with the shell); else the shell, `/admin/` from the `ASSETS` binding, with
 * `adminHeaders`. Mount at the root, before the public pages.
 */
export function adminShellRoutes(
  config: ResolvedConfig,
  pre: Readonly<Precomputed>,
): Hono<NilpressAppEnv> {
  const siteHost = new URL(config.site.origin).hostname
  const routes = new Hono<NilpressAppEnv>()
  const headers = () => new Headers(pre.adminHeaders)
  const text = (body: string, status: 404) => {
    const h = headers()
    h.set('Content-Type', 'text/plain; charset=utf-8')
    return new Response(body, { status, headers: h })
  }
  const redirect = (location: string) => {
    const h = headers()
    h.set('Location', location)
    return new Response(null, { status: 301, headers: h })
  }

  routes.get('/admin', (c) => redirect(`/admin/${new URL(c.req.url).search}`))
  routes.get('/admin/*', async (c) => {
    const url = new URL(c.req.url)
    if (isAlternateHost(url.hostname, siteHost)) {
      return redirect(`${config.site.origin}${url.pathname}${url.search}`)
    }
    if (url.pathname.startsWith('/admin/assets/')) return text('Not found', 404)
    const assets = c.env.ASSETS
    const shell = assets === undefined ? null : await assets.fetch(new URL('/admin/', url))
    if (shell === null || !shell.ok) {
      await shell?.body?.cancel()
      return text('admin not built', 404)
    }
    const h = headers()
    h.set('Content-Type', shell.headers.get('Content-Type') ?? 'text/html; charset=utf-8')
    return new Response(shell.body, { status: 200, headers: h })
  })
  return routes
}
