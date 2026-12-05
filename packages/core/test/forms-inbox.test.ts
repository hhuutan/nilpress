import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { defineConfig } from '../src/content/define'
import { resolveConfig } from '../src/content/resolve'
import type { DomainEvent } from '../src/events/types'
import { text } from '../src/fields/builders'
import { toCsv } from '../src/forms/csv'
import { attachments, defineForm, phone } from '../src/forms/define'
import { SubmissionStore } from '../src/forms/store'
import { definePlugin } from '../src/plugins/define'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'

const quote = defineForm('quote-request', {
  fields: {
    name: text({ label: 'Name' }),
    phone: phone({ label: 'Phone' }),
    message: text({ label: 'Message' }),
    photos: attachments({ max: 3 }),
  },
  statuses: { new: 'New', contacted: 'Contacted', done: 'Done' },
})

const events: DomainEvent[] = []
const spy = definePlugin({
  name: 'spy',
  hooks: {
    'form.updated': async (e) => {
      events.push(e)
    },
  },
})

const input = defineConfig({
  ...testConfig,
  platform: 'paid',
  forms: [quote],
  plugins: [spy],
})
const cfg = resolveConfig(input)
const form = cfg.forms.get('quote-request') as NonNullable<ReturnType<typeof cfg.forms.get>>

let principal: Principal = ANONYMOUS
let app: ReturnType<typeof createApp>
let clock = 0
const now = () => new Date(1_700_000_000_000 + clock).toISOString()

const user = (...permissions: string[]): Principal => ({
  kind: 'user',
  id: 'u1',
  permissions: new Set(permissions),
})

// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any; headers: Headers; raw: Uint8Array }

async function call(path: string, init: RequestInit = {}): Promise<Res> {
  const ctx = createExecutionContext()
  const headers = new Headers(init.headers)
  headers.set('origin', SITE)
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  const res = await app.request(path, { ...init, headers }, env, ctx)
  const raw = new Uint8Array(await res.arrayBuffer())
  await waitOnExecutionContext(ctx)
  const t = new TextDecoder().decode(raw)
  const isJson = res.headers.get('content-type')?.startsWith('application/json') ?? false
  return {
    status: res.status,
    body: isJson && t !== '' ? JSON.parse(t) : t,
    headers: res.headers,
    raw,
  }
}

const base = '/api/v1/forms/quote-request'
const patch = (id: string, body: unknown) =>
  call(`${base}/submissions/${id}`, { method: 'PATCH', body: JSON.stringify(body) })

const store = () => new SubmissionStore(env.DB, { now, emit: () => {} })
async function seed(n: number, data: Record<string, unknown> = {}): Promise<string[]> {
  const ids: string[] = []
  for (let i = 0; i < n; i++) {
    clock += 1000
    ids.push(
      (await store().create(form, { name: `n${i}`, ...data }, { page: '/p', country: 'VN' })).id,
    )
  }
  return ids
}

beforeEach(async () => {
  principal = user('forms.*')
  app = createApp(input, { now, resolvePrincipal: async () => principal })
  await resetContent(env.DB, cfg)
  await env.DB.exec('DELETE FROM np_audit_log')
  events.length = 0
})

describe('permissions', () => {
  it('401 anonymous, 403 without the permission, allowed with forms.*', async () => {
    principal = ANONYMOUS
    expect((await call(`${base}/submissions`)).status).toBe(401)
    expect((await call(`${base}/counts`)).status).toBe(401)
    principal = user('forms.other.read')
    expect((await call(`${base}/submissions`)).status).toBe(403)
    expect((await call(`${base}/export.csv`)).status).toBe(403)
    principal = user('forms.quote-request.read')
    expect((await call(`${base}/submissions`)).status).toBe(200)
    expect((await patch('x', { note: 'a' })).status).toBe(403)
    principal = user('forms.*')
    expect((await call(`${base}/submissions`)).status).toBe(200)
  })

  it('404s an unknown form', async () => {
    expect((await call('/api/v1/forms/nope/submissions')).status).toBe(404)
  })
})

describe('list, get, update, delete', () => {
  it('lists newest first, filters by status and paginates identical created_at', async () => {
    const ids = await seed(3)
    clock += 1000
    const same = now()
    for (const id of ['a1', 'a2', 'a3']) {
      await env.DB.prepare(
        `INSERT INTO f_quote_request (id, created_at, status) VALUES (?, ?, 'new')`,
      )
        .bind(id, same)
        .run()
    }
    await patch(ids[0] as string, { status: 'done' })
    const all = await call(`${base}/submissions`)
    expect(all.body.items.map((i: { id: string }) => i.id)).toEqual([
      'a3',
      'a2',
      'a1',
      ids[2],
      ids[1],
      ids[0],
    ])
    expect(all.body.next).toBeNull()
    const done = await call(`${base}/submissions?status=done`)
    expect(done.body.items.map((i: { id: string }) => i.id)).toEqual([ids[0]])
    expect((await call(`${base}/submissions?status=bogus`)).status).toBe(422)

    const seen: string[] = []
    let q = `${base}/submissions?limit=2`
    for (let i = 0; i < 10; i++) {
      const page = await call(q)
      seen.push(...page.body.items.map((x: { id: string }) => x.id))
      if (page.body.next === null) break
      q = `${base}/submissions?limit=2&before=${encodeURIComponent(page.body.next)}`
    }
    expect(seen).toEqual(['a3', 'a2', 'a1', ids[2], ids[1], ids[0]])
    expect((await call(`${base}/submissions?limit=101`)).status).toBe(400)
  })

  it('never exposes R2 keys: attachments are { n, mime, size, filename }, empty is []', async () => {
    const [id] = await seed(1)
    const [bare] = await seed(1)
    await env.DB.prepare('UPDATE f_quote_request SET photos = ? WHERE id = ?')
      .bind(
        JSON.stringify([
          { n: 1, key: 'forms/secret/key', mime: 'image/png', size: 5, filename: 'a.png' },
        ]),
        id,
      )
      .run()
    const view = [{ n: 1, mime: 'image/png', size: 5, filename: 'a.png' }]
    const one = await call(`${base}/submissions/${id}`)
    expect(one.body.data.photos).toEqual(view)
    expect((await call(`${base}/submissions/${bare}`)).body.data.photos).toEqual([])
    const list = await call(`${base}/submissions`)
    expect(JSON.stringify(list.body)).not.toContain('secret')
    const p = await patch(id as string, { note: 'x' })
    expect(p.body.data.photos).toEqual(view)
    expect(JSON.stringify(p.body)).not.toContain('secret')
    expect((await call(`${base}/submissions/nope`)).status).toBe(404)
  })

  it('a status change emits exactly one form.updated and one audit row', async () => {
    const [id] = await seed(1)
    const res = await patch(id as string, { status: 'contacted', note: 'called' })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('contacted')
    expect(res.body.note).toBe('called')
    expect(events).toEqual([{ type: 'form.updated', form: 'quote-request', id, actor: 'u1' }])
    const { results } = await env.DB.prepare(
      `SELECT * FROM np_audit_log WHERE action = 'form.updated'`,
    ).all<Record<string, unknown>>()
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      target_type: 'form:quote-request',
      target_id: id,
      actor: 'u1',
    })
  })

  it('validates the patch', async () => {
    const [id] = await seed(1)
    expect((await patch(id as string, { status: 'bogus' })).status).toBe(422)
    expect((await patch(id as string, { note: 'x'.repeat(5001) })).status).toBe(422)
    expect((await patch(id as string, {})).status).toBe(422)
    expect((await patch(id as string, { color: 'red' })).status).toBe(422)
    expect((await patch(id as string, { note: 'x'.repeat(5000) })).status).toBe(200)
    expect((await patch('missing', { note: 'x' })).status).toBe(404)
    expect(events).toHaveLength(1)
  })

  it('deletes with 204 and then 404s', async () => {
    const [id] = await seed(1)
    expect((await call(`${base}/submissions/${id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await call(`${base}/submissions/${id}`, { method: 'DELETE' })).status).toBe(404)
    expect((await call(`${base}/submissions/${id}`)).status).toBe(404)
  })

  it('counts every declared status with one GROUP BY', async () => {
    const ids = await seed(3)
    await patch(ids[0] as string, { status: 'contacted' })
    const res = await call(`${base}/counts`)
    expect(res.body).toEqual({ new: 2, contacted: 1, done: 0 })
  })
})

describe('toCsv', () => {
  it('quotes per RFC 4180 and guards formulas', () => {
    expect(toCsv([['a', 'b,c', 'd"e', 'f\ng', null, undefined, 1, true, 'x\r\ny']])).toBe(
      'a,"b,c","d""e","f\ng",,,1,true,"x\r\ny"\r\n',
    )
    for (const s of ['=1', '+1', '-1', '@x', '\tx', '\rx']) {
      expect(toCsv([[s]])).toContain(`'${s}`)
    }
    expect(toCsv([['=HYPERLINK("x")']])).toBe(`"'=HYPERLINK(""x"")"\r\n`)
    expect(toCsv([])).toBe('')
  })
})

describe('GET /export.csv', () => {
  it('writes a BOM, header, quoted values, Vietnamese text and the file count', async () => {
    const [id] = await seed(1, {
      name: '=HYPERLINK("x")',
      message: 'Nguyễn Văn Á\nxin chào, "bạn"',
    })
    await env.DB.prepare('UPDATE f_quote_request SET photos = ? WHERE id = ?')
      .bind(
        JSON.stringify([
          { n: 1, key: 'k1', mime: 'image/png', size: 1, filename: 'a' },
          { n: 2, key: 'k2', mime: 'image/png', size: 1, filename: 'b' },
        ]),
        id,
      )
      .run()
    const res = await call(`${base}/export.csv`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="quote-request.csv"')
    expect([...res.raw.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const body = new TextDecoder().decode(res.raw.slice(3))
    const [header, ...rest] = body.split('\r\n')
    expect(header).toBe('id,created_at,status,name,phone,message,photos,note,page,country')
    const line = rest.join('\r\n')
    expect(line).toContain(`"'=HYPERLINK(""x"")"`)
    expect(line).toContain('"Nguyễn Văn Á\nxin chào, ""bạn"""')
    expect(line).toContain(',2,,/p,VN\r\n')
    // The attachment keys never leave: no JSON, key or filename in the export (ids are random, so no substring of an id).
    expect(line).not.toContain('"key"')
    expect(line).not.toContain('filename')
  })

  it('filters by status', async () => {
    const ids = await seed(2)
    await patch(ids[0] as string, { status: 'done' })
    const res = await call(`${base}/export.csv?status=done`)
    const lines = new TextDecoder().decode(res.raw).trim().split('\r\n')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain(ids[0] as string)
    expect((await call(`${base}/export.csv?status=bogus`)).status).toBe(422)
  })

  describe('in a single request (all=1)', () => {
    const paid = defineConfig({
      ...testConfig,
      forms: [quote],
      platform: 'paid',
      limits: { csvChunkRows: 100 },
    })

    it('the single-request export is paid only', async () => {
      await seed(250)
      app = createApp(defineConfig({ ...input, platform: 'free' }), {
        now,
        resolvePrincipal: async () => principal,
      })
      const refused = await call(`${base}/export.csv?all=1`)
      expect(refused.status).toBe(409)
      expect(refused.body.error.code).toBe('paid_plan_required')
      expect(refused.body.error.message).toBe(
        "The single-request CSV export (?all=1) needs platform: 'paid' (see docs/free-plan.md#paid-only)",
      )

      app = createApp(paid, { now, resolvePrincipal: async () => principal })
      const res = await call(`${base}/export.csv?all=1`)
      expect(res.status).toBe(200)
      // Three queries of 100 rows, one response: the header and every row, no next cursor.
      expect(res.headers.get('x-nilpress-rows')).toBe('250')
      expect(res.headers.get('x-nilpress-next-cursor')).toBeNull()
      const lines = new TextDecoder().decode(res.raw.slice(3)).trim().split('\r\n')
      expect(lines).toHaveLength(251)
    })
  })

  describe('in cursor pages', () => {
    /** 2,500 rows, many sharing a created_at, so the cursor must break ties by id. */
    async function seedMany() {
      const stmts: D1PreparedStatement[] = []
      for (let i = 0; i < 2500; i++) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO f_quote_request (id, created_at, status, name) VALUES (?, ?, 'new', ?)`,
          ).bind(
            `id${String(i).padStart(5, '0')}`,
            i % 7 === 0 ? 'same' : `t${String(i).padStart(5, '0')}`,
            `n${i}`,
          ),
        )
      }
      for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500))
    }

    /** Runs the pages the way the admin does: each request carries the previous cursor. */
    async function pages(): Promise<Res[]> {
      app = createApp(
        defineConfig({
          ...testConfig,
          forms: [quote],
          platform: 'paid',
          limits: { csvChunkRows: 1000 },
        }),
        { now, resolvePrincipal: async () => principal },
      )
      const out: Res[] = []
      let cursor: string | null = null
      do {
        const res: Res = await call(
          `${base}/export.csv${cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`}`,
        )
        out.push(res)
        cursor = res.headers.get('x-nilpress-next-cursor')
      } while (cursor !== null)
      return out
    }

    // Captured from the single-request export of these rows before it was paged.
    const SINGLE_REQUEST = {
      bytes: 80743,
      sha256: '6f37e9542e121baee6c57f0167e701cf788e5a241ddb627031b7347c1079f1d4',
    }

    it('exports in cursor pages', async () => {
      await seedMany()
      const res = await pages()
      expect(res).toHaveLength(3)
      expect(res.map((r) => r.headers.get('x-nilpress-rows'))).toEqual(['1000', '1000', '500'])
      const text = res.map((r) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(r.raw))
      expect(text[0]?.startsWith('\uFEFFid,created_at,status,')).toBe(true)
      for (const later of text.slice(1)) {
        expect(later.startsWith('\uFEFF')).toBe(false)
        expect(later.startsWith('id,created_at')).toBe(false)
      }
      const joined = new Uint8Array(res.reduce((n, r) => n + r.raw.length, 0))
      let at = 0
      for (const r of res) {
        joined.set(r.raw, at)
        at += r.raw.length
      }
      const digest = await crypto.subtle.digest('SHA-256', joined)
      expect(joined.length).toBe(SINGLE_REQUEST.bytes)
      expect([...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')).toBe(
        SINGLE_REQUEST.sha256,
      )
    })

    it('the last page has no next cursor', async () => {
      await seedMany()
      const res = await pages()
      expect(res.slice(0, 2).every((r) => r.headers.get('x-nilpress-next-cursor') !== null)).toBe(
        true,
      )
      expect(res[2]?.headers.get('x-nilpress-next-cursor')).toBeNull()
    })
  })
})
