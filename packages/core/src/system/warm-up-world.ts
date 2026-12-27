import { b64urlEncode } from '../auth/encoding'
import type { ResolvedCollection, ResolvedConfig } from '../content/resolve'
import { decodeField, encodeFields, type Row } from '../content/rows'
import type { FieldDef } from '../fields/types'
import { isAttachments } from '../forms/attachments'
import type { ResolvedForm } from '../forms/define'
import type { RichTextDoc } from '../richtext/types'
import { allCacheTag } from '../site/purge'
import { groupOf } from '../site/seo'
import type { JobName } from './jobs'

/**
 * The stand-in bindings of the startup warm-up (`warm-up.ts`): a D1 database that answers each
 * statement the warmed requests and cron jobs make with synthetic rows built from the config
 * (two entries per collection, one image, one file, a submission per form, an owner signed in
 * with a session and an API token, a due cron job), an R2 bucket, a Cache and the Cloudflare
 * API's answer to a purge. Nothing in them is real or kept: they exist for one warm-up. A
 * statement it does not know gets no rows, so a request it cannot serve fails quietly instead
 * of reaching a real binding.
 */

/**
 * Where the media column of a content read starts and ends (`usageColumn`, `repo-read.ts`).
 * Only the first one is cut out (`read`): a summary list has one column per media value
 * (`summaryMediaColumns`: `_media`, `_media1`, …), and the others pass through untouched. The
 * matchers still find the read by its head (`SELECT s.*, lc.entry_id, lc.locale`), and its rows
 * carry the warm media in `_media` alone, which is all the warm pages need.
 */
const USAGE_COLUMN_START = ', (SELECT json_group_array(json_object('
const USAGE_COLUMN_END = ') AS _media'

/** The warm-up's clock: a fixed time (global scope has no clock). */
export const WARM_NOW = '2026-01-01T12:00:00.000Z'
/** When the synthetic entries were created, saved and published, and the session last seen. */
export const WARM_EARLIER = '2026-01-01T09:00:00.000Z'
const WARM_EXPIRES = '2099-12-31T00:00:00.000Z'
/** The signed-in owner of the warmed admin requests. */
export const WARM_USER = 'warmupuser01'
export const WARM_EMAIL = 'warm-up@example.com'
/** The entries of every collection (a singleton has its one entry, `_`). */
export const WARM_ENTRIES = ['warmupentry1', 'warmupentry2'] as const
const WARM_IMAGE = 'warmupimage1'
const WARM_FILE = 'warmupfile01'
/** The pending upload the warmed `media.complete` completes. */
export const WARM_UPLOAD = 'warmupupload'
/** The size of each stored variant of the warm-up's images, as the warmed `media.put` declares. */
export const WARM_VARIANT_BYTES = 1024
/** The pending form upload the warmed `form.put` stores a file of. */
export const WARM_FORM_UPLOAD = 'warmupform01'
const WARM_SUBMISSION = 'warmupsubmit'
const encoder = new TextEncoder()
/** The owner's client-derived key (32 bytes) and the salt it was derived with (16 bytes). */
export const WARM_KEY = b64urlEncode(encoder.encode('nilpress warm-up client key 0001'))
export const WARM_SALT = b64urlEncode(encoder.encode('nilpress warm-up'))
const WARM_TOKEN_ID = 'warmuptoken1'
/** The secret of the owner's API token (32 bytes): only its SHA-256 is stored. */
export const WARM_TOKEN_SECRET = b64urlEncode(encoder.encode('nilpress warm-up api token 00001'))
/** The owner's API token, every permission granted. */
export const WARM_TOKEN = `np_${WARM_TOKEN_ID}_${WARM_TOKEN_SECRET}`
/** The type of the queued hook event: no plugin can have a hook for it. */
const WARM_EVENT = 'warm-up'
/** When a due timer job of the cron last ran: past the longest timer (a week) before `WARM_NOW`. */
const WARM_LONG_AGO = '2025-12-01T12:00:00.000Z'
/** The cron jobs that run on a timer, and every job (`jobs.ts`). */
const TIMER_JOBS: readonly JobName[] = [
  'auth.cleanup',
  'uploads.sweep',
  'audit.prune',
  'counters.recount',
]
const ALL_JOBS: readonly JobName[] = ['purge.flush', 'deliveries', ...TIMER_JOBS]
/** The site secret of the stand-in database (64 hex characters). */
export const WARM_SECRET_HEX = '0123456789abcdef'.repeat(4)
/** The slug of the `n`th entry (from 1) of a collection, in every locale. */
export const warmSlug = (n: number) => `warm-up-${n}`

const DASHBOARD_BLOCKS = new Set(['recent', 'reviews', 'sentForReview', 'notLive'])

/**
 * The magic bytes of the file types the warm-up uploads, by type: a file of `size` bytes of
 * that type is these bytes, then zeros.
 */
const MAGIC: Record<string, readonly number[]> = {
  'image/webp': [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
  'image/jpeg': [0xff, 0xd8, 0xff],
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  'application/pdf': [0x25, 0x50, 0x44, 0x46, 0x2d],
}

/** A file of `size` bytes that sniffs as `type`, or `null` for a type the warm-up has no bytes of. */
export function warmFile(type: string, size: number): Uint8Array<ArrayBuffer> | null {
  const magic = MAGIC[type]
  if (magic === undefined || size < magic.length) return null
  const bytes = new Uint8Array(size)
  bytes.set(magic)
  return bytes
}

/**
 * The `fetch` of the warm-up's Cloudflare purge client: every request answers what the
 * Cloudflare API answers a purge that succeeded.
 */
export const warmFetch: typeof fetch = async () =>
  new Response(
    JSON.stringify({ success: true, errors: [], messages: [], result: { id: 'warm' } }),
    {
      headers: { 'content-type': 'application/json' },
    },
  )

const META = {
  duration: 0,
  changes: 1,
  last_row_id: 1,
  changed_db: true,
  size_after: 0,
  rows_read: 0,
  rows_written: 0,
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * `row` with only the columns of `columns`, a SELECT list of column names (quoted or not) and
 * `<expression> AS <name>` items: an expression's value is its column's (the reindex's
 * `CASE WHEN <x>__html IS NULL THEN NULL ELSE '' END`, the one it selects, is `''` or null).
 */
function selected(row: Row, columns: string): Row {
  const out: Row = {}
  for (const item of columns.split(', ')) {
    const as = / AS "?(\w+)"?$/.exec(item)
    const name = (as?.[1] ?? item).replace(/"/g, '')
    const value = row[name] ?? null
    out[name] = as === null || value === null ? value : ''
  }
  return out
}

/** An image variant of the upload `id`, as `np_media.variants` and the pending record hold it. */
const variant = (id: string, width: number) => ({
  width,
  height: Math.round((width * 9) / 16),
  key: `media/${id}/w${width}.webp`,
  size: WARM_VARIANT_BYTES,
  mime: 'image/webp',
})

/** A rich text body with every kind of block, mark and inline. */
function richDoc(n: number): RichTextDoc {
  const text = (t: string) => ({ type: 'text' as const, text: t })
  return {
    type: 'doc',
    content: [
      { type: 'heading', level: 2, content: [text(`Example ${n}`)] },
      {
        type: 'paragraph',
        content: [
          text('An example with '),
          { type: 'text', text: 'bold', marks: ['bold'] },
          text(', '),
          { type: 'text', text: 'italic', marks: ['italic'] },
          text(' and '),
          { type: 'text', text: 'code', marks: ['code'] },
          { type: 'break' },
          { type: 'text', text: 'a link', href: '/' },
          text('.'),
        ],
      },
      {
        type: 'list',
        ordered: false,
        items: [
          [{ type: 'paragraph', content: [text('One')] }],
          [{ type: 'paragraph', content: [text('Two')] }],
        ],
      },
      { type: 'blockquote', content: [{ type: 'paragraph', content: [text('A quote.')] }] },
      { type: 'image', mediaId: WARM_IMAGE, alt: 'Example' },
      { type: 'hr' },
    ],
  }
}

/** The synthetic data of one config, and the rows of each statement the warm-up makes. */
export class WarmWorld {
  /** Each table of a collection: the collection and what the table holds. */
  private readonly tables = new Map<
    string,
    { col: ResolvedCollection; kind: 'main' | 'locales' | 'draftMain' | 'draftLocales' }
  >()
  /** Each relation table: its collection and field. */
  private readonly relationTables = new Map<string, { col: ResolvedCollection; field: string }>()
  private readonly encoded = new Map<string, Row>()
  /** The cron job the world reports due, in turn (`null`: none). */
  dueJob: JobName | null = null
  /** Each job that recorded a run (`np_jobs`), in order. */
  readonly ranJobs: string[] = []

  constructor(
    readonly config: ResolvedConfig,
    /** The path of an entry's item page, or `null` when its collection has none. */
    private readonly itemPath: (collection: string, locale: string, slug: string) => string | null,
    /**
     * The owner's stored password (`makeVerifier` of `WARM_KEY` and `WARM_SALT`) and the
     * SHA-256 hex of `WARM_TOKEN_SECRET`: WebCrypto results, so the warm-up computes them.
     */
    private readonly secrets: { verifier: string; tokenHash: string },
  ) {
    for (const col of config.collections.values()) {
      const t = col.tables
      this.tables.set(t.main, { col, kind: 'main' })
      this.tables.set(t.locales, { col, kind: 'locales' })
      if (t.draftMain !== null) this.tables.set(t.draftMain, { col, kind: 'draftMain' })
      if (t.draftLocales !== null) this.tables.set(t.draftLocales, { col, kind: 'draftLocales' })
      for (const [field, r] of Object.entries(t.relations)) {
        this.relationTables.set(r.live, { col, field })
        this.relationTables.set(r.draft, { col, field })
      }
    }
  }

  /** The entries of `col`. */
  idsOf(col: ResolvedCollection): string[] {
    return col.singleton ? ['_'] : [...WARM_ENTRIES]
  }

  /** The number (from 1) of entry `id`: its values and slug depend on it. */
  private numberOf(id: string): number {
    const i = WARM_ENTRIES.indexOf(id as (typeof WARM_ENTRIES)[number])
    return i < 0 ? 1 : i + 1
  }

  /** The entry a relation of entry `n` of `col` points to in collection `to`. */
  private targetOf(col: ResolvedCollection, to: string, n: number): string {
    const target = this.config.collections.get(to)
    if (target === undefined) return WARM_ENTRIES[0]
    const ids = this.idsOf(target)
    // An entry relates to the other entry of its own collection, else to the first one.
    return (to === col.name ? ids[n % ids.length] : ids[0]) ?? WARM_ENTRIES[0]
  }

  /**
   * A valid value of `def` (of `col`, or of a form), or `null` when none of the candidates
   * passes its rules.
   */
  private valueOf(def: FieldDef, col: ResolvedCollection | null, n: number): unknown {
    const clip = (s: string, max: number | undefined) => (max === undefined ? s : s.slice(0, max))
    switch (def.kind) {
      case 'text': {
        const candidates = [
          `Example ${n}`,
          'example',
          '+84 90 123 4567',
          `${this.config.site.origin}/`,
          '/example',
        ]
        return (
          candidates
            .map((c) => clip(c, def.maxLength))
            .find((c) => def.pattern === undefined || def.pattern.test(c)) ?? null
        )
      }
      case 'textarea':
        return clip(`An example text, number ${n}.`, def.maxLength)
      case 'richText':
        return { doc: richDoc(n) }
      case 'number': {
        const value = def.min ?? 1
        return def.max !== undefined && value > def.max ? def.max : value
      }
      case 'boolean':
        return true
      case 'date':
        return WARM_EARLIER.slice(0, 10)
      case 'datetime':
        return WARM_EARLIER
      case 'select':
        return def.options[0] ?? null
      case 'slug':
        return warmSlug(n)
      case 'image':
        return WARM_IMAGE
      case 'images':
        return [WARM_IMAGE]
      case 'file':
        return WARM_FILE
      case 'relation': {
        if (col === null) return null
        return def.many === true ? [this.targetOf(col, def.to, n)] : this.targetOf(col, def.to, n)
      }
      case 'json':
        return { example: true }
      case 'color':
        return '#336699'
      case 'group': {
        const out: Record<string, unknown> = {}
        for (const [name, f] of Object.entries(def.fields)) {
          const v = this.valueOf(f, col, n)
          if (v !== null) out[name] = v
        }
        return out
      }
    }
  }

  /**
   * The values of entry `n` of `col` (`names`: the fields; every field by default). Its
   * many-relations hold at most `limits.relationsPerPage` targets in all, so no page cuts them.
   */
  values(
    col: ResolvedCollection,
    n: number,
    names = Object.keys(col.fields),
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    let relations = this.config.limits.relationsPerPage
    for (const name of names) {
      const def = col.fields[name] as FieldDef
      if (def.kind === 'relation' && def.many === true) {
        if (relations <= 0) continue
        relations--
      }
      const v = this.valueOf(def, col, n)
      // Entry 1 is indexable (every boolean is `true` but this one), entry 2 is not: the feed
      // lists entry 1, and its pages have their hreflang links and language switcher.
      if (name === 'seo' && isRecord(v) && Object.hasOwn(v, 'noindex')) v.noindex = n !== 1
      if (v !== null) out[name] = v
    }
    return out
  }

  /** A valid submission of `form`: a value for each field but its attachments. */
  formValues(form: ResolvedForm): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [name, def] of Object.entries(form.fields)) {
      if (isAttachments(def)) continue
      const v = this.valueOf(def, null, 1)
      if (v !== null) out[name] = v
    }
    return out
  }

  /** The stored row of the submission of `form`, as its export reads it. */
  private submissionRow(form: ResolvedForm): Row {
    const values = Object.entries(this.formValues(form)).map(([k, v]) => [
      k,
      typeof v === 'boolean' ? (v ? 1 : 0) : v,
    ])
    return {
      id: WARM_SUBMISSION,
      created_at: WARM_EARLIER,
      status: Object.keys(form.statuses)[0] ?? null,
      note: null,
      page: '/',
      country: null,
      ...Object.fromEntries(values),
    }
  }

  /**
   * The `np_jobs` rows: every job ran at the tick and left no work, but the due one. A due
   * purge flush or delivery job has a queue instead (`rows`); a due timer job ran long ago.
   */
  private jobRows(): Row[] {
    return ALL_JOBS.map((name) => ({
      name,
      last_run_at: name === this.dueJob && TIMER_JOBS.includes(name) ? WARM_LONG_AGO : WARM_NOW,
      more: 0,
    }))
  }

  /** The many-relation fields of entry `n` of `col` that hold a target (see `values`). */
  private relationFields(col: ResolvedCollection): string[] {
    return Object.keys(col.tables.relations).slice(0, this.config.limits.relationsPerPage)
  }

  /** The stored columns of `names` for entry `n` of `col`, encoded once. */
  private encodedFields(col: ResolvedCollection, names: string[], n: number, key: string): Row {
    const cacheKey = `${col.name}\n${n}\n${key}`
    let row = this.encoded.get(cacheKey)
    if (row === undefined) {
      row = encodeFields(col, names, this.values(col, n, names))
      this.encoded.set(cacheKey, row)
    }
    return row
  }

  /** A main row of entry `id` of `col`; a draft row also has the review columns. */
  mainRow(col: ResolvedCollection, id: string, draft = false): Row {
    return {
      id,
      created_at: WARM_EARLIER,
      updated_at: WARM_EARLIER,
      created_by: WARM_USER,
      updated_by: WARM_USER,
      published_at: WARM_EARLIER,
      ...(draft ? { review_requested_at: null, review_requested_by: null } : {}),
      ...this.encodedFields(col, col.sharedFields, this.numberOf(id), 'shared'),
    }
  }

  /** The locale row of entry `id` of `col` in `locale`; a live row has `published_at`. */
  localeRow(col: ResolvedCollection, id: string, locale: string, live = false): Row {
    return {
      entry_id: id,
      locale,
      updated_at: WARM_EARLIER,
      ...(live ? { published_at: WARM_EARLIER } : {}),
      ...this.encodedFields(col, col.localizedFields, this.numberOf(id), 'localized'),
    }
  }

  private localeRows(col: ResolvedCollection, ids: string[], live = false): Row[] {
    return ids.flatMap((id) =>
      this.config.locales.available.map((locale) => this.localeRow(col, id, locale, live)),
    )
  }

  /** The `np_media` row of `id` (an image, or the file), with `media_id`. */
  mediaRow(id: string): Row {
    const file = id === WARM_FILE
    return {
      media_id: id,
      id,
      kind: file ? 'file' : 'image',
      mime: file ? 'application/pdf' : 'image/webp',
      filename: file ? 'example.pdf' : 'example.webp',
      size: WARM_VARIANT_BYTES,
      width: file ? null : 1600,
      height: file ? null : 900,
      variants: file ? null : JSON.stringify([variant(id, 800), variant(id, 1600)]),
      file_key: file ? `media/${id}/example.pdf` : null,
      alt: JSON.stringify({ [this.config.locales.default]: 'Example' }),
      search: 'example',
      created_by: WARM_USER,
      created_at: WARM_EARLIER,
      updated_at: WARM_EARLIER,
    }
  }

  /** The pending record of the warm-up's upload: an image of two variants. */
  pendingRecord(): Record<string, unknown> {
    return {
      kind: 'image',
      mime: 'image/webp',
      filename: 'example.webp',
      size: WARM_VARIANT_BYTES,
      width: 1600,
      height: 900,
      variants: [variant(WARM_UPLOAD, 800), variant(WARM_UPLOAD, 1600)],
      fileKey: null,
      alt: { [this.config.locales.default]: 'Example' },
    }
  }

  private userRow(): Row {
    return {
      id: WARM_USER,
      email: WARM_EMAIL,
      name: 'Example',
      password_hash: this.secrets.verifier,
      disabled: 0,
      created_at: WARM_EARLIER,
      updated_at: WARM_EARLIER,
    }
  }

  /** The rows of statement `sql` (whitespace collapsed) bound to `params`. */
  rows(sql: string, params: unknown[]): Row[] {
    if (sql.startsWith('WITH ')) return this.read(sql, params)
    let m = /^SELECT \* FROM (\w+) WHERE (?:id|entry_id) = \?$/.exec(sql)
    if (m !== null) return this.tableRows(m[1] as string, [String(params[0])])
    m = /^SELECT target_id FROM (\w+) WHERE entry_id = \?/.exec(sql)
    if (m !== null) {
      const r = this.relationTables.get(m[1] as string)
      if (r === undefined) return []
      const def = r.col.fields[r.field] as FieldDef
      if (def.kind !== 'relation') return []
      return [{ target_id: this.targetOf(r.col, def.to, this.numberOf(String(params[0]))) }]
    }
    if (sql.includes('FROM np_sessions s JOIN np_users u')) {
      return [
        {
          user_id: WARM_USER,
          // Over an hour ago: the session's sliding refresh is due.
          last_seen_at: WARM_EARLIER,
          expires_at: WARM_EXPIRES,
          absolute_expires_at: WARM_EXPIRES,
          password_hash: this.secrets.verifier,
        },
      ]
    }
    if (sql.startsWith('SELECT user_id, secret_hash, permissions, expires_at, revoked_at FROM')) {
      if (params[0] !== WARM_TOKEN_ID) return []
      const token = { user_id: WARM_USER, secret_hash: this.secrets.tokenHash }
      return [{ ...token, permissions: '["*"]', expires_at: null, revoked_at: null }]
    }
    if (sql.startsWith('SELECT u.id FROM np_users u JOIN np_api_tokens t'))
      return [{ id: WARM_USER }]
    if (sql.startsWith('SELECT DISTINCT rp.permission')) return [{ permission: '*' }]
    if (/FROM np_users WHERE (?:email|id) = \?/.test(sql)) return [this.userRow()]
    if (sql.startsWith('SELECT ur.role_id')) return [{ role_id: 'owner' }]
    if (sql.startsWith('SELECT value FROM np_secrets')) return [{ value: WARM_SECRET_HEX }]
    if (sql.startsWith('INSERT INTO np_login_attempts') && sql.includes(' RETURNING ')) {
      return [{ failures: 1, window_start: WARM_NOW, locked_until: null }]
    }
    if (sql.startsWith('SELECT j.value AS media_id, md.* FROM json_each(?)')) {
      return this.idsParam([params[0]]).map((id) => this.mediaRow(id))
    }
    if (sql.includes('FROM np_media_pending WHERE id = ?')) {
      return [
        {
          id: WARM_UPLOAD,
          record: JSON.stringify(this.pendingRecord()),
          actor: WARM_USER,
          expires_at: WARM_EXPIRES,
        },
      ]
    }
    if (sql.startsWith('SELECT * FROM np_media WHERE id = ?'))
      return [this.mediaRow(String(params[0]))]
    if (sql.includes('FROM np_entry_paths p WHERE p.collection = ?1 AND p.locale = ?2 AND')) {
      return this.sitemapRows(String(params[0]), String(params[1]))
    }
    m =
      /^SELECT id FROM (?:\(SELECT id FROM (\w+) UNION SELECT id FROM \w+\)|(\w+)) WHERE id > \?/.exec(
        sql,
      )
    if (m !== null) {
      const col = this.tables.get((m[1] ?? m[2]) as string)?.col
      return col === undefined ? [] : this.idsOf(col).map((id) => ({ id }))
    }
    m =
      /^SELECT (.+?) FROM (\w+) WHERE (?:id|entry_id) IN \(SELECT value FROM json_each\(\?\)\)$/.exec(
        sql,
      )
    if (m !== null) {
      const rows = this.tableRows(m[2] as string, this.idsParam(params))
      return m[1] === '*' ? rows : rows.map((row) => selected(row, m?.[1] as string))
    }
    m = /^SELECT \* FROM "(\w+)" ORDER BY created_at DESC, id DESC LIMIT \?$/.exec(sql)
    if (m !== null) {
      const form = [...this.config.forms.values()].find((f) => f.table === m?.[1])
      return form === undefined ? [] : [this.submissionRow(form)]
    }
    m = /^INSERT INTO "(\w+)" \(([^)]*)\) VALUES \(.*\) RETURNING \*$/.exec(sql)
    if (m !== null) {
      // A submission: the row as inserted.
      const columns = (m[2] as string).split(', ').map((c) => c.replace(/"/g, ''))
      return [{ note: null, ...Object.fromEntries(columns.map((c, i) => [c, params[i]])) }]
    }
    if (sql.startsWith('SELECT 1 AS open FROM np_form_uploads_pending')) return [{ open: 1 }]
    if (sql === 'SELECT key, n FROM np_counters WHERE collection = ?') {
      const locales = this.config.locales.available.map((l) => `locale:${l}`)
      return ['total', 'published', ...locales].map((key) => ({ key, n: WARM_ENTRIES.length }))
    }
    // The dashboard's review total.
    if (sql.startsWith('SELECT COALESCE(SUM(n), 0) AS n FROM np_counters')) return [{ n: 0 }]
    const cron = this.cronRows(sql, params)
    if (cron !== null) return cron
    if (sql.startsWith('SELECT collection, locale, COUNT(*) AS n FROM np_entry_paths')) {
      return [...this.config.collections.values()].flatMap((col) =>
        this.config.locales.available.flatMap((locale) =>
          this.itemPath(col.name, locale, warmSlug(1)) === null
            ? []
            : [{ collection: col.name, locale, n: WARM_ENTRIES.length }],
        ),
      )
    }
    return []
  }

  /** The rows of a statement of the cron (`jobs.ts`), or `null` for any other statement. */
  private cronRows(sql: string, params: unknown[]): Row[] | null {
    const due = this.dueJob
    if (sql.startsWith('INSERT INTO np_jobs ')) {
      this.ranJobs.push(String(params[0]))
      return []
    }
    if (sql === 'SELECT name, last_run_at, more FROM np_jobs') return this.jobRows()
    if (sql === 'SELECT COUNT(*) AS n FROM (SELECT 1 FROM np_purge_queue LIMIT ?)') {
      return [{ n: due === 'purge.flush' ? 1 : 0 }]
    }
    if (sql.startsWith('SELECT tag, enqueued_at, attempts FROM np_purge_queue')) {
      if (due !== 'purge.flush') return []
      return [{ tag: allCacheTag(this.config), enqueued_at: WARM_EARLIER, attempts: null }]
    }
    if (sql === 'SELECT COUNT(*) AS n FROM (SELECT 1 FROM np_deliveries LIMIT ?)')
      return [{ n: due === 'deliveries' ? 1 : 0 }]
    if (sql.startsWith('SELECT id, event, attempts FROM np_deliveries')) {
      if (due !== 'deliveries') return []
      return [{ id: 'warmupdelivr', event: JSON.stringify({ type: WARM_EVENT }), attempts: 0 }]
    }
    if (sql.startsWith('SELECT id, keys FROM np_media_pending WHERE expires_at <= ?')) {
      return [{ id: WARM_UPLOAD, keys: JSON.stringify([variant(WARM_UPLOAD, 800).key]) }]
    }
    if (sql.startsWith('SELECT submission_id, form FROM np_form_uploads_pending WHERE')) {
      const [form] = this.config.forms.keys()
      return form === undefined ? [] : [{ submission_id: WARM_FORM_UPLOAD, form }]
    }
    return null
  }

  /** The ids of the first parameter that is a JSON array of strings, else `[]`. */
  private idsParam(params: unknown[]): string[] {
    for (const p of params) {
      if (typeof p !== 'string' || !p.startsWith('[')) continue
      try {
        const ids: unknown = JSON.parse(p)
        if (Array.isArray(ids) && ids.every((id) => typeof id === 'string')) return ids
      } catch {
        // Not JSON: another parameter.
      }
    }
    return []
  }

  /** The rows of a table of a collection for entries `ids` (none for an unknown table). */
  private tableRows(table: string, ids: string[]): Row[] {
    const t = this.tables.get(table)
    if (t === undefined) return []
    switch (t.kind) {
      case 'main':
        return ids.map((id) => this.mainRow(t.col, id))
      case 'draftMain':
        return ids.map((id) => this.mainRow(t.col, id, true))
      case 'locales':
        return this.localeRows(t.col, ids, true)
      case 'draftLocales':
        return this.localeRows(t.col, ids)
    }
  }

  /**
   * The rows of a content read (`WITH m AS (…)`, `content/repo-read.ts`, `summaries.ts`). A
   * main row that carries the media its entry uses (`_media`) gets the image and the file.
   */
  private read(sql: string, params: unknown[]): Row[] {
    const at = sql.indexOf(USAGE_COLUMN_START)
    if (at < 0) return this.readRows(sql, params)
    const end = sql.indexOf(USAGE_COLUMN_END, at) + USAGE_COLUMN_END.length
    const media = JSON.stringify([this.mediaRow(WARM_IMAGE), this.mediaRow(WARM_FILE)])
    return this.readRows(sql.slice(0, at) + sql.slice(end), params).map((row) => ({
      ...row,
      _media: media,
    }))
  }

  /**
   * The rows of a content read without media (`read`). A page that carries its sort key
   * (`pageByKeys`, `localeDriver`) has it in its main rows as `_sort` and `_sort_id`: the date
   * searches take their page from those two (`keyedPage`), and would drop a row without them.
   */
  private readRows(sql: string, params: unknown[]): Row[] {
    const rows = this.unsortedRows(sql, params)
    if (!/ AS _sort_id\b/.test(sql)) return rows
    return rows.map((row) =>
      row.id === undefined ? row : { ...row, _sort: row.created_at ?? null, _sort_id: row.id },
    )
  }

  /** The rows of `readRows`, without the sort key of their page. */
  private unsortedRows(sql: string, params: unknown[]): Row[] {
    const from = / FROM (\w+) [ld]\b/.exec(sql)
    const col = from === null ? undefined : this.tables.get(from[1] as string)?.col
    if (col === undefined) return []
    const listed = this.idsParam(params)
    const ids = listed.length > 0 ? listed : this.idsOf(col)
    if (sql.includes('? AS _block')) {
      const blocks = new Set(params.filter((p) => typeof p === 'string' && DASHBOARD_BLOCKS.has(p)))
      const id = ids[0] as string
      return [...blocks].map((block) => ({
        _block: block,
        ...this.mainRow(col, id, true),
        _draft: 1,
        _live: 1,
        _shared_changed: 0,
        _status: JSON.stringify(
          Object.fromEntries(this.config.locales.available.map((l) => [l, 'changed'])),
        ),
        _title: `Example ${this.numberOf(id)}`,
        _slug: warmSlug(this.numberOf(id)),
      }))
    }
    if (sql.includes('? AS field')) {
      const fields = new Set(this.relationFields(col))
      const asked = new Set(
        params.filter((p): p is string => typeof p === 'string' && fields.has(p)),
      )
      return ids.flatMap((id) =>
        [...asked].map((field) => {
          const def = col.fields[field] as FieldDef
          const to = def.kind === 'relation' ? def.to : col.name
          return {
            field,
            entry_id: id,
            target_id: this.targetOf(col, to, this.numberOf(id)),
            position: 0,
          }
        }),
      )
    }
    // A list's total, over `m` or through the live locale table's sort copies (`x`).
    if (/ SELECT COUNT\(\*\) AS n FROM (?:m |\w+ x CROSS JOIN m )/.test(sql)) {
      return [{ n: ids.length }]
    }
    // A related views read (`relatedViewsRead`, `relationTargetsRead`) or a summary list
    // (`summaryListStatement`): each main row with its locale row, if any. Relation targets
    // and a list's page are every entry of the collection.
    if (/\) SELECT [ms]\.\*(?: FROM (?:json_each|ids j)|, lc\.entry_id, lc\.locale)/.test(sql)) {
      const locale = params.find(
        (p): p is string => typeof p === 'string' && this.config.locales.available.includes(p),
      )
      return ids.map((id) => ({
        ...this.mainRow(col, id),
        _draft: 0,
        ...(locale === undefined ? {} : this.localeRow(col, id, locale)),
      }))
    }
    // The live slug and noindex of the picked entry in every locale (`liveLocaleRowsRead`).
    if (/\) SELECT l\.id AS entry_id, /.test(sql)) return this.liveLocaleRows(col, ids[0])
    if (/\) SELECT \* FROM lc /.test(sql)) {
      return this.localeRows(col, ids).map((row) => ({ ...row, _draft: 0 }))
    }
    const raw = /\) SELECT \* FROM (\w+) WHERE (?:id|entry_id) IN \(SELECT id FROM p\)$/.exec(sql)
    if (raw !== null) return this.tableRows(raw[1] as string, ids.slice(0, 1))
    // The main rows of a read: `SELECT *` (or `m.*` of a page selected through the live locale
    // table's sort copies), or `SELECT s.*` of it with their media.
    if (/\) SELECT (?:s\.\* FROM \(SELECT )?(?:\* FROM m |m\.\*, x\.)/.test(sql)) {
      const picked = / LIMIT 1(?:\) s)?$/.test(sql) ? ids.slice(0, 1) : ids
      return picked.map((id) => ({ ...this.mainRow(col, id), _draft: 0 }))
    }
    return []
  }

  /** The rows of `liveLocaleRowsRead` for entry `id` of `col`: one per locale. */
  private liveLocaleRows(col: ResolvedCollection, id: string | undefined): Row[] {
    if (id === undefined) return []
    const seo = col.fields.seo
    const main = this.mainRow(col, id)
    return this.config.locales.available.map((locale) => {
      const row = this.localeRow(col, id, locale, true)
      const of = (field: string) => (col.localizedFields.includes(field) ? row : main)
      const value = seo === undefined ? null : decodeField('seo', seo, of('seo'))
      return {
        entry_id: id,
        locale,
        slug: col.slugField === null ? null : (of(col.slugField)[col.slugField] ?? null),
        noindex: groupOf(value).noindex === true ? 1 : 0,
      }
    })
  }

  /**
   * The rows of a collection sitemap chunk (`listAlternateRows`): every entry, with its page in
   * every locale (`alt_<i>`).
   */
  private sitemapRows(collection: string, locale: string): Row[] {
    const col = this.config.collections.get(collection)
    if (col === undefined) return []
    return this.idsOf(col).flatMap((id) => {
      const slug = warmSlug(this.numberOf(id))
      const path = this.itemPath(collection, locale, slug)
      if (path === null) return []
      const row: Row = { path, updated_at: WARM_EARLIER }
      this.config.locales.available.forEach((alt, i) => {
        row[`alt_${i}`] = this.itemPath(collection, alt, slug)
      })
      return [row]
    })
  }
}

/** A D1 statement of the stand-in database: its rows come from the world. */
class WarmStatement {
  constructor(
    private readonly world: WarmWorld,
    readonly sql: string,
    readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): WarmStatement {
    return new WarmStatement(this.world, this.sql, values)
  }

  result(): D1Result<Row> {
    return { results: this.world.rows(this.sql, this.params), success: true, meta: META }
  }

  async first(column?: string): Promise<unknown> {
    const row = this.result().results[0]
    if (row === undefined) return null
    return column === undefined ? row : (row[column] ?? null)
  }

  async all(): Promise<D1Result<Row>> {
    return this.result()
  }

  async run(): Promise<D1Result<Row>> {
    return this.result()
  }

  async raw(opts?: { columnNames?: boolean }): Promise<unknown[][]> {
    const rows = this.result().results
    const names = Object.keys(rows[0] ?? {})
    const values = rows.map((row) => names.map((name) => row[name]))
    return opts?.columnNames === true ? [names, ...values] : values
  }
}

/** A stand-in D1 database over `world`. */
export function warmDatabase(world: WarmWorld): D1Database {
  const db = {
    prepare: (sql: string) => new WarmStatement(world, sql.replace(/\s+/g, ' ').trim()),
    batch: async (stmts: WarmStatement[]) => stmts.map((s) => s.result()),
    exec: async () => ({ count: 1, duration: 0 }),
    withSession: () => db,
    dump: async () => new ArrayBuffer(0),
  }
  return db as unknown as D1Database
}

/**
 * A stand-in R2 bucket: the variants of the warm-up's upload are stored, every other key is
 * missing, and writes are dropped unread.
 */
export function warmBucket(): R2Bucket {
  const object = (key: string) => ({
    key,
    version: key,
    size: WARM_VARIANT_BYTES,
    etag: key,
    httpEtag: `"${key}"`,
    uploaded: new Date(WARM_EARLIER),
    httpMetadata: { contentType: 'image/webp' },
    customMetadata: { type: 'image/webp' },
    storageClass: 'Standard',
    checksums: {},
    writeHttpMetadata: (headers: Headers) => headers.set('content-type', 'image/webp'),
  })
  const stored = [variant(WARM_UPLOAD, 800).key, variant(WARM_UPLOAD, 1600).key]
  const bucket = {
    head: async (key: string) => (stored.includes(key) ? object(key) : null),
    get: async () => null,
    put: async (key: string) => object(key),
    delete: async () => {},
    list: async (opts: { prefix?: string } = {}) => ({
      objects: stored.filter((key) => key.startsWith(opts.prefix ?? '')).map(object),
      truncated: false,
      delimitedPrefixes: [],
    }),
  }
  return bucket as unknown as R2Bucket
}

/** A stand-in Cache: what is put is matched once (a page's second request is a hit). */
export function warmCache(): Cache {
  const stored = new Map<string, Response>()
  const keyOf = (req: RequestInfo | URL) =>
    typeof req === 'string' ? req : req instanceof URL ? req.href : req.url
  const cache = {
    match: async (req: RequestInfo | URL) => {
      const key = keyOf(req)
      const hit = stored.get(key)
      stored.delete(key)
      return hit
    },
    put: async (req: RequestInfo | URL, res: Response) => {
      stored.set(keyOf(req), res)
    },
    delete: async (req: RequestInfo | URL) => stored.delete(keyOf(req)),
  }
  return cache as unknown as Cache
}
