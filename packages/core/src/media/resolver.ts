import type { ResolvedCollection, ResolvedConfig } from '../content/resolve'
import { isGeneratedRichText, type Row } from '../content/rows'
import type { EntryView } from '../content/types'
import type { FieldDef } from '../fields/types'
import type { MediaRef } from '../site/theme'
import { expandMediaInHtml } from './html'
import { type MediaRecord, mediaRecordOf, mediaRecords, recordUrl, toMediaRef } from './store'
import { collectMediaIds } from './usage'

/** A `file` field value as themes and API views receive it. */
export interface MediaFile {
  url: string
  filename: string
  size: number
  mime: string
}

const ID_RE = /^[0-9a-z]{12}$/

const toMediaFile = (rec: MediaRecord, config: ResolvedConfig): MediaFile => ({
  url: recordUrl(rec, config),
  filename: rec.filename,
  size: rec.size,
  mime: rec.mime,
})

/**
 * Looks media ids up for one render (or one API response), remembering what it found: each
 * call reads only the ids not asked for before, in one query. Images become `MediaRef`s with
 * the alt text of `locale`; any item can be read as a `MediaFile`.
 */
export class MediaResolver {
  private readonly images = new Map<string, MediaRef>()
  private readonly files = new Map<string, MediaFile>()
  /** id → the lookup that reads (or read) it; concurrent calls share it. */
  private readonly lookups = new Map<string, Promise<void>>()
  /** Every image resolved so far, by id. */
  readonly refs: ReadonlyMap<string, MediaRef> = this.images

  constructor(
    private readonly db: D1Database,
    private readonly config: ResolvedConfig,
    private readonly locale: string,
  ) {}

  /** Look up the ids not looked up before; resolves once every id of `ids` is known. */
  async resolve(ids: string[]): Promise<void> {
    const waits = new Set<Promise<void>>()
    const fresh: string[] = []
    for (const id of new Set(ids)) {
      const known = this.lookups.get(id)
      if (known !== undefined) waits.add(known)
      else if (ID_RE.test(id)) fresh.push(id)
    }
    if (fresh.length > 0) {
      const lookup = this.load(fresh)
      for (const id of fresh) this.lookups.set(id, lookup)
      waits.add(lookup)
    }
    await Promise.all(waits)
  }

  /**
   * The statements that look `ids` up for `seed`, to run in another read's batch: rows shaped
   * as `MediaUsage` rows, one per valid id (`np_media` columns null when the item is gone).
   * None when no id is a valid media id.
   */
  static statements(db: D1Database, ids: Iterable<string>): D1PreparedStatement[] {
    const valid = [...new Set(ids)].filter((id) => ID_RE.test(id))
    if (valid.length === 0) return []
    return [
      db
        .prepare(
          'SELECT j.value AS media_id, md.* FROM json_each(?) j ' +
            'LEFT JOIN np_media md ON md.id = j.value',
        )
        .bind(JSON.stringify(valid)),
    ]
  }

  /**
   * Take the media an earlier read found (`MediaUsage` rows: the used id as `media_id`, the
   * item's columns or nulls when it is gone) as looked up, so `resolve` reads only the ids they
   * miss.
   */
  seed(rows: Row[]): void {
    const done = Promise.resolve()
    for (const row of rows) {
      const id = String(row.media_id)
      if (this.lookups.has(id)) continue
      this.lookups.set(id, done)
      if (row.id !== null && row.id !== undefined)
        this.add(mediaRecordOf(row as Parameters<typeof mediaRecordOf>[0]))
    }
  }

  /** The item `id` as a file, when it has been resolved. */
  file(id: string): MediaFile | null {
    return this.files.get(id) ?? null
  }

  private async load(ids: string[]): Promise<void> {
    for (const rec of await mediaRecords(this.db, ids)) this.add(rec)
  }

  private add(rec: MediaRecord): void {
    this.files.set(rec.id, toMediaFile(rec, this.config))
    if (rec.kind === 'image') this.images.set(rec.id, toMediaRef(rec, this.locale, this.config))
  }
}

/** How rich-text values are passed on: as they are (pages) or with their images expanded. */
type RichTextMode = 'keep' | 'expand'

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * A shallow copy of `values` with media resolved: `image` → `MediaRef | null`, `images` →
 * `MediaRef[]` (unknown ids left out), `file` → `MediaFile | null`, at any group depth (groups
 * are copied). richText values stay the same objects (`keep`, so `isGeneratedRichText` still
 * holds) or become `{ doc, html }` with their image placeholders expanded (`expand`).
 */
function resolveFields(
  fields: Record<string, FieldDef>,
  values: Record<string, unknown>,
  resolver: MediaResolver,
  richText: RichTextMode,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...values }
  for (const [name, def] of Object.entries(fields)) {
    if (!Object.hasOwn(values, name)) continue
    const value = values[name]
    switch (def.kind) {
      case 'image':
        out[name] = typeof value === 'string' ? (resolver.refs.get(value) ?? null) : null
        break
      case 'images':
        out[name] = Array.isArray(value)
          ? value.flatMap((id) => (typeof id === 'string' ? (resolver.refs.get(id) ?? []) : []))
          : []
        break
      case 'file':
        out[name] = typeof value === 'string' ? resolver.file(value) : null
        break
      case 'group':
        out[name] = isObject(value) ? resolveFields(def.fields, value, resolver, richText) : value
        break
      case 'richText':
        if (richText === 'expand' && isGeneratedRichText(value)) {
          out[name] = { doc: value.doc, html: expandMediaInHtml(value.html, resolver.refs) }
        }
        break
      default:
        break
    }
  }
  return out
}

/**
 * The views with their media resolved (one lookup for all of them): `fields` copied as
 * `resolveFields` describes. The ids in rich-text documents are resolved too, into the same map.
 */
export async function resolveViewMedia(
  col: ResolvedCollection,
  views: EntryView[],
  resolver: MediaResolver,
  richText: RichTextMode,
): Promise<EntryView[]> {
  const ids = new Set<string>()
  for (const view of views) collectMediaIds(col.fields, view.fields, ids)
  await resolver.resolve([...ids])
  return views.map((view) => ({
    ...view,
    fields: resolveFields(col.fields, view.fields, resolver, richText),
  }))
}
