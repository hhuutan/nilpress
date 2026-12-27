import { describe, expect, it } from 'vitest'
import { b64urlEncode } from '../src/auth/encoding'
import { type Cursor, decodeCursor, encodeCursor, MAX_CURSOR_LENGTH } from '../src/content/cursor'
import { RepoError } from '../src/content/types'

/** Sort names up to the longest a field name allows (63 characters), either direction. */
const sorts = ['-created_at', 'created_at', 'category', `-${'a'.repeat(63)}`, 'b'.repeat(63)]
/** Keys of every kind, from short to far past what fits in a cursor, ASCII and multi-byte. */
const keys: (string | number | null)[] = [
  null,
  0,
  -1.5,
  2 ** 53,
  '',
  '2026-11-27T00:00:01.000Z',
  ...[100, 300, 330, 340, 400, 2_000].map((n) => 'x'.repeat(n)),
  ...[50, 100, 112, 120, 600].map((n) => 'ể'.repeat(n)),
  ...[50, 90, 100, 500].map((n) => '😀'.repeat(n)),
  `"quoted\\ and\n${'é'.repeat(200)}`,
]
const ids = ['k3v9x2m1p0qa', 'z'.repeat(64)]
const utf8 = (s: string) => new TextEncoder().encode(s)

describe('cursors', () => {
  it('every cursor encodeCursor emits is one decodeCursor accepts', () => {
    for (const sort of sorts) {
      for (const key of keys) {
        for (const id of ids) {
          const raw = encodeCursor({ sort, key, id })
          const label = `${sort} ${JSON.stringify(key).slice(0, 40)} ${id}`
          expect(raw.length, label).toBeLessThanOrEqual(MAX_CURSOR_LENGTH)
          const decoded = decodeCursor(raw)
          expect(decoded.sort, label).toBe(sort)
          expect(decoded.id, label).toBe(id)
          // The key comes back as it was, or is left out when it does not fit.
          if (decoded.key !== undefined) expect(decoded.key, label).toBe(key)
          else expect(utf8(JSON.stringify(key)).length, label).toBeGreaterThan(200)
        }
      }
    }
  })

  it('keeps a key that fits, and leaves out one that does not', () => {
    const short: Cursor = { sort: 'title', key: 'x'.repeat(300), id: 'k3v9x2m1p0qa' }
    expect(decodeCursor(encodeCursor(short))).toEqual(short)
    const long = { ...short, key: 'x'.repeat(400) }
    const decoded = decodeCursor(encodeCursor(long))
    expect(decoded).toEqual({ sort: 'title', id: 'k3v9x2m1p0qa' })
    expect('key' in decoded).toBe(false)
    // A NULL key is a key: it is kept.
    expect(decodeCursor(encodeCursor({ ...short, key: null }))).toEqual({ ...short, key: null })
  })

  it('refuses malformed cursors', () => {
    const json = (v: unknown) => b64urlEncode(utf8(JSON.stringify(v)))
    const bad = [
      'abc',
      'a'.repeat(MAX_CURSOR_LENGTH + 1),
      json({ v: 2, s: 'created_at', k: null, i: 'a' }),
      json({ v: 1, s: 'Created', k: null, i: 'a' }),
      json({ v: 1, s: 'created_at', k: {}, i: 'a' }),
      json({ v: 1, s: 'created_at', k: null, i: '' }),
      json({ v: 1, s: 'created_at', k: null, i: 'a'.repeat(65) }),
      json([1]),
    ]
    for (const raw of bad) {
      expect(() => decodeCursor(raw), raw.slice(0, 40)).toThrow(
        new RepoError('bad_request', 'Malformed cursor'),
      )
    }
  })
})
