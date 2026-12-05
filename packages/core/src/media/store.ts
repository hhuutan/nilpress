import { batchWithSiteSecret } from '../auth/site-secret'
import type { ResolvedConfig } from '../content/resolve'
import { RepoError } from '../content/types'
import type { MediaRef } from '../site/theme'
import { newId } from '../util/id'
import { foldText } from '../util/text'
import { extensionFor, MARKUP, sniffType } from './sniff'
import {
  cleanFilename,
  contentDisposition,
  declaredExtension,
  mediaPublicUrl,
  safeFilename,
} from './urls'

/** Image types accepted for uploads, checked by magic bytes. SVG never is. */
export const IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/webp',
  'image/avif',
  'image/jpeg',
  'image/png',
  'image/gif',
])
/** The image type each accepted image extension names. */
const IMAGE_EXTENSION_TYPES: Readonly<Record<string, string>> = {
  webp: 'image/webp',
  avif: 'image/avif',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
}
export const MAX_VARIANTS = 4
export const MIN_VARIANT_WIDTH = 16
export const MAX_VARIANT_WIDTH = 4096
/** `Cache-Control` of every media object: keys never change content. */
export const MEDIA_CACHE_CONTROL = 'public, max-age=31536000, immutable'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const MAX_ALT = 1000
/** The most expired uploads one sweep removes: their keys stay within one R2 `delete`. */
const MAX_SWEEP = 1000 / MAX_VARIANTS

/** One stored size of an image. */
export interface MediaVariant {
  width: number
  height: number
  /** The R2 key, `media/<id>/w<width>.<ext>`. */
  key: string
  size: number
  mime: string
}

/** A row of `np_media`, decoded. */
export interface MediaRecord {
  id: string
  kind: 'image' | 'file'
  /** The type of the file, or of the largest image variant. */
  mime: string
  filename: string
  /** Bytes of the file, or of the largest image variant. */
  size: number
  /** The largest variant's dimensions; `null` for files. */
  width: number | null
  height: number | null
  /** Image variants by ascending width; empty for files. */
  variants: MediaVariant[]
  /** The R2 key of a file, `media/<id>/<safe-filename>`; `null` for images. */
  fileKey: string | null
  /** locale → alt text. */
  alt: Record<string, string>
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

/** A media item as the API returns it. */
export interface MediaItem {
  id: string
  kind: 'image' | 'file'
  mime: string
  filename: string
  size: number
  width: number | null
  height: number | null
  alt: Record<string, string>
  createdAt: string
  updatedAt: string
  /** The file, or the largest image variant. */
  url: string
  variants: { width: number; height: number; url: string; size: number }[]
}

/** A new image: ready-made variants (the browser resizes), the largest with `width`. */
export interface ImageUpload {
  kind: 'image'
  /** The width of the largest variant. */
  width: number
  /** The height of the largest variant; the others are scaled from it. */
  height: number
  filename: string
  alt?: Record<string, string>
  variants: { width: number; bytes: Uint8Array }[]
}

/** A new non-image file; `declaredType` counts only when the bytes are not recognised. */
export interface FileUpload {
  kind: 'file'
  filename: string
  bytes: Uint8Array
  declaredType: string | null
}

export type UploadInput = ImageUpload | FileUpload

/**
 * A new image as a client declares it before sending it: sizes, not bytes. Its keys are chosen
 * before the bytes are seen, so the extension of `filename` (`.webp`, `.avif`, `.jpg`, `.png`,
 * `.gif`) names the type of every variant; each one is then checked against its bytes.
 */
export interface ImageDeclaration {
  kind: 'image'
  width: number
  height: number
  filename: string
  alt?: Record<string, unknown>
  variants: { width: number; size: number }[]
}

/**
 * A new non-image file as a client declares it. `type` (what the browser says) names the
 * stored extension when it is one of `media.fileTypes`; the bytes decide the stored type.
 */
export interface FileDeclaration {
  kind: 'file'
  filename: string
  size: number
  type: string | null
}

export type UploadDeclaration = ImageDeclaration | FileDeclaration

/** One file of an upload, as its ticket names it: the object `media/<id>/<name>`. */
export interface PendingFile {
  name: string
  size: number
  kind: 'image' | 'file'
}

/** A record without its id, author and timestamps. */
type Draft = Omit<MediaRecord, 'id' | 'createdBy' | 'createdAt' | 'updatedAt'>

/** An upload whose files are on their way: a row of `np_media_pending`. */
export interface PendingUpload {
  id: string
  /** The record to insert once every file is stored; its types come from the stored objects. */
  draft: Draft
  actor: string | null
  expiresAt: string
}

type Issue = { path: string; code: string }

/** An object to write to R2. */
type PendingObject = { key: string; bytes: Uint8Array; httpMetadata: R2HTTPMetadata }

/** A validated upload: the record without its id, alt and timestamps, and its objects. */
type Prepared = {
  record: Omit<Draft, 'alt'>
  objects: PendingObject[]
}

/** One image variant to validate: its size and its type (`null` when not an accepted image). */
type VariantSpec = { width: number; size: number; type: string | null }

type PendingRow = { id: string; record: string; actor: string | null; expires_at: string }

type Row = {
  id: string
  kind: 'image' | 'file'
  mime: string
  filename: string | null
  size: number | null
  width: number | null
  height: number | null
  variants: string | null
  file_key: string | null
  alt: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

/** Every column `mediaRecordOf` reads, the compiler checks: none missing, none extra. */
const RECORD_COLUMNS: Record<keyof Row, true> = {
  id: true,
  kind: true,
  mime: true,
  filename: true,
  size: true,
  width: true,
  height: true,
  variants: true,
  file_key: true,
  alt: true,
  created_by: true,
  created_at: true,
  updated_at: true,
}

/** The `np_media` columns of a media record (`mediaRecordOf`). */
export const MEDIA_RECORD_COLUMNS: readonly string[] = Object.keys(RECORD_COLUMNS)

/** The record of an `np_media` row. */
export const mediaRecordOf = (r: Row): MediaRecord => ({
  id: r.id,
  kind: r.kind,
  mime: r.mime,
  filename: r.filename ?? '',
  size: r.size ?? 0,
  width: r.width,
  height: r.height,
  variants: r.variants === null ? [] : JSON.parse(r.variants),
  fileKey: r.file_key,
  alt: r.alt === null ? {} : JSON.parse(r.alt),
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

const searchText = (filename: string, alt: Record<string, string>) =>
  foldText([filename, ...Object.values(alt)].join(' '))

/** The file part of a key `media/<id>/<file>`. */
const fileOf = (id: string, key: string) => key.slice(`media/${id}/`.length)

/** The R2 keys of a record's objects. */
const keysOf = (rec: Pick<MediaRecord, 'variants' | 'fileKey'>) => [
  ...rec.variants.map((v) => v.key),
  ...(rec.fileKey === null ? [] : [rec.fileKey]),
]

/** The files of a pending upload, in the order its ticket lists them (variants by width). */
export function pendingFiles(upload: PendingUpload): PendingFile[] {
  const { id, draft } = upload
  if (draft.kind === 'image') {
    return draft.variants.map((v) => ({ name: fileOf(id, v.key), size: v.size, kind: 'image' }))
  }
  return [{ name: fileOf(id, draft.fileKey ?? ''), size: draft.size, kind: 'file' }]
}

/** The lowercased extension of a name, or `''`. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** The extension stored for a type: the sniffer's, else a known document type's, else none. */
const storedExtension = (type: string) => extensionFor(type) ?? declaredExtension(type)

/** A content type as a header or a client sends it: lowercased, without its parameters. */
export function bareType(type: string | null | undefined): string {
  return type?.split(';')[0]?.trim().toLowerCase() ?? ''
}

/** The URL of the file, or of the largest image variant. */
export function recordUrl(rec: MediaRecord, config: ResolvedConfig): string {
  const key = rec.fileKey ?? rec.variants[rec.variants.length - 1]?.key ?? ''
  return mediaPublicUrl(config, rec.id, fileOf(rec.id, key))
}

/** The API view of a record. */
export function toMediaItem(rec: MediaRecord, config: ResolvedConfig): MediaItem {
  return {
    id: rec.id,
    kind: rec.kind,
    mime: rec.mime,
    filename: rec.filename,
    size: rec.size,
    width: rec.width,
    height: rec.height,
    alt: rec.alt,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    url: recordUrl(rec, config),
    variants: rec.variants.map((v) => ({
      width: v.width,
      height: v.height,
      url: mediaPublicUrl(config, rec.id, fileOf(rec.id, v.key)),
      size: v.size,
    })),
  }
}

/**
 * An image as themes receive it: the largest variant's URL and size, every variant, and the
 * alt text of `locale`, else of the default locale, else `null`.
 */
export function toMediaRef(rec: MediaRecord, locale: string, config: ResolvedConfig): MediaRef {
  return {
    url: recordUrl(rec, config),
    width: rec.width ?? 0,
    height: rec.height ?? 0,
    alt: rec.alt[locale] ?? rec.alt[config.locales.default] ?? null,
    variants: rec.variants.map((v) => ({
      width: v.width,
      url: mediaPublicUrl(config, rec.id, fileOf(rec.id, v.key)),
    })),
  }
}

/**
 * The records of `ids` in input order (unknown ids omitted, repeated ones kept once), in one
 * query with one JSON parameter, so any number of ids stays under D1's parameter limit.
 */
export async function mediaRecords(db: D1Database, ids: string[]): Promise<MediaRecord[]> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return []
  const { results } = await db
    .prepare('SELECT * FROM np_media WHERE id IN (SELECT value FROM json_each(?1))')
    .bind(JSON.stringify(unique))
    .all<Row>()
  const byId = new Map(results.map((r) => [r.id, mediaRecordOf(r)]))
  return unique.flatMap((id) => byId.get(id) ?? [])
}

const INSERT =
  'INSERT INTO np_media (id, kind, mime, filename, size, width, height, variants, file_key, ' +
  'alt, search, created_by, created_at, updated_at) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'

/** The media library: rows in D1, objects in the `MEDIA` R2 bucket. */
export class MediaStore {
  constructor(
    private readonly db: D1Database,
    private readonly bucket: R2Bucket,
    private readonly config: ResolvedConfig,
    private readonly now: () => string,
  ) {}

  /**
   * Validate and store a new item from its bytes, in one call: for seeds and scripts (the HTTP
   * API takes uploads as ticketed PUTs, `createPending` then `completeUpload`). The R2 objects
   * first, then the row. When the row cannot be written the objects are deleted again (best
   * effort). Invalid input → `validation_failed`.
   */
  async upload(input: UploadInput, actor: string | null): Promise<MediaRecord> {
    const id = newId()
    const issues: Issue[] = []
    const alt = this.checkAlt(input.kind === 'image' ? (input.alt ?? {}) : {}, issues)
    const prepared =
      input.kind === 'image'
        ? this.prepareImage(id, input, issues)
        : this.prepareFile(id, input, issues)
    if (prepared === null || issues.length > 0) {
      throw new RepoError('validation_failed', 'The upload is invalid', issues)
    }
    const at = this.now()
    const rec: MediaRecord = {
      ...prepared.record,
      id,
      alt,
      createdBy: actor,
      createdAt: at,
      updatedAt: at,
    }
    const keys = keysOf(rec)
    try {
      const puts = await Promise.allSettled(
        prepared.objects.map((o) =>
          this.bucket.put(o.key, o.bytes, { httpMetadata: o.httpMetadata }),
        ),
      )
      const failed = puts.find((p) => p.status === 'rejected')
      if (failed !== undefined) throw failed.reason
      await this.insertStatement(rec).run()
    } catch (err) {
      await this.removeObjects(keys)
      throw err
    }
    return rec
  }

  /**
   * Validate a declared upload and record it as pending until `expiresAt`: what a ticket then
   * allows to send. Returns the upload, its files, and the site secret to sign the ticket with,
   * read in the same D1 batch as the insert. Invalid input → `validation_failed`.
   */
  async createPending(
    input: UploadDeclaration,
    actor: string | null,
    expiresAt: string,
  ): Promise<{ upload: PendingUpload; files: PendingFile[]; secret: Uint8Array }> {
    const id = newId()
    const issues: Issue[] = []
    const alt = this.checkAlt(input.kind === 'image' ? (input.alt ?? {}) : {}, issues)
    const record =
      input.kind === 'image'
        ? this.declaredImage(id, input, issues)
        : this.declaredFile(id, input, issues)
    if (record === null || issues.length > 0) {
      throw new RepoError('validation_failed', 'The upload is invalid', issues)
    }
    const upload: PendingUpload = { id, draft: { ...record, alt }, actor, expiresAt }
    const { secret } = await batchWithSiteSecret(this.db, [
      this.db
        .prepare(
          'INSERT INTO np_media_pending (id, keys, record, actor, expires_at) VALUES (?, ?, ?, ?, ?)',
        )
        .bind(id, JSON.stringify(keysOf(record)), JSON.stringify(upload.draft), actor, expiresAt),
    ])
    return { upload, files: pendingFiles(upload), secret }
  }

  /**
   * The pending upload `id` (`null` once completed, swept or expired) and the site secret, in
   * one D1 call.
   */
  async openPending(id: string): Promise<{ upload: PendingUpload | null; secret: Uint8Array }> {
    const { secret, results } = await batchWithSiteSecret<PendingRow>(this.db, [
      this.db
        .prepare(
          'SELECT id, record, actor, expires_at FROM np_media_pending WHERE id = ? AND expires_at > ?',
        )
        .bind(id, this.now()),
    ])
    const row = results[0]?.results[0]
    const upload =
      row === undefined
        ? null
        : { id: row.id, draft: JSON.parse(row.record), actor: row.actor, expiresAt: row.expires_at }
    return { upload, secret }
  }

  /**
   * Whether `type` may be stored as `file`: an accepted image type for a variant, one of
   * `media.fileTypes` for a file; never markup. The name must carry the type's extension, when
   * it has one, so that the object's URL and download name match what it holds.
   */
  accepts(file: PendingFile, type: string): boolean {
    if (type === MARKUP) return false
    if (file.kind === 'image' && !IMAGE_TYPES.has(type)) return false
    if (file.kind === 'file' && !this.config.media.fileTypes.includes(type)) return false
    const ext = storedExtension(type)
    return ext === null ? file.kind === 'file' : extensionOf(file.name) === ext
  }

  /**
   * The metadata of a stored file of `upload`: its type, immutable caching, a download name
   * for files, and the type again in `customMetadata.type` (read back by `completeUpload`).
   */
  objectMetadata(
    upload: PendingUpload,
    file: PendingFile,
    type: string,
  ): { httpMetadata: R2HTTPMetadata; customMetadata: Record<string, string> } {
    const httpMetadata: R2HTTPMetadata = { contentType: type, cacheControl: MEDIA_CACHE_CONTROL }
    if (file.kind === 'file') {
      httpMetadata.contentDisposition = contentDisposition(
        upload.draft.filename || file.name,
        file.name,
      )
    }
    return { httpMetadata, customMetadata: { type } }
  }

  /**
   * Turn a pending upload into a media item. One R2 listing of `media/<id>/` must show every
   * file with its declared size and an accepted type, else `conflict` with `details` naming
   * each file (`missing`, `size` or `type`). Then one batch inserts the record, deletes the
   * pending row and runs `extra` (the audit row).
   */
  async completeUpload(
    upload: PendingUpload,
    extra: D1PreparedStatement[] = [],
  ): Promise<MediaRecord> {
    const prefix = `media/${upload.id}/`
    const listed = await this.bucket.list({ prefix, include: ['customMetadata'] })
    const stored = new Map(listed.objects.map((o) => [o.key, o]))
    const issues: Issue[] = []
    const types = new Map<string, string>()
    for (const file of pendingFiles(upload)) {
      const object = stored.get(prefix + file.name)
      const type = object?.customMetadata?.type
      if (object === undefined) issues.push({ path: file.name, code: 'missing' })
      else if (object.size !== file.size) issues.push({ path: file.name, code: 'size' })
      else if (type === undefined || !this.accepts(file, type)) {
        issues.push({ path: file.name, code: 'type' })
      } else types.set(prefix + file.name, type)
    }
    if (issues.length > 0) {
      throw new RepoError('conflict', 'Some files of the upload are missing or wrong', issues)
    }
    const { draft } = upload
    const variants = draft.variants.map((v) => ({ ...v, mime: types.get(v.key) ?? v.mime }))
    const top = variants[variants.length - 1]
    const at = this.now()
    const rec: MediaRecord = {
      ...draft,
      id: upload.id,
      mime: top?.mime ?? types.get(draft.fileKey ?? '') ?? draft.mime,
      variants,
      createdBy: upload.actor,
      createdAt: at,
      updatedAt: at,
    }
    await this.db.batch([
      this.insertStatement(rec),
      this.db.prepare('DELETE FROM np_media_pending WHERE id = ?').bind(upload.id),
      ...extra,
    ])
    return rec
  }

  /**
   * Remove up to `limit` (1 to 250) uploads that expired by `now`, oldest first: their R2
   * objects, then their pending rows. `more` is true when others are left.
   */
  async sweepExpired(now: string, limit: number): Promise<{ removed: number; more: boolean }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SWEEP) {
      throw new RangeError(`limit must be an integer between 1 and ${MAX_SWEEP}`)
    }
    const { results } = await this.db
      .prepare(
        'SELECT id, keys FROM np_media_pending WHERE expires_at <= ? ' +
          'ORDER BY expires_at, id LIMIT ?',
      )
      .bind(now, limit + 1)
      .all<{ id: string; keys: string }>()
    const due = results.slice(0, limit)
    if (due.length === 0) return { removed: 0, more: false }
    const keys = due.flatMap((r) => JSON.parse(r.keys) as string[])
    // Objects first: when this fails the rows stay, and the next sweep tries again.
    if (keys.length > 0) await this.bucket.delete(keys)
    await this.db
      .prepare('DELETE FROM np_media_pending WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(due.map((r) => r.id)))
      .run()
    return { removed: due.length, more: results.length > limit }
  }

  async get(id: string): Promise<MediaRecord | null> {
    const row = await this.db.prepare('SELECT * FROM np_media WHERE id = ?').bind(id).first<Row>()
    return row === null ? null : mediaRecordOf(row)
  }

  /** The records of `ids` in input order; unknown ids are omitted, repeated ones kept once. */
  getMany(ids: string[]): Promise<MediaRecord[]> {
    return mediaRecords(this.db, ids)
  }

  /**
   * Newest first, `limit` (1 to 100, default 50) at a time; `next` is the `before` of the
   * following page. `q` matches the folded file name and alt texts. With `ids`, those records
   * in that order and every other option is ignored.
   */
  async list(q: {
    kind?: 'image' | 'file' | undefined
    q?: string | undefined
    before?: string | undefined
    limit?: number | undefined
    ids?: string[] | undefined
  }): Promise<{ items: MediaRecord[]; next: string | null }> {
    if (q.ids !== undefined) return { items: await this.getMany(q.ids), next: null }
    const limit = q.limit ?? DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new RepoError('bad_request', `limit must be an integer between 1 and ${MAX_LIMIT}`)
    }
    const where: string[] = []
    const params: unknown[] = []
    if (q.kind !== undefined) {
      where.push('kind = ?')
      params.push(q.kind)
    }
    const term = foldText(q.q ?? '')
    if (term !== '') {
      where.push("search LIKE ? ESCAPE '\\'")
      params.push(`%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`)
    }
    if (q.before !== undefined) {
      const at = q.before.lastIndexOf(',')
      if (at < 1) throw new RepoError('bad_request', 'before must be "<createdAt>,<id>"')
      const [ts, id] = [q.before.slice(0, at), q.before.slice(at + 1)]
      // A row value: SQLite seeks the (created_at, id) index to it, where the OR form scans.
      where.push('(created_at, id) < (?, ?)')
      params.push(ts, id)
    }
    const sql =
      'SELECT * FROM np_media' +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ' ORDER BY created_at DESC, id DESC LIMIT ?'
    const { results } = await this.db
      .prepare(sql)
      .bind(...params, limit + 1)
      .all<Row>()
    const page = results.slice(0, limit).map(mediaRecordOf)
    const last = page[page.length - 1]
    return {
      items: page,
      next: results.length > limit && last !== undefined ? `${last.createdAt},${last.id}` : null,
    }
  }

  /**
   * Replace the alt texts (keys must be available locales; empty texts are dropped) and/or
   * rename the item. The R2 objects keep their keys.
   */
  async update(
    id: string,
    patch: { alt?: Record<string, string>; filename?: string },
  ): Promise<MediaRecord> {
    const rec = await this.get(id)
    if (rec === null) throw new RepoError('not_found', 'Media not found')
    const issues: Issue[] = []
    const alt = patch.alt === undefined ? rec.alt : this.checkAlt(patch.alt, issues)
    let filename = rec.filename
    if (patch.filename !== undefined) {
      filename = cleanFilename(patch.filename)
      if (filename === '') issues.push({ path: 'filename', code: 'required' })
    }
    if (issues.length > 0) throw new RepoError('validation_failed', 'The update is invalid', issues)
    const updatedAt = this.now()
    await this.db
      .prepare('UPDATE np_media SET alt = ?, filename = ?, search = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(alt), filename, searchText(filename, alt), updatedAt, id)
      .run()
    return { ...rec, alt, filename, updatedAt }
  }

  /**
   * Delete an item: refused with `conflict` (details `{ usage }`) while it is used, unless
   * `force`. The usage check is part of the delete statement itself; with `force`, the usage
   * rows go in the same batch. The R2 objects go only after the row (a failure there is logged
   * and leaves orphans).
   */
  async delete(id: string, opts: { force: boolean }): Promise<void> {
    const rec = await this.get(id)
    if (rec === null) throw new RepoError('not_found', 'Media not found')
    // One statement checks the usage and deletes, so a usage row written meanwhile is never lost.
    const remove = this.db
      .prepare(
        'DELETE FROM np_media WHERE id = ? ' +
          'AND NOT EXISTS (SELECT 1 FROM np_media_usage WHERE media_id = ?)',
      )
      .bind(id, id)
    const results = await this.db.batch([
      ...(opts.force
        ? [this.db.prepare('DELETE FROM np_media_usage WHERE media_id = ?').bind(id)]
        : []),
      remove,
    ])
    if ((results.at(-1)?.meta.changes ?? 0) === 0) {
      if ((await this.get(id)) === null) throw new RepoError('not_found', 'Media not found')
      throw new RepoError('conflict', 'The media item is in use', { usage: await this.usage(id) })
    }
    // Only once the record is gone, so a refused delete keeps every object.
    await this.removeObjects(keysOf(rec))
  }

  /** The entries that use an item. */
  async usage(id: string): Promise<{ collection: string; entryId: string }[]> {
    const { results } = await this.db
      .prepare(
        'SELECT collection, entry_id FROM np_media_usage WHERE media_id = ? ' +
          'ORDER BY collection, entry_id',
      )
      .bind(id)
      .all<{ collection: string; entry_id: string }>()
    return results.map((r) => ({ collection: r.collection, entryId: r.entry_id }))
  }

  /** The `np_media` insert of a record. */
  private insertStatement(rec: MediaRecord): D1PreparedStatement {
    return this.db
      .prepare(INSERT)
      .bind(
        rec.id,
        rec.kind,
        rec.mime,
        rec.filename,
        rec.size,
        rec.width,
        rec.height,
        rec.kind === 'image' ? JSON.stringify(rec.variants) : null,
        rec.fileKey,
        JSON.stringify(rec.alt),
        searchText(rec.filename, rec.alt),
        rec.createdBy,
        rec.createdAt,
        rec.updatedAt,
      )
  }

  private async removeObjects(keys: string[]): Promise<void> {
    if (keys.length === 0) return
    try {
      await this.bucket.delete(keys)
    } catch (err) {
      console.error(`Nilpress: could not delete media objects ${keys.join(', ')}`, err)
    }
  }

  /** Alt texts keyed by available locales, trimmed, empty ones dropped. */
  private checkAlt(alt: Record<string, unknown>, issues: Issue[]): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [locale, text] of Object.entries(alt)) {
      const path = `alt.${locale}`
      if (!this.config.locales.available.includes(locale)) issues.push({ path, code: 'locale' })
      else if (typeof text !== 'string') issues.push({ path, code: 'type' })
      else if (text.length > MAX_ALT) issues.push({ path, code: 'max_length' })
      else if (text.trim() !== '') out[locale] = text.trim()
    }
    return out
  }

  /** An image from its bytes: each variant's type is sniffed. */
  private prepareImage(id: string, input: ImageUpload, issues: Issue[]): Prepared | null {
    const specs = input.variants.map((v) => {
      const mime = sniffType(v.bytes)
      return {
        width: v.width,
        size: v.bytes.byteLength,
        type: mime !== null && IMAGE_TYPES.has(mime) ? mime : null,
      }
    })
    const record = this.imageRecord(id, input, specs, issues)
    if (record === null) return null
    const bytes = new Map(input.variants.map((v) => [v.width, v.bytes]))
    return {
      record,
      objects: record.variants.map((v) => ({
        key: v.key,
        bytes: bytes.get(v.width) as Uint8Array,
        httpMetadata: { contentType: v.mime, cacheControl: MEDIA_CACHE_CONTROL },
      })),
    }
  }

  /** A declared image: the extension of its file name names every variant's type. */
  private declaredImage(
    id: string,
    input: ImageDeclaration,
    issues: Issue[],
  ): Omit<Draft, 'alt'> | null {
    const type = IMAGE_EXTENSION_TYPES[extensionOf(cleanFilename(input.filename))] ?? null
    if (type === null) issues.push({ path: 'filename', code: 'type' })
    for (const v of input.variants) {
      if (!Number.isSafeInteger(v.size) || v.size < 1) {
        issues.push({ path: `variant_${v.width}`, code: 'range' })
      }
    }
    const specs = input.variants.map((v) => ({ width: v.width, size: v.size, type }))
    const own: Issue[] = []
    const record = this.imageRecord(id, input, specs, own)
    // Without a type every variant would repeat the file name's issue.
    issues.push(...(type === null ? own.filter((i) => i.code !== 'type') : own))
    return record
  }

  /**
   * The record of an image (without alt): 1 to 4 variants 16 to 4096 pixels wide, each width
   * once, each of an accepted image type, the largest `width` wide. Keys are
   * `media/<id>/w<width>.<ext>`; heights are scaled from the largest variant's.
   */
  private imageRecord(
    id: string,
    input: { width: number; height: number; filename: string },
    specs: VariantSpec[],
    issues: Issue[],
  ): Omit<Draft, 'alt'> | null {
    const count = specs.length
    if (count === 0 || count > MAX_VARIANTS) issues.push({ path: 'variants', code: 'count' })
    if (!Number.isSafeInteger(input.height) || input.height < 1) {
      issues.push({ path: 'height', code: 'range' })
    }
    const seen = new Set<number>()
    const variants: MediaVariant[] = []
    for (const v of specs) {
      const path = `variant_${v.width}`
      if (
        !Number.isInteger(v.width) ||
        v.width < MIN_VARIANT_WIDTH ||
        v.width > MAX_VARIANT_WIDTH
      ) {
        issues.push({ path, code: 'range' })
        continue
      }
      if (seen.has(v.width)) {
        issues.push({ path, code: 'duplicate' })
        continue
      }
      seen.add(v.width)
      const ext = v.type === null ? null : extensionFor(v.type)
      if (v.type === null || ext === null) {
        issues.push({ path, code: 'type' })
        continue
      }
      const key = `media/${id}/w${v.width}.${ext}`
      const height = Math.max(1, Math.round((input.height * v.width) / input.width))
      variants.push({ width: v.width, height, key, size: v.size, mime: v.type })
    }
    const largest = Math.max(...specs.map((v) => v.width))
    if (input.width !== largest) issues.push({ path: 'width', code: 'mismatch' })
    variants.sort((a, b) => a.width - b.width)
    const top = variants[variants.length - 1]
    if (top === undefined) return null
    return {
      kind: 'image',
      mime: top.mime,
      filename: cleanFilename(input.filename) || fileOf(id, top.key),
      size: top.size,
      width: top.width,
      height: top.height,
      variants,
      fileKey: null,
    }
  }

  /** A file from its bytes: the sniffed type, else the declared one when it is accepted. */
  private prepareFile(id: string, input: FileUpload, issues: Issue[]): Prepared | null {
    if (input.bytes.byteLength === 0) {
      issues.push({ path: 'file', code: 'required' })
      return null
    }
    const sniffed = sniffType(input.bytes)
    const declared = bareType(input.declaredType)
    const { fileTypes } = this.config.media
    let mime: string | null = null
    if (sniffed === null) mime = fileTypes.includes(declared) ? declared : null
    else if (sniffed !== MARKUP && fileTypes.includes(sniffed)) mime = sniffed
    if (mime === null) {
      issues.push({ path: 'file', code: 'type' })
      return null
    }
    // The key and the download name carry the same validated extension: the sniffed type's,
    // else the declared type's when known (else the original, unless it runs or renders).
    const ext = sniffed === null ? declaredExtension(mime) : extensionFor(sniffed)
    const record = this.fileRecord(id, input.filename, input.bytes.byteLength, mime, ext)
    const key = record.fileKey as string
    return {
      record,
      objects: [
        {
          key,
          bytes: input.bytes,
          httpMetadata: {
            contentType: mime,
            cacheControl: MEDIA_CACHE_CONTROL,
            contentDisposition: contentDisposition(record.filename, fileOf(id, key)),
          },
        },
      ],
    }
  }

  /**
   * A declared file. Its stored name takes the extension of the declared type when that type
   * is accepted; the bytes must then match it (`accepts`).
   */
  private declaredFile(
    id: string,
    input: FileDeclaration,
    issues: Issue[],
  ): Omit<Draft, 'alt'> | null {
    if (!Number.isSafeInteger(input.size) || input.size < 1) {
      issues.push({ path: 'file', code: 'required' })
      return null
    }
    const declared = bareType(input.type)
    const mime = this.config.media.fileTypes.includes(declared) ? declared : ''
    return this.fileRecord(
      id,
      input.filename,
      input.size,
      mime,
      mime === '' ? null : storedExtension(mime),
    )
  }

  /** The record of a file (without alt), stored as `media/<id>/<safe file name>`. */
  private fileRecord(
    id: string,
    name: string,
    size: number,
    mime: string,
    ext: string | null,
  ): Omit<Draft, 'alt'> {
    const filename = cleanFilename(name)
    const file = safeFilename(filename, ext)
    return {
      kind: 'file',
      mime,
      filename: filename || file,
      size,
      width: null,
      height: null,
      variants: [],
      fileKey: `media/${id}/${file}`,
    }
  }
}
