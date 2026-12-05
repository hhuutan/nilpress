import { richTextToPlainText } from '../richtext/render'
import type { RichTextDoc } from '../richtext/types'
import { foldQuery, foldText } from '../util/text'
import type { ResolvedCollection } from './resolve'
import type { EntryDocument } from './types'

function searchText(value: unknown): string {
  if (typeof value === 'string') return foldText(value)
  if (typeof value === 'object' && value !== null && 'doc' in value) {
    return foldText(richTextToPlainText((value as { doc: RichTextDoc }).doc))
  }
  return ''
}

/**
 * FTS rows for version `v` of an entry: one per locale, with the `v` column and every searchable
 * field folded (rich text as plain text). Shared searchable fields are repeated in every locale.
 * `doc` must be the document as seen by version `v` (live-only for `'live'`).
 */
export function ftsRowsFor(
  col: ResolvedCollection,
  doc: EntryDocument,
  v: 'live' | 'draft',
  locales: string[],
): { locale: string; values: Record<string, string> }[] {
  return locales.map((locale) => {
    const values: Record<string, string> = { v }
    for (const field of col.searchableFields) {
      const localized = col.localizedFields.includes(field)
      values[field] = searchText(localized ? doc.locales[locale]?.[field] : doc.data[field])
    }
    return { locale, values }
  })
}

const MAX_QUERY_TOKENS = 8

/**
 * An FTS5 MATCH expression for a user query: folded tokens (at most 8), each a quoted prefix
 * term, all required. Control characters are dropped (FTS5 cannot parse a U+0000). `null` when
 * the query has no tokens.
 */
export function ftsQuery(q: string): string | null {
  const tokens = foldQuery(q)
    .split(' ')
    .map((t) => t.replace(/"/g, ''))
    .filter((t) => t !== '')
    .slice(0, MAX_QUERY_TOKENS)
  return tokens.length === 0 ? null : tokens.map((t) => `"${t}"*`).join(' ')
}

/**
 * The FTS5 rowid of one entry's row for a locale and version. FTS5 cannot index the id of an
 * `UNINDEXED` column, so deleting `WHERE entry_id = ?` reads the whole table; a row addressed
 * by rowid costs one lookup however many entries there are. The rowid is a 53-bit hash of the
 * triple (cyrb53), so it is stable, needs no lookup table, and fits a JS number; writes use
 * `INSERT OR REPLACE`, so the (astronomically rare) collision costs one search row, never a save.
 */
export function ftsRowId(entryId: string, locale: string, v: 'live' | 'draft'): number {
  const key = `${entryId}\u0000${locale}\u0000${v}`
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return 4294967296 * (2097151 & h2) + (h1 >>> 0) + 1
}

/** The rowids an entry's rows can have: every configured locale, in `versions`. */
export function ftsRowIds(
  entryId: string,
  locales: string[],
  versions: ('live' | 'draft')[] = ['live', 'draft'],
): number[] {
  return versions.flatMap((v) => locales.map((locale) => ftsRowId(entryId, locale, v)))
}
