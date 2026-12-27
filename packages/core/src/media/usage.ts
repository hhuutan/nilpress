import type { ResolvedCollection, ResolvedConfig } from '../content/resolve'
import { isGeneratedRichText } from '../content/rows'
import type { ContentEvent, EntryDocument } from '../content/types'
import type { FieldDef } from '../fields/types'
import type { Block } from '../richtext/types'
import { placeholderMediaIds } from './html'

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** The media ids of the image nodes of a rich-text document, added to `out`. */
function richTextIds(blocks: unknown, out: Set<string>): void {
  if (!Array.isArray(blocks)) return
  for (const b of blocks as Block[]) {
    if (b.type === 'image') out.add(b.mediaId)
    else if (b.type === 'blockquote') richTextIds(b.content, out)
    else if (b.type === 'list') for (const item of b.items) richTextIds(item, out)
  }
}

/**
 * Add to `out` the media ids held by `values` (field name → value, as stored or decoded):
 * `image`, `images` and `file` values at any group depth, and the image nodes of `richText`
 * values (`{ doc }`), which config resolution allows at the top level only. A richText value
 * read from D1 gives the ids of its stored HTML's placeholders, so its doc is not parsed.
 */
export function collectMediaIds(
  fields: Record<string, FieldDef>,
  values: Record<string, unknown>,
  out: Set<string>,
): void {
  for (const [name, def] of Object.entries(fields)) {
    if (!Object.hasOwn(values, name)) continue
    const value = values[name]
    switch (def.kind) {
      case 'image':
      case 'file':
        if (typeof value === 'string') out.add(value)
        break
      case 'images':
        if (Array.isArray(value)) {
          for (const id of value) if (typeof id === 'string') out.add(id)
        }
        break
      case 'group':
        if (isObject(value)) collectMediaIds(def.fields, value, out)
        break
      case 'richText':
        if (isGeneratedRichText(value) && value.html !== '') placeholderMediaIds(value.html, out)
        else if (isObject(value) && isObject(value.doc)) richTextIds(value.doc.content, out)
        break
      default:
        break
    }
  }
}

/** Every media id an entry document uses, shared and localized, sorted. */
export function extractMediaIds(col: ResolvedCollection, doc: EntryDocument | null): string[] {
  if (doc === null) return []
  const out = new Set<string>()
  collectMediaIds(col.fields, doc.data, out)
  for (const scope of Object.values(doc.locales)) collectMediaIds(col.fields, scope, out)
  return [...out].sort()
}

const DELETE_ALL = 'DELETE FROM np_media_usage WHERE collection = ? AND entry_id = ?'
const DELETE_OTHERS = `${DELETE_ALL} AND media_id NOT IN (SELECT value FROM json_each(?))`
const INSERT =
  'INSERT OR IGNORE INTO np_media_usage (media_id, collection, entry_id) ' +
  'SELECT value, ?, ? FROM json_each(?)'

/**
 * The statements that make `np_media_usage` hold exactly the media an entry uses after a
 * write: those of its live version and of its draft. Rows that stay are left alone (same
 * rowid). After a delete, every row of the entry goes. Run in the write's own batch, so the
 * usage rows commit or fail with the content.
 */
export function usageStatements(
  db: D1Database,
  config: ResolvedConfig,
  event: ContentEvent,
  live: EntryDocument | null,
  draft: EntryDocument | null,
): D1PreparedStatement[] {
  const { collection, id } = event
  const col = config.collections.get(collection)
  if (event.type === 'entry.afterDelete' || col === undefined) {
    return [db.prepare(DELETE_ALL).bind(collection, id)]
  }
  const ids = JSON.stringify([
    // One object without a draft.
    ...new Set([
      ...extractMediaIds(col, live),
      ...(draft === live ? [] : extractMediaIds(col, draft)),
    ]),
  ])
  return [
    db.prepare(DELETE_OTHERS).bind(collection, id, ids),
    db.prepare(INSERT).bind(collection, id, ids),
  ]
}

/** The cache tag of the Worker's cached responses of one media item's objects. */
export function mediaCacheTag(config: ResolvedConfig, id: string): string {
  return `${new URL(config.site.origin).hostname}:m:${id}`
}

/**
 * The cache tags of the pages that show media item `id`, from `np_media_usage`: the entry and
 * collection tags of each collection entry using it, the tag of each singleton using it.
 */
export async function mediaPurgeTags(
  db: D1Database,
  config: ResolvedConfig,
  id: string,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      'SELECT DISTINCT collection, entry_id FROM np_media_usage WHERE media_id = ? ' +
        'ORDER BY collection, entry_id',
    )
    .bind(id)
    .all<{ collection: string; entry_id: string }>()
  const host = new URL(config.site.origin).hostname
  const tags = new Set<string>()
  for (const { collection, entry_id: entryId } of results) {
    const col = config.collections.get(collection)
    if (col === undefined) continue
    if (col.singleton) {
      tags.add(`${host}:s:${collection}`)
    } else {
      tags.add(`${host}:e:${collection}:${entryId}`)
      tags.add(`${host}:c:${collection}`)
    }
  }
  return [...tags]
}
