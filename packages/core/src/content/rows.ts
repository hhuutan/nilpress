import type { FieldDef } from '../fields/types'
import { richTextToHtml } from '../richtext/render'
import type { RichTextDoc } from '../richtext/types'
import { hasLocaleSortCopies, LOCALE_SORT_COPIES } from '../schema/model'
import type { PathRow } from '../site/paths'
import type { ResolvedCollection } from './resolve'
import type { EntryDocument, LocaleDates, LocaleStatus } from './types'

export type Row = Record<string, unknown>
export type DbValue = string | number | null

/** Every stored row of one entry, as read from (or about to be written to) D1. */
export interface EntryState {
  id: string
  liveMain: Row | null
  draftMain: Row | null
  liveLocales: Record<string, Row>
  draftLocales: Record<string, Row>
  liveRelations: Record<string, string[]>
  draftRelations: Record<string, string[]>
  /**
   * The entry's path index rows, read with the state by a write that changes live content (so
   * it can update them in its own batch); absent when not read. A new entry has none.
   */
  paths?: PathRow[]
}

export function emptyState(id: string): EntryState {
  return {
    id,
    liveMain: null,
    draftMain: null,
    liveLocales: {},
    draftLocales: {},
    liveRelations: {},
    draftRelations: {},
  }
}

/** The definitions of the named fields, in the given order. */
export function pickFields(
  fields: Record<string, FieldDef>,
  names: string[],
): Record<string, FieldDef> {
  return Object.fromEntries(names.map((n) => [n, fields[n] as FieldDef]))
}

/** The state without any draft rows (what the public sees). */
export function liveOnly(state: EntryState): EntryState {
  return { ...state, draftMain: null, draftLocales: {}, draftRelations: {} }
}

/**
 * The sort columns of the live main row `main` as its live locale rows copy them
 * (`LOCALE_SORT_COPIES`): every write of a live locale row sets them in the same batch. `null`
 * values without a main row.
 */
function localeSortCopies(main: Row | null): Record<string, DbValue> {
  const out: Record<string, DbValue> = {}
  for (const [column, copy] of Object.entries(LOCALE_SORT_COPIES)) {
    out[copy] = (main?.[column] ?? null) as DbValue
  }
  return out
}

/**
 * The copied sort columns of a live locale row of `col` (`localeSortCopies` of the live main row
 * `main`), or none when its live locale table has no copies.
 */
export function liveLocaleCopies(
  col: ResolvedCollection,
  main: Row | null,
): Record<string, DbValue> {
  return hasLocaleSortCopies(col) ? localeSortCopies(main) : {}
}

/** The copy columns, which only the live locale table has: left out of a row copied elsewhere. */
export const LOCALE_SORT_COPY_COLUMNS: readonly string[] = Object.values(LOCALE_SORT_COPIES)

/** Column/value pairs for one field. richText splits into `<f>` (doc JSON) and `<f>__html`. */
export function encodeField(name: string, def: FieldDef, value: unknown): [string, DbValue][] {
  const empty = value === undefined || value === null
  switch (def.kind) {
    case 'richText': {
      if (empty) {
        return [
          [name, null],
          [`${name}__html`, null],
        ]
      }
      const doc = (value as { doc: RichTextDoc }).doc
      return [
        [name, JSON.stringify(doc)],
        [`${name}__html`, richTextToHtml(doc)],
      ]
    }
    case 'boolean':
      return [[name, empty ? null : value ? 1 : 0]]
    case 'json':
    case 'group':
    case 'images':
      return [[name, empty ? null : JSON.stringify(value)]]
    default:
      return [[name, empty ? null : (value as string | number)]]
  }
}

/** richText values decoded from their columns: their `html` was generated from `doc` on save. */
const generatedRichText = new WeakSet<object>()

/**
 * Whether `value` is a richText value as decoded by the repo, whose `html` the system generated
 * (and so may be output unescaped). Copies and look-alike objects (e.g. json values) are not.
 */
export function isGeneratedRichText(value: unknown): value is { doc: RichTextDoc; html: string } {
  return typeof value === 'object' && value !== null && generatedRichText.has(value)
}

/** Missing, or not valid JSON (e.g. a column left over from a kind change); never throws. */
const NOT_JSON = Symbol('not json')

function parseStored(name: string, raw: unknown): unknown {
  try {
    return JSON.parse(raw as string)
  } catch {
    console.warn(`Field "${name}" holds invalid JSON; read as null`)
    return NOT_JSON
  }
}

/** A lazy richText `doc` not read yet. */
const NOT_PARSED = Symbol('not parsed')

/**
 * A richText value whose `doc` is parsed from `raw` on first read. A page renders the stored
 * `html` and never reads `doc`, which for a long body is the costliest part of a read. `doc` is
 * an own enumerable property (a getter), so copies and `JSON.stringify` still carry it; if
 * `raw` does not parse after all, it reads as `null` with a warning.
 */
function lazyRichText(name: string, raw: unknown, html: string): { doc: unknown; html: string } {
  let doc: unknown = NOT_PARSED
  const value = {} as { doc: unknown; html: string }
  Object.defineProperty(value, 'doc', {
    enumerable: true,
    configurable: true,
    get() {
      if (doc === NOT_PARSED) {
        const parsed = parseStored(name, raw)
        doc = parsed === NOT_JSON ? null : parsed
      }
      return doc
    },
    set(next: unknown) {
      doc = next
    },
  })
  value.html = html
  return value
}

/**
 * The value of one field from its stored row. A JSON-encoded value that does not parse reads as
 * `null` with a warning, so one bad row never turns a read into a 500.
 *
 * A richText value whose `html` column is set was written by a richText save, with the doc in
 * the same write: its `doc` is parsed only when read (`lazyRichText`). Without `html` (a column
 * left over from a kind change, say) the doc is parsed now, and the value is `null` if it does
 * not parse.
 */
export function decodeField(name: string, def: FieldDef, row: Row): unknown {
  const raw = row[name]
  if (raw === undefined || raw === null) return null
  switch (def.kind) {
    case 'richText': {
      const html = row[`${name}__html`]
      let value: { doc: unknown; html: string }
      if (typeof html === 'string') {
        value = lazyRichText(name, raw, html)
      } else {
        const doc = parseStored(name, raw)
        if (doc === NOT_JSON) return null
        value = { doc, html: '' }
      }
      generatedRichText.add(value)
      return value
    }
    case 'boolean':
      return Number(raw) !== 0
    case 'json':
    case 'group':
    case 'images': {
      const value = parseStored(name, raw)
      return value === NOT_JSON ? null : value
    }
    default:
      return raw
  }
}

export function encodeFields(
  col: ResolvedCollection,
  names: string[],
  values: Record<string, unknown>,
): Record<string, DbValue> {
  const out: Record<string, DbValue> = {}
  for (const name of names) {
    for (const [k, v] of encodeField(name, col.fields[name] as FieldDef, values[name])) {
      out[k] = v
    }
  }
  return out
}

export function decodeFields(
  col: ResolvedCollection,
  names: string[],
  row: Row,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const name of names) out[name] = decodeField(name, col.fields[name] as FieldDef, row)
  return out
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/**
 * The document of an entry that has no row yet (a singleton before its first save): no dates,
 * every shared field null (many-relations empty), no locales.
 */
export function emptyDocument(col: ResolvedCollection, id: string): EntryDocument {
  const data = decodeFields(col, col.sharedFields, {})
  for (const field of Object.keys(col.tables.relations)) data[field] = []
  return {
    id,
    collection: col.name,
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    publishedAt: null,
    data,
    locales: {},
    status: {},
    sharedChangedFields: [],
    sharedChanged: false,
    localeDates: {},
    lastPublish: null,
    reviewRequestedAt: null,
    reviewRequestedBy: null,
  }
}

/** The shared fields and many-relations, in field order. */
export function sharedFieldOrder(col: ResolvedCollection): string[] {
  return Object.keys(col.fields).filter(
    (name) => col.sharedFields.includes(name) || Object.hasOwn(col.tables.relations, name),
  )
}

const sameList = (a: string[] | undefined, b: string[] | undefined): boolean => {
  const x = a ?? []
  const y = b ?? []
  return x.length === y.length && x.every((v, i) => v === y[i])
}

/** The shared fields whose stored draft value differs from the live one (see EntryDocument). */
function changedSharedFields(col: ResolvedCollection, state: EntryState): string[] {
  const { draftMain, liveMain } = state
  if (draftMain === null || liveMain === null) return []
  return sharedFieldOrder(col).filter((name) =>
    Object.hasOwn(col.tables.relations, name)
      ? !sameList(state.draftRelations[name], state.liveRelations[name])
      : // A richText field's column holds its document; its HTML is derived from it.
        (draftMain[name] ?? null) !== (liveMain[name] ?? null),
  )
}

/** Build the document (draft overlaid on live). `null` when the entry has no main row. */
export function documentFromState(
  col: ResolvedCollection,
  state: EntryState,
  localeOrder: string[],
): EntryDocument | null {
  const main = state.draftMain ?? state.liveMain
  if (main === null) return null

  const data = decodeFields(col, col.sharedFields, main)
  const relations = state.draftMain !== null ? state.draftRelations : state.liveRelations
  for (const field of Object.keys(col.tables.relations)) data[field] = relations[field] ?? []

  const present = new Set([...Object.keys(state.liveLocales), ...Object.keys(state.draftLocales)])
  const ordered = [
    ...localeOrder.filter((l) => present.has(l)),
    ...[...present].filter((l) => !localeOrder.includes(l)).sort(),
  ]
  const locales: Record<string, Record<string, unknown>> = {}
  const status: Record<string, LocaleStatus> = {}
  const localeDates: Record<string, LocaleDates> = {}
  for (const locale of ordered) {
    const draft = state.draftLocales[locale]
    const live = state.liveLocales[locale]
    locales[locale] = decodeFields(col, col.localizedFields, (draft ?? live) as Row)
    status[locale] = draft === undefined ? 'published' : live === undefined ? 'draft' : 'changed'
    localeDates[locale] = {
      publishedAt: str(live?.published_at),
      draftUpdatedAt: str(draft?.updated_at),
    }
  }
  const sharedChangedFields = changedSharedFields(col, state)
  const live = state.liveMain

  return {
    id: state.id,
    collection: col.name,
    createdAt: str(main.created_at) ?? '',
    updatedAt: str(main.updated_at) ?? '',
    createdBy: str(main.created_by),
    updatedBy: str(main.updated_by),
    publishedAt: str(state.liveMain?.published_at),
    data,
    locales,
    status,
    sharedChangedFields,
    sharedChanged: sharedChangedFields.length > 0,
    localeDates,
    lastPublish:
      live === null ? null : { at: str(live.updated_at) ?? '', by: str(live.updated_by) },
    reviewRequestedAt: str(state.draftMain?.review_requested_at),
    reviewRequestedBy: str(state.draftMain?.review_requested_by),
  }
}
