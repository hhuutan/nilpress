import { richTextToPlainText } from '../richtext/render'
import type { RichTextDoc } from '../richtext/types'
import { foldQuery, foldText } from '../util/text'
import type { ResolvedCollection } from './resolve'
import type { EntryState } from './rows'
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

/*
 * Rowids. A row of a search table is addressed by its rowid (FTS5 cannot index the entry's id), so
 * the rowid is worked out from the entry, never looked up; and FTS5 gives the matches of a word in
 * rowid order, so the rowid of a live row holds its language and then its `created_at`: the newest
 * matches of a word in a language are read first, and nothing after the page is read.
 *
 * A rowid is a signed 64-bit integer. From the lowest:
 *
 *   layer 0    [-2^63, 0)      language 19 bits, time 41 bits, id 3 bits
 *   old        [1, 2^53]       a hash (`oldRowId`), as versions before the date order wrote
 *   drafts     [2^59, 2^60)    a hash, 53 bits
 *   leftovers  [2^60, 2^61)    a hash, 53 bits
 *   layer 2    [2^61, 2^62)    language 5 bits, time 41 bits, id 15 bits
 *   layer 1    [2^62, 2^63)    language 5 bits, time 41 bits, id 16 bits
 *
 * `language` is a number of the language's code alone (`languageOf`), different for any two codes
 * in layer 0. In layers 1 and 2 it is that number modulo 31, so languages may share a range there
 * (`en` and `sv`, `pt` and `zh`, `es` and `pl`): rows are checked for their language, so results are
 * right, but a search in one also reads the other's matches among the rows of those layers. That
 * takes many entries on one instant, whose rows are there. `time`
 * is `created_at` in milliseconds since 1990 (up to 2059). `id` is the first bits of the entry's id
 * in the order ids sort, so rows of one instant keep the order of a list (`created_at`, then id).
 *
 * Entries may share an instant (an import), and then the few bits of `id` may be the same too. A
 * row takes the first of its places that is free: layer 0, 1, 2, then the leftovers. Reads look at
 * all of them. The leftovers are in no order, so a read takes every match among them: ones whose
 * three places are taken, or whose `created_at` is not an ISO time of those years. With ids as
 * `newId` makes them, 2,000 entries of one instant leave about one there for two languages, and
 * 10,000 about 40 a language. Ids that start alike (`import-0001`) give no such spread: all but
 * three of an instant are leftovers, found all the same but at a row a match.
 */

const LANGUAGE_SPAN = 1n << 44n
const TIME_BITS = 41n
const EPOCH = Date.UTC(1990, 0, 1)
const TIME_SPAN = 2 ** 41
const LEFTOVERS = 1n << 60n
const DRAFTS = 1n << 59n

/** The highest rowid of the versions before the date order; the lowest is 1. */
export const OLD_ROWID_MAX = 2 ** 53

/** A layer whose rows are in date order within a language (see above). */
interface Layer {
  /** The rowid of its first row in the language of number `n`. */
  start(n: number): bigint
  idBits: bigint
}

/** The ranges for languages in each of layers 1 and 2: a prime, and as many as 5 bits leave. */
const SLOTS = 31

const LAYERS: readonly Layer[] = [
  { start: (n) => BigInt(n) * LANGUAGE_SPAN - (1n << 63n), idBits: 3n },
  { start: (n) => (1n << 62n) + (BigInt(n % SLOTS) << 57n), idBits: 16n },
  { start: (n) => (1n << 61n) + (BigInt(n % SLOTS) << 56n), idBits: 15n },
]

/** The number of a language code (`aa` or `aa-BB`): under 2^19, and different for every code. */
function languageOf(locale: string): number {
  const at = (i: number, a: number) => locale.charCodeAt(i) - a
  const region = locale.length === 5 ? 1 + at(3, 65) * 26 + at(4, 65) : 0
  return (at(0, 97) * 26 + at(1, 97)) * 677 + region
}

const ID_CHARS = 4
const ID_SPAN = 36 ** ID_CHARS

/**
 * The start of an id as a number under `ID_SPAN` that never falls as ids grow in the order SQLite
 * sorts them. Its first characters count in base 36; a character that is no digit or lower-case
 * letter ends the number at the lowest or the highest value that keeps the order.
 */
function idRank(id: string): number {
  let rank = 0
  for (let i = 0; i < ID_CHARS; i++) {
    const c = i < id.length ? id.charCodeAt(i) : 0
    const left = 36 ** (ID_CHARS - i)
    if (c < 48) return rank * left
    if (c > 122) return (rank + 1) * left - 1
    if (c > 57 && c < 97) return (rank * 36 + 10) * (left / 36) - 1
    rank = rank * 36 + (c <= 57 ? c - 48 : c - 87)
  }
  return rank
}

/** `created_at` as the milliseconds of a rowid; `null` when a rowid cannot hold its order. */
function timeOf(createdAt: unknown): number | null {
  if (typeof createdAt !== 'string') return null
  const ms = Date.parse(createdAt)
  const time = ms - EPOCH
  if (!(time >= 0 && time < TIME_SPAN)) return null
  return new Date(ms).toISOString() === createdAt ? time : null
}

/** The rowid the versions before the date order gave a row (cyrb53): from 1 to `OLD_ROWID_MAX`. */
export function oldRowId(entryId: string, locale: string, v: 'live' | 'draft'): number {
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

/** Where an entry's rows stand from the start of their language, by layer: time and id bits. */
const offsetIn = (layer: Layer, time: number, rank: number): bigint =>
  (BigInt(time) << layer.idBits) + BigInt(Math.floor((rank * 2 ** Number(layer.idBits)) / ID_SPAN))

/** The first rowids of each language seen, by layer: a config names a few. */
const startsOf = new Map<string, bigint[]>()

function starts(locale: string): bigint[] {
  let known = startsOf.get(locale)
  if (known === undefined) {
    const n = languageOf(locale)
    known = LAYERS.map((layer) => layer.start(n))
    startsOf.set(locale, known)
  }
  return known
}

/** The rowids of one entry's row: the one of older versions, and its places (`ftsPlaces`). */
interface RowIds {
  old: number
  places: string[]
}

/**
 * What was worked out for the entry asked for last, by language and version: a write deletes the
 * rows of an entry and then inserts them.
 */
let last: {
  id: string
  createdAt: unknown
  offsets: bigint[]
  rows: Map<string, RowIds>
} | null = null

function rowIdsOf(id: string, locale: string, v: 'live' | 'draft', createdAt: unknown): RowIds {
  if (last === null || last.id !== id || last.createdAt !== createdAt) {
    const time = timeOf(createdAt)
    const offsets = time === null ? [] : LAYERS.map((layer) => offsetIn(layer, time, idRank(id)))
    last = { id, createdAt, offsets, rows: new Map() }
  }
  const key = v + locale
  let row = last.rows.get(key)
  if (row === undefined) {
    const old = oldRowId(id, locale, v)
    const places: string[] = []
    if (v === 'live') {
      const from = starts(locale)
      last.offsets.forEach((offset, i) => {
        places.push(String((from[i] as bigint) + offset))
      })
    }
    places.push(String((v === 'draft' ? DRAFTS : LEFTOVERS) + BigInt(old)))
    row = { old, places }
    last.rows.set(key, row)
  }
  return row
}

/**
 * The rowids an entry's row may take, in the order they are tried (see above), as decimal text: a
 * JS number, and so D1, cannot hold them. The last one is not in date order: a leftover, or the
 * one place of a draft row, since no read needs an order of drafts.
 */
export const ftsPlaces = (
  entryId: string,
  locale: string,
  v: 'live' | 'draft',
  createdAt: unknown,
): readonly string[] => rowIdsOf(entryId, locale, v, createdAt).places

/**
 * Every rowid the rows of the entry `state` (as it is stored) can have in `versions`, as decimal
 * text: its places in each language, for each `created_at` its rows hold (one, unless they were
 * edited by hand), and its old rowids. The languages are the `configured` ones and those the entry
 * has a row in, which the config may no longer name. Another entry's row may stand in one of these
 * places, so a delete also compares the entry's id.
 */
export function ftsRowIds(
  state: EntryState,
  configured: string[],
  versions: ('live' | 'draft')[] = ['live', 'draft'],
): string[] {
  const { id, liveMain, draftMain } = state
  // The live row's comes last: the rows inserted next are of that one.
  const createdAts = new Set([(draftMain ?? liveMain)?.created_at, liveMain?.created_at])
  if (liveMain === null) createdAts.delete(undefined)
  const rowed = [...Object.keys(state.liveLocales), ...Object.keys(state.draftLocales)]
  const locales = new Set([...configured, ...rowed])
  const ids: string[] = []
  for (const at of createdAts) {
    for (const locale of locales) {
      for (const v of versions) {
        const { old, places } = rowIdsOf(id, locale, v, at)
        ids.push(String(old), ...places)
      }
    }
  }
  return ids
}

/** Delete the rows of entry `id` among `rowIds` (`ftsRowIds`), while `when` holds. */
export function deleteFtsRows(
  db: D1Database,
  table: string,
  id: string,
  rowIds: string[],
  when?: { sql: string; params: (string | number | null)[] },
): D1PreparedStatement {
  return db
    .prepare(
      `DELETE FROM ${table} WHERE rowid IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) ` +
        `AND entry_id = ?${when === undefined ? '' : ` AND (${when.sql})`}`,
    )
    .bind(JSON.stringify(rowIds), id, ...(when?.params ?? []))
}

/** A range of rowids, both ends included, as decimal text. */
export interface RowIdRange {
  lo: string
  hi: string
}

/** The live rows that are in no order. */
export const LEFTOVER_ROWIDS: RowIdRange = {
  lo: String(LEFTOVERS),
  hi: String(2n * LEFTOVERS - 1n),
}

/** A range of rowids in date order: `start` is the first rowid of its language (`ftsTimeSql`). */
export interface OrderedRange extends RowIdRange {
  start: string
  idBits: number
}

/** SQL for the time that `rowid` holds (in milliseconds), with the `start` and `idBits` of its range. */
export const ftsTimeSql = (rowid: string, start: string, idBits: string): string =>
  `((${rowid} - ${start}) >> ${idBits}) + ${EPOCH}`

/** SQL for the `created_at` of that time: the text of the entry (`timeOf` takes no other form). */
export const ftsCreatedAtSql = (ms: string): string =>
  `strftime('%Y-%m-%dT%H:%M:%S', ${ms} / 1000, 'unixepoch') || printf('.%03dZ', ${ms} % 1000)`

/** The entry a page goes on from, towards older entries (`DESC`) or newer ones. */
interface From {
  createdAt: unknown
  id: string
  dir: 'ASC' | 'DESC'
}

/** How many of the times a rowid can hold (`timeOf`) sort before `text` as `created_at` does. */
function timesBefore(text: string): number {
  let low = 0
  let high = TIME_SPAN
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (new Date(EPOCH + mid).toISOString() < text) low = mid + 1
    else high = mid
  }
  return low
}

/**
 * The ranges that hold the live rows of a language in date order, one a layer. With `from`, only
 * those past that entry, and at most one before it: the row in the entry's own place, which may be
 * the entry's or that of another whose id starts alike. A `created_at` in another form than a rowid
 * holds is placed among those it can hold as text sorts. `null` when it is no text.
 */
export function ftsRanges(locale: string, from?: From): OrderedRange[] | null {
  const at = from?.createdAt
  if (from !== undefined && typeof at !== 'string') return null
  const time = timeOf(at)
  const before = typeof at === 'string' && time === null ? timesBefore(at) : 0
  const n = languageOf(locale)
  return LAYERS.map((layer) => {
    const start = layer.start(n)
    const range = {
      lo: String(start),
      hi: String(start + (1n << (TIME_BITS + layer.idBits)) - 1n),
      start: String(start),
      idBits: Number(layer.idBits),
    }
    if (from === undefined) return range
    const older = from.dir === 'DESC'
    const place =
      time === null
        ? start + (BigInt(before) << layer.idBits) - (older ? 1n : 0n)
        : start + offsetIn(layer, time, idRank(from.id))
    return older ? { ...range, hi: String(place) } : { ...range, lo: String(place) }
  })
}

/**
 * The ranges of the ordered layers that `ftsRanges` gives for none of `locales`: rows in other
 * languages. A language that shares its range with one of `locales` in layer 1 or 2 (`LAYERS`) has
 * no gap there, so a row of it is not told from theirs: only one that found its place in layer 0
 * taken.
 */
export function ftsGaps(locales: string[]): RowIdRange[] {
  const gaps: RowIdRange[] = []
  const numbers = locales.map(languageOf)
  LAYERS.forEach((layer, i) => {
    const span = 1n << (TIME_BITS + layer.idBits)
    const starts = [...new Set(numbers.map((n) => layer.start(n)))].sort((a, b) => (a < b ? -1 : 1))
    let lo = layer.start(0)
    const end = i === 0 ? 0n : lo + BigInt(SLOTS) * span
    for (const start of [...starts, end]) {
      if (start > lo) gaps.push({ lo: String(lo), hi: String(start - 1n) })
      lo = start + span
    }
  })
  return gaps
}
