import { type ScanReason, scanReasons } from '../content/indexed'
import { fallsBackToDefault } from '../content/repo-read'
import type { ResolvedCollection } from '../content/resolve'
import type { ListQuery } from '../content/types'
import { ApiError } from './errors'

function messageOf(reason: ScanReason): string {
  switch (reason.kind) {
    case 'filter':
      return `Anonymous requests can filter only on filterable fields, and "${reason.field}" is not one. Mark it filterable: true in nilpress.config.ts, then run nilpress migrate generate and apply the migration.`
    case 'sort':
      return `Anonymous requests can sort only by created_at or published_at (prefix - for newest first), and "${reason.sort}" is not one. Use an API token to sort by other fields.`
    case 'combination':
      return 'Anonymous requests can use one filter at most, and only with the default sort (-created_at).'
    case 'search':
      return `Anonymous requests cannot combine q with ${reason.with === 'filter' ? 'a filter' : reason.with === 'ids' ? 'ids' : 'a sort other than created_at (prefix - for newest first)'}: use an API token.`
    case 'count':
      return 'count=true is not available to anonymous requests: use hasNext and next, or an API token.'
    case 'offset':
      return `offset is at most ${reason.max} for anonymous requests: page further with after=<next>.`
  }
}

/**
 * Throws `bad_request` for a list an anonymous request may not ask for: one that may read rows
 * in proportion to the size of the collection (`scanReasons`). Each new query string is a miss
 * of the edge cache, so anyone could spend the site's daily D1 rows with such lists. Also for a
 * search with an offset in a locale that falls back to `defaultLocale`: its pages may end early
 * (`ListQuery.search`), so an offset would skip matches that no page has shown.
 */
export function checkAnonymousList(
  col: ResolvedCollection,
  query: ListQuery,
  defaultLocale: string,
): void {
  const [reason] = scanReasons(col, query)
  if (reason !== undefined) throw new ApiError('bad_request', messageOf(reason))
  if (query.q === undefined || (query.offset ?? 0) === 0) return
  if (query.locale !== defaultLocale && fallsBackToDefault(col)) {
    throw new ApiError(
      'bad_request',
      'A search in a language that falls back to the default one has no offset for anonymous requests: page further with after=<next>.',
    )
  }
}
