import { type Context, Hono } from 'hono'
import { jsonBody } from '../api/body'
import { ApiError } from '../api/errors'
import { requirePaid } from '../api/paid'
import { requirePermission } from '../api/permissions'
import type { NilpressAppEnv } from '../app'
import type { ResolvedConfig } from '../content/resolve'
import {
  attachmentFields,
  attachmentResponse,
  formFilesBucket,
  isAttachments,
  type StoredAttachment,
} from './attachments'
import { toCsv } from './csv'
import type { ResolvedForm } from './define'
import { type Submission, SubmissionStore } from './store'

type FormContext = Context<NilpressAppEnv>

const N_RE = /^[1-9]\d{0,2}$/

const notFound = () => new ApiError('not_found', 'Not found')

const PATCH_KEYS = new Set(['status', 'note'])

/** A submission as the API shows it: attachments without their R2 keys. */
function view(form: ResolvedForm, s: Submission): Submission {
  const data = { ...s.data }
  for (const [name] of attachmentFields(form)) {
    const list = Array.isArray(data[name]) ? (data[name] as StoredAttachment[]) : []
    data[name] = list.map(({ n, mime, size, filename }) => ({ n, mime, size, filename }))
  }
  return { ...s, data }
}

/**
 * The admin API of one form, mounted at `/api/v1/forms/:name`: an unknown form is a 404, and
 * every route checks its permission with `requirePermission`.
 */
export function formRoutes(
  config: ResolvedConfig,
  opts: { now: () => string },
): Hono<NilpressAppEnv> {
  const routes = new Hono<NilpressAppEnv>()

  function formOf(c: FormContext): ResolvedForm {
    const form = config.forms.get(c.req.param('name') ?? '')
    if (form === undefined) throw notFound()
    return form
  }

  function storeOf(c: FormContext): SubmissionStore {
    return new SubmissionStore(c.get('aux'), {
      now: opts.now,
      emit: c.get('emit'),
      files: c.env.FORM_FILES,
    })
  }

  function statusFilter(form: ResolvedForm, c: FormContext): string | undefined {
    const status = c.req.query('status')
    if (status !== undefined && !Object.hasOwn(form.statuses, status)) {
      throw new ApiError('validation_failed', 'Unknown status', {
        details: [{ path: 'status', code: 'enum' }],
      })
    }
    return status
  }

  /** `GET /submissions` (`read`): `status`, `before`, `limit`; newest first. */
  routes.get('/submissions', async (c) => {
    const form = formOf(c)
    requirePermission(c.get('principal'), form.access.read)
    const limit = c.req.query('limit')
    const { items, next } = await storeOf(c).list(form, {
      status: statusFilter(form, c),
      before: c.req.query('before'),
      limit: limit === undefined ? undefined : Number(limit),
    })
    return c.json({ items: items.map((i) => view(form, i)), next })
  })

  /** `GET /counts` (`read`): the submissions in each declared status. */
  routes.get('/counts', async (c) => {
    const form = formOf(c)
    requirePermission(c.get('principal'), form.access.read)
    return c.json(await storeOf(c).counts(form))
  })

  /**
   * `GET /export.csv` (`read`): one page of at most `limits.csvChunkRows` submissions
   * (optionally of one `status`), newest first, in one query. The first page (no `cursor`)
   * starts with the BOM and the header row. While rows remain, `X-Nilpress-Next-Cursor` holds
   * the `cursor` of the next page, and `X-Nilpress-Rows` counts the rows of this page; the admin
   * joins the pages into one file and shows the progress. With `all=1` (paid plan only) one
   * request reads every page and returns the whole file.
   */
  routes.get('/export.csv', async (c) => {
    const form = formOf(c)
    requirePermission(c.get('principal'), form.access.read)
    const status = statusFilter(form, c)
    const all = c.req.query('all') === '1'
    if (all) requirePaid(config, 'The single-request CSV export (?all=1)')
    const first = c.req.query('cursor')
    const fields = Object.entries(form.fields)
    const csvRow = (s: Submission) => [
      s.id,
      s.createdAt,
      s.status,
      ...fields.map(([name, def]) => {
        const v = s.data[name]
        return isAttachments(def) ? (Array.isArray(v) ? v.length : 0) : v
      }),
      s.note,
      s.page,
      s.country,
    ]
    const store = storeOf(c)
    const rows: unknown[][] = []
    let cursor = first
    let next: string | null
    do {
      const page = await store.page(form, { status, before: cursor }, config.limits.csvChunkRows)
      rows.push(...page.items.map(csvRow))
      next = page.next
      cursor = next ?? undefined
    } while (all && next !== null)
    const head =
      first === undefined
        ? `\uFEFF${toCsv([['id', 'created_at', 'status', ...fields.map(([n]) => n), 'note', 'page', 'country']])}`
        : ''
    const headers = new Headers({
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${form.name}.csv"`,
    })
    headers.set('x-nilpress-rows', String(rows.length))
    if (next !== null) headers.set('x-nilpress-next-cursor', next)
    return new Response(head + toCsv(rows), { headers })
  })

  /** `GET /submissions/:id` (`read`). */
  routes.get('/submissions/:id', async (c) => {
    const form = formOf(c)
    requirePermission(c.get('principal'), form.access.read)
    const s = await storeOf(c).get(form, c.req.param('id'))
    if (s === null) throw notFound()
    return c.json(view(form, s))
  })

  /** `PATCH /submissions/:id` (`update`): `{ status?, note? }`; the store emits `form.updated`. */
  routes.patch('/submissions/:id', async (c) => {
    const form = formOf(c)
    const principal = c.get('principal')
    requirePermission(principal, form.access.update)
    const body = await jsonBody(c)
    const keys = Object.keys(body)
    const issues = keys
      .filter((k) => !PATCH_KEYS.has(k))
      .map((k) => ({ path: k, code: 'unknown_key' }))
    if (keys.length === 0) issues.push({ path: '', code: 'empty' })
    if (issues.length > 0) {
      throw new ApiError('validation_failed', 'The change is invalid', { details: issues })
    }
    const s = await storeOf(c).update(
      form,
      c.req.param('id'),
      body as { status?: string; note?: string | null },
      principal.id,
    )
    if (s === null) throw notFound()
    return c.json(view(form, s))
  })

  /** `DELETE /submissions/:id` (`delete`): 204; the store emits `form.deleted`. */
  routes.delete('/submissions/:id', async (c) => {
    const form = formOf(c)
    const principal = c.get('principal')
    requirePermission(principal, form.access.delete)
    const removed = await storeOf(c).delete(form, c.req.param('id'), principal.id)
    if (!removed) throw notFound()
    return c.body(null, 204)
  })

  /**
   * `GET /submissions/:id/files/:field/:n` (`read`): attachment `n` of an attachments field,
   * read from `FORM_FILES` at the key the submission's row stores.
   */
  routes.get('/submissions/:id/files/:field/:n', async (c) => {
    const form = formOf(c)
    requirePermission(c.get('principal'), form.access.read)
    const field = c.req.param('field')
    const def = Object.hasOwn(form.fields, field) ? form.fields[field] : undefined
    const n = c.req.param('n')
    if (def === undefined || !isAttachments(def) || !N_RE.test(n)) throw notFound()
    const bucket = formFilesBucket(c.env.FORM_FILES)
    const submission = await storeOf(c).get(form, c.req.param('id'))
    const list = (submission?.data[field] ?? []) as StoredAttachment[]
    const stored = list.find((a) => a.n === Number(n))
    if (stored === undefined) throw notFound()
    const object = await bucket.get(stored.key)
    if (object === null) throw notFound()
    return attachmentResponse(stored, object)
  })

  return routes
}
