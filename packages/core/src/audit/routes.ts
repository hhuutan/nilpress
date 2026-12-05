import { Hono } from 'hono'
import { ApiError } from '../api/errors'
import { requirePermission } from '../api/permissions'
import type { NilpressAppEnv } from '../app'
import { AuditStore } from './audit'

/** `GET /audit`: the audit log, newest first (needs `audit.view`). */
export function auditRoutes(): Hono<NilpressAppEnv> {
  const app = new Hono<NilpressAppEnv>()
  app.get('/audit', async (c) => {
    requirePermission(c.get('principal'), 'audit.view')
    const q = c.req.query()
    let limit: number | undefined
    if (q.limit !== undefined) {
      limit = /^\d+$/.test(q.limit) ? Number(q.limit) : Number.NaN
      if (!(limit >= 1 && limit <= 200)) {
        throw new ApiError('bad_request', 'limit must be an integer between 1 and 200')
      }
    }
    const page = await new AuditStore(c.env.DB).list({
      targetType: q.target_type,
      targetId: q.target_id,
      actor: q.actor,
      before: q.before,
      limit,
    })
    return c.json(page)
  })
  return app
}
