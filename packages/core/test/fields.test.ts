import { describe, expect, it } from 'vitest'
import {
  boolean,
  date,
  datetime,
  file,
  group,
  image,
  images,
  json,
  number,
  relation,
  richText,
  select,
  slug,
  text,
  textarea,
} from '../src/fields/builders'
import { validateFields } from '../src/fields/validate'
import { newId } from '../src/util/id'

const f = {
  title: text({ required: true }),
  n: number({ integer: true, min: 0 }),
  kind: select(['a', 'b']),
  s: slug(),
  d: date(),
  at: datetime(),
  imgs: images({ max: 2 }),
  img: image(),
  doc: file(),
  rel: relation('categories'),
  many: relation('categories', { many: true }),
  meta: json(),
  flag: boolean(),
  body: textarea(),
  rt: richText(),
  addr: group({ street: text(), zip: text({ maxLength: 5 }) }),
}
const v = (values: Record<string, unknown>, enforceRequired = false) =>
  validateFields(f, values, { enforceRequired })

describe('validateFields', () => {
  it('requires fields only when enforced', () => {
    expect(v({}, true)).toContainEqual({ path: 'title', code: 'required' })
    expect(v({})).toEqual([])
    expect(v({ title: '' }, true)).toContainEqual({ path: 'title', code: 'required' })
  })
  it('treats empty array as missing for required', () => {
    const g = { l: images({ required: true }) }
    expect(validateFields(g, { l: [] }, { enforceRequired: true })).toContainEqual({
      path: 'l',
      code: 'required',
    })
  })
  it('accepts null as clear', () => {
    expect(v({ title: null })).toEqual([])
  })
  it('validates numbers', () => {
    expect(v({ title: 'x', n: 1.5 }, true)).toContainEqual({ path: 'n', code: 'type' })
    expect(v({ n: -1 })).toContainEqual({ path: 'n', code: 'range' })
    expect(v({ n: '1' })).toContainEqual({ path: 'n', code: 'type' })
    expect(v({ n: 3 })).toEqual([])
  })
  it('validates select', () => {
    expect(v({ kind: 'c' })).toContainEqual({ path: 'kind', code: 'enum' })
    expect(v({ kind: 'a' })).toEqual([])
  })
  it('validates slug', () => {
    expect(v({ s: 'Bad Slug' })).toContainEqual({ path: 's', code: 'pattern' })
    expect(v({ s: 'a'.repeat(201) })).toContainEqual({ path: 's', code: 'max_length' })
    expect(v({ s: 'good-slug' })).toEqual([])
  })
  it('validates dates', () => {
    expect(v({ d: '2026-13-01' })).toContainEqual({ path: 'd', code: 'pattern' })
    expect(v({ d: '2026-02-30' })).toContainEqual({ path: 'd', code: 'pattern' })
    expect(v({ d: '2026-02-28' })).toEqual([])
  })
  it('validates datetimes', () => {
    expect(v({ at: '2026-11-27T10:00:00Z' })).toEqual([])
    expect(v({ at: '2026-11-27T10:00:00+07:00' })).toEqual([])
    expect(v({ at: '2026-11-27T10:00:00' })).toContainEqual({ path: 'at', code: 'pattern' })
    expect(v({ at: 'nope' })).toContainEqual({ path: 'at', code: 'pattern' })
  })
  it('validates text length', () => {
    expect(v({ title: 'a'.repeat(501) })).toContainEqual({ path: 'title', code: 'max_length' })
    expect(v({ body: 'a'.repeat(20001) })).toContainEqual({ path: 'body', code: 'max_length' })
    expect(v({ title: 5 })).toContainEqual({ path: 'title', code: 'type' })
  })
  it('validates booleans', () => {
    expect(v({ flag: 'yes' })).toContainEqual({ path: 'flag', code: 'type' })
    expect(v({ flag: false })).toEqual([])
  })
  it('validates images count and ids', () => {
    expect(v({ imgs: ['a', 'b', 'c'] })).toContainEqual({ path: 'imgs', code: 'too_many' })
    expect(v({ imgs: ['abcdefghij01'] })).toEqual([])
    expect(v({ imgs: ['BAD'] })).toContainEqual({ path: 'imgs', code: 'pattern' })
    expect(v({ imgs: 'x' })).toContainEqual({ path: 'imgs', code: 'type' })
  })
  it('validates media ids', () => {
    expect(v({ img: 'abcdefghij01', doc: 'abcdefghij01' })).toEqual([])
    expect(v({ img: 'nope' })).toContainEqual({ path: 'img', code: 'pattern' })
    expect(v({ doc: 'nope' })).toContainEqual({ path: 'doc', code: 'pattern' })
    expect(v({ img: 5 })).toContainEqual({ path: 'img', code: 'type' })
  })
  it('validates relations', () => {
    expect(v({ many: 'x' })).toContainEqual({ path: 'many', code: 'type' })
    expect(v({ many: ['abcdefghij01'] })).toEqual([])
    expect(v({ many: ['x'] })).toContainEqual({ path: 'many', code: 'pattern' })
    expect(v({ rel: 'x' })).toContainEqual({ path: 'rel', code: 'pattern' })
    expect(v({ rel: 'abcdefghij01' })).toEqual([])
  })
  it('validates json size', () => {
    expect(v({ meta: { a: 1 } })).toEqual([])
    expect(v({ meta: 'a'.repeat(70000) })).toContainEqual({ path: 'meta', code: 'max_length' })
  })
  it('validates groups with dotted paths', () => {
    expect(v({ addr: { zip: '123456' } })).toContainEqual({ path: 'addr.zip', code: 'max_length' })
    expect(v({ addr: 'x' })).toContainEqual({ path: 'addr', code: 'type' })
    expect(v({ addr: { nope: 1 } })).toContainEqual({ path: 'addr.nope', code: 'unknown_field' })
  })
  it('honours pathPrefix', () => {
    expect(
      validateFields(f, { n: -1 }, { enforceRequired: false, pathPrefix: 'x.' }),
    ).toContainEqual({
      path: 'x.n',
      code: 'range',
    })
  })
  it('rejects unknown fields', () => {
    expect(v({ nope: 1 })).toContainEqual({ path: 'nope', code: 'unknown_field' })
  })
  it('validates richText values as { doc }', () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [] }] }
    expect(v({ rt: 'x' })).toContainEqual({ path: 'rt', code: 'type' })
    expect(v({ rt: { doc: {} } })).toContainEqual({ path: 'rt', code: 'type' })
    expect(v({ rt: { html: '<p></p>' } })).toContainEqual({ path: 'rt', code: 'type' })
    expect(v({ rt: { doc } })).toEqual([])
    expect(v({ rt: { doc, html: 'ignored' } })).toEqual([])
    expect(v({ rt: null })).toEqual([])
  })
  it('rejects NUL', () => {
    const nul = 'a\u0000b'
    const doc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: nul }] }],
    }
    expect(v({ title: nul })).toEqual([{ path: 'title', code: 'invalid_character' }])
    expect(v({ body: nul })).toEqual([{ path: 'body', code: 'invalid_character' }])
    expect(v({ s: nul })).toEqual([{ path: 's', code: 'invalid_character' }])
    expect(v({ rt: { doc } })).toEqual([{ path: 'rt', code: 'invalid_character' }])
    expect(v({ addr: { street: nul } })).toEqual([
      { path: 'addr.street', code: 'invalid_character' },
    ])
    const nested = { outer: group({ inner: group({ note: textarea() }) }) }
    expect(
      validateFields(nested, { outer: { inner: { note: nul } } }, { enforceRequired: false }),
    ).toEqual([{ path: 'outer.inner.note', code: 'invalid_character' }])
    expect(v({ title: 'a\u0001b' })).toEqual([])
  })
  it('reads only own values', () => {
    expect(validateFields({ constructor: text() }, {}, { enforceRequired: false })).toEqual([])
    expect(
      validateFields({ toString: text({ required: true }) }, {}, { enforceRequired: true }),
    ).toEqual([{ path: 'toString', code: 'required' }])
  })
  it('rejects malformed datetimes', () => {
    expect(v({ at: 'Nov 27 2026 10:00 +0700' })).toContainEqual({ path: 'at', code: 'pattern' })
    expect(v({ at: '2026-02-30T10:00:00Z' })).toContainEqual({ path: 'at', code: 'pattern' })
    expect(v({ at: '2026-11-27T25:00:00Z' })).toContainEqual({ path: 'at', code: 'pattern' })
    expect(v({ at: '2026-11-27T10:00Z' })).toEqual([])
    expect(v({ at: '2026-11-27T10:00:00.123Z' })).toEqual([])
  })
})

describe('newId', () => {
  it('returns 12 chars of [0-9a-z]', () => {
    expect(newId()).toMatch(/^[0-9a-z]{12}$/)
    expect(newId()).not.toBe(newId())
  })
})
