import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { checkD1Statement, countCompoundTerms, D1_LIMITS } from '../d1-limits.mjs'

const union = (terms) =>
  Array.from({ length: terms }, (_, i) => `SELECT ${i + 1}`).join(' UNION ALL ')

describe('d1 limits', () => {
  test('the limits are those of D1', () => {
    assert.deepEqual(D1_LIMITS, { compoundTerms: 5, statementBytes: 100_000, boundParameters: 100 })
  })

  test('five terms pass, six fail', () => {
    assert.equal(countCompoundTerms(union(5)), 5)
    assert.doesNotThrow(() => checkD1Statement(union(5)))
    assert.throws(
      () => checkD1Statement(union(6)),
      /^Error: D1_ERROR: too many terms in compound SELECT: SQLITE_ERROR$/,
    )
  })

  test('counts UNION, UNION ALL, INTERSECT and EXCEPT, in any case', () => {
    assert.equal(
      countCompoundTerms('select 1 union select 2 Intersect select 3 except select 4'),
      4,
    )
    assert.equal(countCompoundTerms('SELECT 1'), 1)
    assert.equal(countCompoundTerms('SELECT unionized, except_x FROM "t"'), 1)
  })

  test('ignores UNION in literals and comments', () => {
    assert.equal(countCompoundTerms("SELECT 'a UNION b' UNION SELECT 2 -- UNION\n"), 2)
    assert.equal(
      countCompoundTerms(
        "SELECT \"UNION\", `UNION`, [UNION] /* UNION SELECT 1 */ UNION SELECT 'it''s UNION'",
      ),
      2,
    )
  })

  test('counts each parenthesis group', () => {
    const cte = `WITH x AS (SELECT 1 UNION ALL SELECT 2) SELECT * FROM x UNION ALL ${union(4)}`
    assert.equal(countCompoundTerms(cte), 5)
    const subqueries =
      'SELECT * FROM (SELECT 1 UNION SELECT 2 UNION SELECT 3), (SELECT 4 UNION SELECT 5 UNION SELECT 6)'
    assert.equal(countCompoundTerms(subqueries), 3)
  })

  test('counts each statement of a script on its own', () => {
    assert.equal(countCompoundTerms(`${union(3)}; ${union(4)};`), 4)
  })

  test('NUL', () => {
    assert.throws(
      () => checkD1Statement("SELECT 'a\u0000b'"),
      /^Error: D1_ERROR: unrecognized token: SQLITE_ERROR$/,
    )
    assert.doesNotThrow(() => checkD1Statement('SELECT ?', ['a\u0000b']))
  })

  test('size and params', () => {
    const sized = (n) => `SELECT '${'x'.repeat(n - 'SELECT '.length - 2)}'`
    assert.equal(Buffer.byteLength(sized(100_000)), 100_000)
    assert.doesNotThrow(() => checkD1Statement(sized(100_000)))
    assert.throws(
      () => checkD1Statement(sized(100_001)),
      /^Error: D1_ERROR: statement too long: SQLITE_TOOBIG$/,
    )
    // Bytes, not characters: 50,000 two-byte characters are over the limit.
    assert.throws(() => checkD1Statement(`SELECT '${'é'.repeat(50_000)}'`), /SQLITE_TOOBIG/)
    const params = (n) => Array.from({ length: n }, (_, i) => i)
    assert.throws(
      () => checkD1Statement('SELECT 1', params(101)),
      /^Error: D1_ERROR: too many SQL variables: SQLITE_ERROR$/,
    )
    assert.doesNotThrow(() => checkD1Statement('SELECT 1', params(100)))
  })

  test('checks in order: NUL, size, params, compound terms', () => {
    const big = `${union(6)} -- ${'x'.repeat(100_000)}`
    assert.throws(() => checkD1Statement(`${big}\u0000`), /unrecognized token/)
    assert.throws(() => checkD1Statement(big, new Array(101).fill(0)), /SQLITE_TOOBIG/)
    assert.throws(
      () => checkD1Statement(union(6), new Array(101).fill(0)),
      /too many SQL variables/,
    )
  })
})
