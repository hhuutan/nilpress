import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { literal, renderStatements, splitSql } from '../src/sql.ts'
import { SQLITE_READS_NUL } from './helpers/sqlite-nul.ts'

const here = dirname(fileURLToPath(import.meta.url))

const one = (sql: string, params: unknown[]) => renderStatements([{ sql, params }])

describe('renderStatements', () => {
  it('doubles single quotes', () => {
    expect(one('SELECT ?', ["O'Brien"])).toBe("SELECT 'O''Brien';\n")
  })
  it('renders null, booleans and numbers', () => {
    expect(one('VALUES (?, ?, ?, ?, ?)', [null, true, false, 42, 1.5])).toBe(
      'VALUES (NULL, 1, 0, 42, 1.5);\n',
    )
  })
  it('throws on other types', () => {
    expect(() => one('SELECT ?', [{}])).toThrow(/cannot render/)
    expect(() => one('SELECT ?', [undefined])).toThrow(/cannot render/)
    expect(() => one('SELECT ?', [Number.NaN])).toThrow(/not a SQL number/)
  })
  it('renders numbered placeholders, repeats included', () => {
    expect(one('SELECT ?1, ?2, ?1', ['a', 'b'])).toBe("SELECT 'a', 'b', 'a';\n")
  })
  it('throws on a mix of plain and numbered placeholders', () => {
    expect(() => one('SELECT ?, ?1', ['a'])).toThrow(/mixes/)
    expect(() => one('SELECT ?1, ?', ['a', 'b'])).toThrow(/mixes/)
  })
  it('leaves ? inside literals and quoted identifiers alone', () => {
    expect(one(`SELECT 'a?b', "c?d", [e?f], ?`, ['x'])).toBe(`SELECT 'a?b', "c?d", [e?f], 'x';\n`)
    expect(one("SELECT 'it''s ?', ?", ['x'])).toBe("SELECT 'it''s ?', 'x';\n")
  })
  it('throws on a missing or an unused parameter', () => {
    expect(() => one('SELECT ?, ?', ['a'])).toThrow(/missing parameter 2/)
    expect(() => one('SELECT ?3', ['a'])).toThrow(/missing parameter 3/)
    expect(() => one('SELECT ?', ['a', 'b'])).toThrow(/never used/)
    expect(() => one('SELECT ?2', ['a', 'b'])).toThrow(/never used/)
  })
  it('renders several statements and keeps one terminator each', () => {
    expect(
      renderStatements([
        { sql: 'DELETE FROM t WHERE a = ?;', params: [1] },
        { sql: 'DELETE FROM u', params: [] },
      ]),
    ).toBe('DELETE FROM t WHERE a = 1;\nDELETE FROM u;\n')
  })
  it('ends a statement after a trailing -- comment', () => {
    const text = renderStatements([
      { sql: 'DELETE FROM t WHERE a = ? -- note', params: [1] },
      { sql: 'DELETE FROM u', params: [] },
    ])
    expect(text).toBe('DELETE FROM t WHERE a = 1 -- note\n;\nDELETE FROM u;\n')
    // Both statements run: the terminator is not swallowed by the comment.
    const db = new DatabaseSync(':memory:')
    try {
      db.exec(
        'CREATE TABLE t (a); CREATE TABLE u (b); INSERT INTO t VALUES (1); INSERT INTO u VALUES (2);',
      )
      db.exec(text)
      expect(
        db.prepare('SELECT (SELECT COUNT(*) FROM t) + (SELECT COUNT(*) FROM u) AS n').get(),
      ).toEqual({ n: 0 })
    } finally {
      db.close()
    }
  })
})

describe('literal', () => {
  it('literal hex-encodes NUL', () => {
    expect(literal('a\u0000b', 'x')).toBe("CAST(X'610062' AS TEXT)")
    expect(literal('Bếp', 'x')).toBe("'Bếp'")
    // UTF-8, upper case; quotes need no doubling inside the hex.
    expect(literal("\u0000'ế🏮", 'x')).toBe("CAST(X'0027E1BABFF09F8FAE' AS TEXT)")
    // Other control characters stay raw: D1 takes them.
    expect(literal('a\u0001\u001fb\r\n', 'x')).toBe("'a\u0001\u001fb\r\n'")
  })
  // Node 22's node:sqlite truncates TEXT at U+0000 on read; real-wrangler.test.ts covers the NUL path against real D1.
  it.skipIf(!SQLITE_READS_NUL)('renders a value that SQLite reads back unchanged', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const value = "x\u0000y'ế🏮\u0000"
      const row = db.prepare(`SELECT ${literal(value, 'x')} AS v`).get() as { v: string }
      expect(row.v).toBe(value)
    } finally {
      db.close()
    }
  })
})

describe('splitSql', () => {
  it('splitSql matches the fixture', async () => {
    // The fake wrangler runs as plain .mjs and keeps its own copy: both must agree.
    const url = pathToFileURL(join(here, 'fixtures/split-sql.mjs')).href
    const fixture = ((await import(url)) as { splitSql: (sql: string) => string[] }).splitSql
    const samples = [
      'SELECT 1; SELECT 2;',
      "INSERT INTO t VALUES ('a;b'); SELECT 'it''s; here'",
      'SELECT "col;umn" FROM [ta;ble]; SELECT `x;y`',
      '-- a comment; with a semicolon\nSELECT 1; -- trailing; comment',
      'SELECT /* block; comment */ 2; /* lone; */',
      "SELECT 'unterminated; literal",
      ';;  ;\n; SELECT 3 ;;',
      "INSERT INTO t VALUES ('O''Brien', \"q\"\"x;\"); UPDATE t SET a = a || ';' WHERE b = 1;",
      "SELECT 'Bếp 🏮;' AS v;\r\nSELECT 'line\r\nbreak;';",
      "CREATE TABLE IF NOT EXISTS t (a TEXT DEFAULT ';', [b;] INTEGER); SELECT 'a--b', '/*c*/;'",
    ]
    expect(samples).toHaveLength(10)
    for (const sql of samples)
      expect({ sql, out: splitSql(sql) }).toEqual({ sql, out: fixture(sql) })
  })
})
