import type { MiddlewareHandler } from 'hono'
import type { NilpressAppEnv } from '../app'
import type { ResolvedConfig } from '../content/resolve'
import { ApiError } from './errors'

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Rejects a state-changing request that is not authenticated by a Bearer token (or authorised
 * by an upload ticket alone, see `isTicketRoute`) unless its `Origin` is the origin of
 * `site.url` or of the request URL. Runs after principal resolution.
 */
export function csrfGuard(config: ResolvedConfig): MiddlewareHandler<NilpressAppEnv> {
  const siteOrigin = new URL(config.site.url).origin
  return async (c, next) => {
    const method = c.get('authMethod')
    if (UNSAFE_METHODS.has(c.req.method) && method !== 'token' && method !== 'ticket') {
      const origin = c.req.header('origin')
      const allowed =
        origin !== undefined &&
        origin !== 'null' &&
        (origin === siteOrigin || origin === new URL(c.req.url).origin)
      if (!allowed) throw new ApiError('csrf_failed', 'Cross-site request rejected')
    }
    await next()
  }
}
