import { b64urlDecode, b64urlEncode } from '../auth/encoding'
import { FIELD_NAME_RE } from './resolve'
import { RepoError } from './types'

/**
 * Where a list page ends: the sort it was read in, and the sort key and the id of its last
 * entry. The next page (`ListQuery.after`) starts with the entry that follows them in that sort.
 * `key` is left out of a cursor that would be too long with it (`encodeCursor`): the list then
 * reads the key of entry `id` itself.
 */
export interface Cursor {
  sort: string
  key?: string | number | null
  id: string
}

/** The longest cursor `decodeCursor` reads. */
export const MAX_CURSOR_LENGTH = 512
const MAX_CURSOR_ID_LENGTH = 64

const malformed = () => new RepoError('bad_request', 'Malformed cursor')

const encoded = (value: Record<string, unknown>) =>
  b64urlEncode(new TextEncoder().encode(JSON.stringify(value)))

/**
 * `cursor` as a string for a URL: the base64url of `{ v: 1, s, k, i }` as JSON. When that is
 * longer than `MAX_CURSOR_LENGTH` (a long text key), or the cursor has no key, it is
 * `{ v: 1, s, i }`, without the key, so that `decodeCursor` accepts every cursor a list gives.
 */
export function encodeCursor(cursor: Cursor): string {
  const keyless = encoded({ v: 1, s: cursor.sort, i: cursor.id })
  if (cursor.key === undefined) return keyless
  const keyed = encoded({ v: 1, s: cursor.sort, k: cursor.key, i: cursor.id })
  return keyed.length <= MAX_CURSOR_LENGTH ? keyed : keyless
}

/**
 * The cursor `raw` encodes (`encodeCursor`). Throws `bad_request` ("Malformed cursor") for a
 * string that is longer than `MAX_CURSOR_LENGTH` or does not decode, a version other than 1, a
 * sort that is not a field name (with `-` for descending), a key that is given but is not a
 * string, a finite number or null, or an id that is not a string of 1 to 64 characters. It
 * does not check that the sort is one the list allows: the list compares it with its own.
 */
export function decodeCursor(raw: string): Cursor {
  if (raw.length > MAX_CURSOR_LENGTH) throw malformed()
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b64urlDecode(raw)))
  } catch {
    throw malformed()
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw malformed()
  const { v, s, k, i } = value as Record<string, unknown>
  if (v !== 1) throw malformed()
  if (typeof s !== 'string' || !FIELD_NAME_RE.test(s.startsWith('-') ? s.slice(1) : s)) {
    throw malformed()
  }
  if (typeof i !== 'string' || i.length === 0 || i.length > MAX_CURSOR_ID_LENGTH) throw malformed()
  if (!Object.hasOwn(value, 'k')) return { sort: s, id: i }
  if (k === null || typeof k === 'string' || (typeof k === 'number' && Number.isFinite(k))) {
    return { sort: s, key: k, id: i }
  }
  throw malformed()
}
