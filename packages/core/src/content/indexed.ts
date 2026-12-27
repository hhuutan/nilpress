import type { ResolvedCollection } from './resolve'
import type { ListQuery } from './types'

/**
 * The deepest `offset` an anonymous API list may ask for.
 *
 * Review note (2026-12-05): set by the rule `floor(F / (k × s) / 100) × 100`, the deepest offset
 * at which skipping entries costs no more rows than the first page itself, from a measurement
 * at 10,000 entries on local D1 with the page read through an index of its sort column and the
 * id: F = 1,599 rows for the first page of 100 entries, k = 3 statements of the read that each
 * select the page (the entries, their locale rows and their relation rows) and s = 1 row read
 * per skipped entry in each of them. 1,599 / 3 / 1 = 533, rounded down to 500.
 */
export const ANONYMOUS_MAX_OFFSET = 500

/** The order of a list without a `sort`: newest first. */
export const DEFAULT_SORT = '-created_at'

/** The sorts of a list that an index of every collection reads in order. */
export const INDEXED_SORTS = ['-created_at', 'created_at', '-published_at', 'published_at'] as const

/** Why a list may read rows in proportion to the size of its collection. */
export type ScanReason =
  | { kind: 'filter'; field: string }
  | { kind: 'sort'; sort: string }
  | { kind: 'combination' }
  | { kind: 'count' }
  | { kind: 'offset'; max: number }
  /** A search with something that keeps it from reading its matches newest (or oldest) first. */
  | { kind: 'search'; with: 'filter' | 'sort' | 'ids' }

/**
 * The reasons the list `q` of `col` may read rows in proportion to the size of the collection,
 * not of its page; none when it reads through an index. A list of `ids` is bounded by them, so
 * only counting it is checked. A filterable field's index is `(field, created_at, id)`: it
 * serves one filter, in the default order. A search reads its page in the order of the search
 * index, which is by creation date: with a filter, another sort or `ids` it reads every match.
 */
export function scanReasons(
  col: ResolvedCollection,
  q: Pick<ListQuery, 'where' | 'sort' | 'offset' | 'count' | 'ids' | 'q'>,
): ScanReason[] {
  const reasons: ScanReason[] = []
  if (q.ids === undefined) {
    const filters = Object.keys(q.where ?? {})
    const sort = q.sort ?? DEFAULT_SORT
    for (const field of filters) {
      if (!col.filterableFields.includes(field)) reasons.push({ kind: 'filter', field })
    }
    if (filters.length > 1) reasons.push({ kind: 'combination' })
    if (!(INDEXED_SORTS as readonly string[]).includes(sort)) reasons.push({ kind: 'sort', sort })
    if (filters.length === 1 && sort !== DEFAULT_SORT) reasons.push({ kind: 'combination' })
  }
  if (q.q !== undefined) {
    if (q.ids !== undefined) reasons.push({ kind: 'search', with: 'ids' })
    else {
      if (Object.keys(q.where ?? {}).length > 0) reasons.push({ kind: 'search', with: 'filter' })
      const by = (q.sort ?? DEFAULT_SORT).replace(/^-/, '')
      if (by !== 'created_at') reasons.push({ kind: 'search', with: 'sort' })
    }
  }
  if (q.count === true) reasons.push({ kind: 'count' })
  if (q.ids === undefined && (q.offset ?? 0) > ANONYMOUS_MAX_OFFSET) {
    reasons.push({ kind: 'offset', max: ANONYMOUS_MAX_OFFSET })
  }
  return reasons
}
