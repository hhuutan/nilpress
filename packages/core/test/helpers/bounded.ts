import type { EndpointClassId } from '../../src/system/contract'

/** A request whose rows are measured against the cap of its class, or without one. */
export interface RowsRequest {
  cls: EndpointClassId
  path: string
  /** Signed in as the owner. */
  auth?: true
  /** On the site with projects falling back to the default locale. */
  fallback?: true
}

const LIST = '/api/v1/collections/projects'

/** The entries and cursors of a seeded site the requests name. */
export interface RowsSite {
  /** 100 ids (the most a list may name), the drafted ones included. */
  ids: string[]
  /** A live entry without a draft. */
  live: string
  /** A live entry with a draft over it. */
  drafted: string
  /** Cursors (`next`) in the middle of the live list, by sort. */
  cursors: Record<'-created_at' | '-published_at', string>
}

const read = (cls: EndpointClassId, paths: string[]): RowsRequest[] =>
  paths.map((path) => ({ cls, path, ...(cls === 'api.read' ? {} : { auth: true as const }) }))

/**
 * The requests of api.read, admin.read and admin.dashboard that read a bounded number of rows,
 * however many entries the site has: the ones their `rowsReadMax` caps. `en` is a locale every
 * entry has.
 */
export function boundedRequests({ ids, live, drafted, cursors }: RowsSite): RowsRequest[] {
  const list = ids.join(',')
  const after = cursors['-created_at']
  const wide = `${LIST}?limit=100`
  const admin = `${LIST}?locale=*&limit=100`
  return [
    ...read('api.read', [
      LIST,
      wide,
      `${wide}&sort=created_at`,
      `${wide}&sort=published_at`,
      `${wide}&sort=-published_at`,
      // The widest page at the deepest offset an anonymous request may ask for.
      `${wide}&offset=500`,
      `${wide}&offset=500&sort=created_at`,
      `${wide}&offset=500&sort=published_at`,
      `${wide}&offset=500&sort=-published_at`,
      `${wide}&after=${after}`,
      `${wide}&after=${cursors['-published_at']}&sort=-published_at`,
      // The single filters: few entries pass the first, most the second, none the third.
      ...['true', 'false', 'null'].flatMap((value) => [
        `${wide}&where[featured]=${value}`,
        `${wide}&where[featured]=${value}&offset=500`,
        `${wide}&where[featured]=${value}&after=${after}`,
      ]),
      `${LIST}?ids=${list}`,
      `${LIST}?ids=${list}&locale=vi`,
      `${LIST}?ids=${list}&limit=20`,
      `${LIST}?ids=${list}&where[featured]=false`,
      `${LIST}/${live}`,
      `${LIST}/${drafted}`,
      // A search, for a word of a tenth of the entries and for a word of every entry.
      ...['oak', 'project'].flatMap((q) => [
        `${LIST}?q=${q}`,
        `${wide}&q=${q}&offset=500`,
        `${wide}&q=${q}&sort=created_at`,
        `${wide}&q=${q}&after=${after}`,
      ]),
    ]),
    // Entries without the requested locale are checked for the default one.
    ...read('api.read', [
      `${wide}&offset=500&locale=vi`,
      ...['project', 'an'].flatMap((q) => [
        `${wide}&locale=vi&q=${q}`,
        `${wide}&locale=vi&q=${q}&after=${after}`,
      ]),
    ]).map((r) => ({ ...r, fallback: true as const })),
    ...read('admin.read', [
      ...['', '&sort=-created_at'].flatMap((sort) => [
        `${admin}${sort}`,
        `${admin}&status=unpublished${sort}`,
        `${admin}&status=published${sort}`,
        `${admin}&review=requested${sort}`,
        `${admin}&hasLocale=en${sort}`,
      ]),
      `${LIST}?locale=*&ids=${list}`,
      `${LIST}?locale=*&ids=${list}&where[featured]=false`,
      `${LIST}?ids=${list}`,
      `${LIST}?ids=${list}&version=draft`,
      `${LIST}?ids=${list}&version=draft&where[featured]=false`,
      // The list in one locale without its total, which counts every entry.
      `${wide}&count=false`,
      `${wide}&count=false&after=${after}`,
      `${wide}&count=false&version=draft`,
      `${wide}&count=false&version=draft&sort=-updated_at`,
      `${LIST}/counts`,
      '/api/v1/reviews',
      `${LIST}/${live}`,
      `${LIST}/${drafted}`,
      `${LIST}/${live}?locale=en&version=draft`,
      `${LIST}/${drafted}?locale=en&version=draft`,
      `${LIST}/${drafted}/preview-url`,
    ]),
    ...read('admin.dashboard', ['/api/v1/admin/dashboard']),
  ]
}

/**
 * The requests that read in proportion to the site, or to the entries that match: no cap holds
 * them, so they are measured and printed.
 */
export function openRequests({ cursors }: RowsSite): RowsRequest[] {
  const wide = `${LIST}?limit=100`
  const admin = `${LIST}?locale=*&limit=100`
  return [
    ...read('admin.read', [
      `${admin}&q=oak`,
      `${admin}&q=project`,
      // Totals of the list in one locale, and deep offsets.
      `${LIST}?limit=20&version=draft`,
      wide,
      `${wide}&version=draft`,
      `${wide}&after=${cursors['-created_at']}`,
      `${wide}&offset=980`,
      `${wide}&version=draft&offset=980`,
      `${admin}&offset=980`,
      // Filters of the admin list that few entries pass, or whose total is counted.
      `${admin}&missingLocale=en`,
      `${admin}&where[featured]=true`,
      `${admin}&where[featured]=false`,
      `${admin}&status=published&hasLocale=en`,
    ]),
  ]
}

/** What `requests` read, one line each: `rows`, the class and the path (long id lists cut). */
export const rowsReport = (measured: (RowsRequest & { rows: number })[]): string =>
  measured
    .map((m) => {
      const path = m.path.replace(/ids=[^&]{60,}/, 'ids=<100>').replace(/after=[^&]+/, 'after=<c>')
      return `${String(m.rows).padStart(7)}  ${m.cls.padEnd(15)}  ${path}${m.fallback === true ? ' (falls back)' : ''}`
    })
    .join('\n')
