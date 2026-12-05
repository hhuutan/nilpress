import type { Context } from 'hono'
import { ApiError } from '../api/errors'
import type { NilpressAppEnv } from '../app'
import type { ResolvedConfig } from '../content/resolve'
import { sha256Hex } from './encoding'
import { ANONYMOUS, covers, type Principal } from './principal'
import { readSessionCookie, type SessionRow, SessionStore } from './sessions'
import { TokenStore } from './tokens'
import { permissionSet, UserStore } from './users'

const BEARER = /^bearer(?:\s+(.*))?$/i

/**
 * Resolves who is making a request, from an `Authorization: Bearer np_…` token or else the
 * session cookie. Sets `authMethod` and `sessionToken` on the context as a side effect.
 *
 * Each costs one D1 call: a token is read with its owner and the owner's permissions in one
 * batch, a session with its user (their stored password included, for a re-authentication) and
 * that user's permissions in one batch. A session's sliding refresh joins the request's
 * deferred writes (`defer`). A request with neither costs nothing.
 *
 * A Bearer token that does not resolve, or whose owner is disabled or deleted, fails with
 * 401 `unauthorized`. A session cookie that does not resolve is treated as anonymous.
 */
export function createPrincipalResolver(
  config: ResolvedConfig,
  now: () => string,
): (c: Context<NilpressAppEnv>) => Promise<Principal> {
  return async (c) => {
    const db = c.env.DB
    const users = new UserStore(db, config.auth, now)

    const bearer = BEARER.exec(c.req.header('authorization') ?? '')
    if (bearer) {
      const plan = await new TokenStore(db, now).resolveWithOwnerStatements(
        bearer[1]?.trim() ?? '',
        users,
      )
      const token = plan === null ? null : plan.read(await db.batch(plan.statements))
      if (token === null) throw new ApiError('unauthorized', 'Invalid API token')
      // Intersect with the owner's current permissions: a token permission counts only when
      // the owner's grants cover everything it grants (see `covers`).
      const ownerPrincipal: Principal = {
        kind: 'user',
        id: token.userId,
        permissions: token.ownerPermissions,
      }
      const permissions = new Set(token.permissions.filter((p) => covers(ownerPrincipal, p)))
      c.set('authMethod', 'token')
      c.set('sessionToken', null)
      return { kind: 'token', id: token.userId, permissions }
    }

    const sessionToken = readSessionCookie(c.req.header('cookie'))
    if (sessionToken !== null) {
      const sessions = new SessionStore(db, config.auth, now)
      const hash = await sha256Hex(sessionToken)
      const [row, permissions] = await db.batch<Record<string, unknown>>([
        sessions.resolveStatement(hash),
        users.permissionsStatement({ sessionHash: hash }),
      ])
      const live = row?.results[0] as SessionRow | undefined
      const session = sessions.liveSession(hash, live)
      if (session !== null) {
        if (session.refresh !== null) c.get('defer').add('main', session.refresh)
        c.set('authMethod', 'session')
        c.set('sessionToken', sessionToken)
        // Null means "no password"; a row without the column says nothing, so it stays unset
        // and a re-authentication reads the password itself (`confirmPassword`).
        const stored: unknown = live?.password_hash
        if (stored === null || typeof stored === 'string') c.set('sessionPasswordHash', stored)
        return {
          kind: 'user',
          id: session.userId,
          permissions: permissionSet(permissions?.results ?? []),
        }
      }
    }

    c.set('authMethod', 'none')
    c.set('sessionToken', null)
    return ANONYMOUS
  }
}
