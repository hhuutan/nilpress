import { type Context, Hono } from 'hono'
import { ApiError } from '../api/errors'
import type { NilpressAppEnv } from '../app'
import { can, type Principal } from '../auth/principal'
import { type ReadContext, uniqueIds } from '../content/repo-read'
import type { ResolvedCollection, ResolvedConfig } from '../content/resolve'
import type { Row } from '../content/rows'
import { type SummaryPart, summaryStatement, toSummary } from '../content/summaries'
import {
  type AdminDashboard,
  type DashboardSubmission,
  type EntrySummary,
  RepoError,
} from '../content/types'
import { attachmentFields, parseAttachments } from '../forms/attachments'
import { isPhoneField, type ResolvedForm } from '../forms/define'
import { ident } from '../util/ident'

type Ctx = Context<NilpressAppEnv>
type Caller = Extract<Principal, { kind: 'user' | 'token' }>

/** The statements of one dashboard: the free plan allows 50 queries per invocation. */
export const DASHBOARD_MAX_STATEMENTS = 40
const REVIEWS_LIMIT = 50
const DASHBOARD_SUBMISSIONS = 5
const DASHBOARD_REVIEWS = 5
const DASHBOARD_SENT = 5
const DASHBOARD_NOT_LIVE = 5
const DASHBOARD_RECENT = 8
const PREVIEW_VALUES = 2

const NEWEST_REQUEST = 'm.review_requested_at DESC, m.id DESC'
const NEWEST_EDIT = 'm.updated_at DESC, m.id DESC'
const REQUESTED = 'm.review_requested_at IS NOT NULL'

/** The signed-in caller (any permissions); 401 when anonymous. */
function signedIn(c: Ctx): Caller {
  const principal = c.get('principal')
  if (principal.kind === 'anonymous') throw new ApiError('unauthorized', 'Sign in first')
  return principal
}

/** What the caller may do in a collection. */
function rightsIn(p: Principal, col: ResolvedCollection) {
  const update = can(p, col.access.update)
  const publish = can(p, col.access.publish)
  return { update, publish, drafts: col.drafts }
}

/** Newest first by `key` (ISO times), then by collection and id, for a stable order. */
function newestFirst(items: EntrySummary[], key: 'updatedAt' | 'reviewRequestedAt') {
  return items.sort(
    (a, b) =>
      (b[key] ?? '').localeCompare(a[key] ?? '') ||
      a.collection.localeCompare(b.collection) ||
      a.id.localeCompare(b.id),
  )
}

/** The first two text or select values of a submission (the phone aside), joined by " · ". */
function previewOf(form: ResolvedForm, row: Row): string {
  const values: string[] = []
  for (const [name, def] of Object.entries(form.fields)) {
    if (values.length === PREVIEW_VALUES) break
    if ((def.kind !== 'text' && def.kind !== 'select') || isPhoneField(def)) continue
    const value = row[name]
    if (typeof value === 'string' && value.trim() !== '') values.push(value.trim())
  }
  return values.join(' · ')
}

function toDashboardSubmission(form: ResolvedForm, row: Row): DashboardSubmission {
  const phone = Object.entries(form.fields).find(([, def]) => isPhoneField(def))?.[0]
  const phoneValue = phone === undefined ? null : row[phone]
  return {
    id: String(row.id),
    createdAt: String(row.created_at ?? ''),
    preview: previewOf(form, row),
    phone: typeof phoneValue === 'string' && phoneValue !== '' ? phoneValue : null,
    attachments: attachmentFields(form).reduce(
      (n, [name]) => n + parseAttachments(row[name]).length,
      0,
    ),
  }
}

/** The dashboard parts of one collection for the caller; none when it may not edit there. */
function dashboardParts(col: ResolvedCollection, p: Caller): SummaryPart[] {
  const rights = rightsIn(p, col)
  if (!rights.update && !rights.publish) return []
  const where = (sql: string[], params: string[] = []) => ({ sql, params })
  const parts: SummaryPart[] = [
    { tag: 'recent', where: where([]), order: NEWEST_EDIT, limit: DASHBOARD_RECENT },
  ]
  if (!rights.drafts) return parts
  if (rights.publish) {
    parts.push({
      tag: 'reviews',
      where: where([REQUESTED]),
      order: NEWEST_REQUEST,
      limit: DASHBOARD_REVIEWS,
    })
  }
  if (rights.update && !rights.publish) {
    parts.push({
      tag: 'sentForReview',
      where: where([REQUESTED, 'm.review_requested_by = ?'], [p.id]),
      order: NEWEST_REQUEST,
      limit: DASHBOARD_SENT,
    })
  }
  if (rights.update) {
    // Without publish, only the caller's own changes wait on them.
    const mine = rights.publish
      ? where(['m._draft = 1'])
      : where(['m._draft = 1', 'm.updated_by = ?'], [p.id])
    parts.push({ tag: 'notLive', where: mine, order: NEWEST_EDIT, limit: DASHBOARD_NOT_LIVE })
  }
  return parts
}

/**
 * The review requests the collections' counters hold together. A recount's `~<key>` rows have
 * other keys.
 */
function inReviewStatement(db: D1Database, cols: ResolvedCollection[]): D1PreparedStatement {
  return db
    .prepare(
      "SELECT COALESCE(SUM(n), 0) AS n FROM np_counters WHERE key = 'inReview' " +
        'AND collection IN (SELECT value FROM json_each(?))',
    )
    .bind(JSON.stringify(cols.map((col) => col.name)))
}

/**
 * Runs the dashboard reads: the first `formCount` statements on `aux`, the rest on `main`, in
 * one batch when both are the same database.
 */
async function dashboardBatches(
  main: D1Database,
  aux: D1Database,
  stmts: D1PreparedStatement[],
  formCount: number,
): Promise<D1Result<Row>[]> {
  if (stmts.length === 0) return []
  if (aux === main) return main.batch<Row>(stmts)
  const forms = stmts.slice(0, formCount)
  const rest = stmts.slice(formCount)
  const [a, b] = await Promise.all([
    forms.length === 0 ? [] : aux.batch<Row>(forms),
    rest.length === 0 ? [] : main.batch<Row>(rest),
  ])
  return [...a, ...b]
}

/**
 * The admin read API: `/reviews`, `/admin/people` and `/admin/dashboard`. Mount under
 * `/api/v1`; expects the `principal` variable to be set.
 */
export function adminReadRoutes(config: ResolvedConfig): Hono<NilpressAppEnv> {
  const routes = new Hono<NilpressAppEnv>()
  const collections = [...config.collections.values()]

  const readContext = (c: Ctx): ReadContext => ({
    db: c.env.DB,
    locales: config.locales,
    collection: (name) => {
      const col = config.collections.get(name)
      if (col === undefined) throw new RepoError('not_found', `Unknown collection "${name}"`)
      return col
    },
  })

  // Review requests in the collections the caller can publish, newest first, at most 50.
  routes.get('/reviews', async (c) => {
    const caller = signedIn(c)
    const cols = collections.filter((col) => col.drafts && can(caller, col.access.publish))
    if (cols.length === 0) return c.json({ items: [] })
    const ctx = readContext(c)
    const results = await ctx.db.batch<Row>(
      cols.map((col) =>
        summaryStatement(ctx, col, [
          { where: { sql: [REQUESTED], params: [] }, order: NEWEST_REQUEST, limit: REVIEWS_LIMIT },
        ]),
      ),
    )
    const items = cols.flatMap((col, i) =>
      (results[i]?.results ?? []).map((row) => toSummary(ctx, col, row)),
    )
    return c.json({ items: newestFirst(items, 'reviewRequestedAt').slice(0, REVIEWS_LIMIT) })
  })

  // Display names of users: the name, else the local part of the email.
  routes.get('/admin/people', async (c) => {
    signedIn(c)
    const ids = uniqueIds((c.req.query('ids') ?? '').split(',').filter((id) => id !== ''))
    if (ids.length === 0) return c.json({ items: [] })
    const { results } = await c.env.DB.prepare(
      'SELECT id, name, email FROM np_users WHERE id IN (SELECT value FROM json_each(?))',
    )
      .bind(JSON.stringify(ids))
      .all<{ id: string; name: string | null; email: string }>()
    const byId = new Map(results.map((u) => [u.id, u]))
    const items = ids.flatMap((id) => {
      const user = byId.get(id)
      if (user === undefined) return []
      const name = user.name?.trim() || (user.email.split('@')[0] ?? user.email)
      return [{ id, name }]
    })
    return c.json({ items })
  })

  routes.get('/admin/dashboard', async (c) => {
    const caller = signedIn(c)
    const ctx = readContext(c)
    const forms = [...config.forms.values()].filter((f) => can(caller, f.access.read))
    const rights = collections.map((col) => rightsIn(caller, col))
    const drafted = rights.filter((r) => r.drafts)

    // The review total comes from the counters of the collections the caller can publish.
    const counted = collections.filter(
      (col) => col.drafts && !col.singleton && can(caller, col.access.publish),
    )

    // Forms first, then the review counters, then collections in config order, until the
    // statement budget is spent.
    // Submissions live in the aux database (`DB_AUX` with `auxDatabase`): a separate batch.
    const aux = c.get('aux')
    const stmts: D1PreparedStatement[] = []
    const read: ({ form: ResolvedForm } | { col: ResolvedCollection } | 'inReview')[] = []
    let truncated = false
    for (const form of forms) {
      if (stmts.length === DASHBOARD_MAX_STATEMENTS) {
        truncated = true
        break
      }
      // The total counts the status index once; the page reads its own rows through it.
      const table = ident(form.table)
      stmts.push(
        aux
          .prepare(
            `SELECT *, (SELECT COUNT(*) FROM ${table} WHERE status = ?) AS _total FROM ${table} ` +
              'WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?',
          )
          .bind(form.initialStatus, form.initialStatus, DASHBOARD_SUBMISSIONS),
      )
      read.push({ form })
    }
    if (counted.length > 0) {
      if (stmts.length === DASHBOARD_MAX_STATEMENTS) {
        truncated = true
      } else {
        stmts.push(inReviewStatement(ctx.db, counted))
        read.push('inReview')
      }
    }
    for (const col of collections) {
      const parts = dashboardParts(col, caller)
      if (parts.length === 0) continue
      if (stmts.length === DASHBOARD_MAX_STATEMENTS) {
        truncated = true
        break
      }
      stmts.push(summaryStatement(ctx, col, parts))
      read.push({ col })
    }
    const formCount = read.filter((source) => source !== 'inReview' && 'form' in source).length
    const results = await dashboardBatches(ctx.db, aux, stmts, formCount)

    const submissions: NonNullable<AdminDashboard['submissions']> = []
    const blocks: Record<string, EntrySummary[]> = {
      recent: [],
      reviews: [],
      sentForReview: [],
      notLive: [],
    }
    let reviewTotal = 0
    read.forEach((source, i) => {
      const rows = results[i]?.results ?? []
      if (source === 'inReview') {
        reviewTotal += Number(rows[0]?.n ?? 0)
        return
      }
      if ('form' in source) {
        const { form } = source
        submissions.push({
          form: form.name,
          initialStatus: form.initialStatus,
          total: Number(rows[0]?._total ?? 0),
          items: rows.map((row) => toDashboardSubmission(form, row)),
        })
        return
      }
      for (const row of rows) {
        const block = String(row._block)
        // A singleton has no counters: its one request is the row itself.
        if (block === 'reviews' && source.col.singleton) reviewTotal += 1
        blocks[block]?.push(toSummary(ctx, source.col, row))
      }
    })

    const top = (block: string, key: 'updatedAt' | 'reviewRequestedAt', n: number) =>
      newestFirst(blocks[block] ?? [], key).slice(0, n)
    const dashboard: AdminDashboard = {
      submissions: forms.length > 0 ? submissions : null,
      reviews: drafted.some((r) => r.publish)
        ? { total: reviewTotal, items: top('reviews', 'reviewRequestedAt', DASHBOARD_REVIEWS) }
        : null,
      sentForReview: drafted.some((r) => r.update)
        ? { items: top('sentForReview', 'reviewRequestedAt', DASHBOARD_SENT) }
        : null,
      notLive: drafted.some((r) => r.update)
        ? { items: top('notLive', 'updatedAt', DASHBOARD_NOT_LIVE) }
        : null,
      recent: rights.some((r) => r.update || r.publish)
        ? { items: top('recent', 'updatedAt', DASHBOARD_RECENT) }
        : null,
      truncated,
    }
    return c.json(dashboard)
  })

  return routes
}
