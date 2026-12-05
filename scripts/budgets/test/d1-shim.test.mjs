import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { createD1 } from '../d1-shim.mjs'

let d1
let db
beforeEach(() => {
  d1 = createD1()
  db = d1.db
})

async function setup() {
  await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, n INTEGER)')
}

describe('d1 shim', () => {
  test('first() is null when no row matches, and reads one column on request', async () => {
    await setup()
    assert.equal(await db.prepare('SELECT * FROM t WHERE id = ?').bind(1).first(), null)
    await db.prepare('INSERT INTO t (name, n) VALUES (?, ?)').bind('a', 7).run()
    assert.deepEqual(await db.prepare('SELECT name, n FROM t').first(), { name: 'a', n: 7 })
    assert.equal(await db.prepare('SELECT name, n FROM t').first('n'), 7)
  })

  test('run() and all() return D1 result shapes with meta.changes and last_row_id', async () => {
    await setup()
    const ins = await db.prepare('INSERT INTO t (name, n) VALUES (?, ?)').bind('a', 1).run()
    assert.equal(ins.success, true)
    assert.deepEqual(ins.results, [])
    assert.equal(ins.meta.changes, 1)
    assert.equal(ins.meta.last_row_id, 1)
    await db.prepare('INSERT INTO t (name, n) VALUES (?, ?)').bind('b', 1).run()
    const upd = await db.prepare('UPDATE t SET n = 2 WHERE n = 1').run()
    assert.equal(upd.meta.changes, 2)
    const sel = await db.prepare('SELECT id, name FROM t ORDER BY id').all()
    assert.equal(sel.success, true)
    assert.deepEqual(sel.results, [
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ])
    assert.equal(sel.meta.changes, 0)
  })

  test('raw() returns rows as arrays, with column names on request', async () => {
    await setup()
    await db.prepare('INSERT INTO t (name, n) VALUES (?, ?)').bind('a', 1).run()
    assert.deepEqual(await db.prepare('SELECT name, n FROM t').raw(), [['a', 1]])
    assert.deepEqual(await db.prepare('SELECT name, n FROM t').raw({ columnNames: true }), [
      ['name', 'n'],
      ['a', 1],
    ])
  })

  test('bind maps booleans and undefined to SQLite values', async () => {
    await setup()
    await db.prepare('INSERT INTO t (name, n) VALUES (?, ?)').bind('a', true).run()
    assert.equal(await db.prepare('SELECT n FROM t').first('n'), 1)
    await db.prepare('UPDATE t SET n = ?').bind(null).run()
    assert.equal(await db.prepare('SELECT n FROM t').first('n'), null)
  })

  test('batch runs in one transaction and rolls back on an error', async () => {
    await setup()
    const insert = (name) => db.prepare('INSERT INTO t (name) VALUES (?)').bind(name)
    const ok = await db.batch([insert('a'), insert('b')])
    assert.equal(ok.length, 2)
    assert.equal(ok[0].meta.changes, 1)
    await assert.rejects(db.batch([insert('c'), insert('a')]), /UNIQUE/)
    const names = (await db.prepare('SELECT name FROM t ORDER BY name').all()).results
    assert.deepEqual(names, [{ name: 'a' }, { name: 'b' }])
    // The connection is usable afterwards (the failed transaction was closed).
    await db.batch([insert('d')])
    assert.equal((await db.prepare('SELECT count(*) AS c FROM t').first()).c, 3)
  })

  test('exec runs several statements', async () => {
    await setup()
    const r = await db.exec("INSERT INTO t (name) VALUES ('a'); INSERT INTO t (name) VALUES ('b');")
    assert.equal(r.count, 2)
    assert.equal((await db.prepare('SELECT count(*) AS c FROM t').first()).c, 2)
  })

  test('enforces D1 limits', async () => {
    await setup()
    const six = Array.from({ length: 6 }, (_, i) => `SELECT ${i}`).join(' UNION ALL ')
    const compound = /D1_ERROR: too many terms in compound SELECT: SQLITE_ERROR/
    await assert.rejects(db.prepare(six).all(), compound)
    const insert = db.prepare('INSERT INTO t (name) VALUES (?)').bind('a')
    await assert.rejects(db.batch([insert, db.prepare(six)]), compound)
    assert.equal((await db.prepare('SELECT count(*) AS c FROM t').first()).c, 0)
    await assert.rejects(db.exec(`SELECT 1; ${six};`), compound)
    await assert.rejects(db.prepare("SELECT 'a\u0000b'").all(), /unrecognized token/)
    await db.prepare('INSERT INTO t (name) VALUES (?)').bind('a\u0000b').run()
    // Read the stored bytes: Node 22's node:sqlite truncates a TEXT value at U+0000 on read.
    assert.equal((await db.prepare('SELECT hex(name) AS h FROM t').first()).h, '610062')
  })

  test('FTS5 MATCH queries work, as core issues them', async () => {
    await db.exec(
      "CREATE VIRTUAL TABLE docs_fts USING fts5(entry_id UNINDEXED, title, body, tokenize = 'unicode61 remove_diacritics 2')",
    )
    await db
      .prepare('INSERT INTO docs_fts (entry_id, title, body) VALUES (?, ?, ?)')
      .bind('e1', 'Oak kitchen', 'New cabinets')
      .run()
    await db
      .prepare('INSERT INTO docs_fts (entry_id, title, body) VALUES (?, ?, ?)')
      .bind('e2', 'Bathroom', 'Terrazzo floor')
      .run()
    const hits = await db
      .prepare('SELECT entry_id FROM docs_fts WHERE docs_fts MATCH ? ORDER BY rank')
      .bind('"kitchen"*')
      .all()
    assert.deepEqual(hits.results, [{ entry_id: 'e1' }])
  })

  test('counts calls and statements', async () => {
    await setup()
    d1.resetCalls()
    assert.deepEqual(d1.calls(), [])
    await db.prepare('SELECT count(*) AS c FROM t').first()
    const insert = (name) => db.prepare('INSERT INTO t (name) VALUES (?)').bind(name)
    await db.batch([insert('a'), insert('b'), insert('c')])
    assert.deepEqual(d1.calls(), [{ statements: 1 }, { statements: 3 }])
    // all, run, raw and exec count too; a call that fails still counts.
    await db.prepare('SELECT name FROM t').all()
    await db.prepare('SELECT name FROM t').raw()
    await assert.rejects(db.prepare('INSERT INTO t (name) VALUES (?)').bind('a').run(), /UNIQUE/)
    await db.exec('SELECT 1; SELECT 2;')
    assert.deepEqual(d1.calls().slice(2), [
      { statements: 1 },
      { statements: 1 },
      { statements: 1 },
      { statements: 2 },
    ])
    d1.resetCalls()
    assert.deepEqual(d1.calls(), [])
  })

  test('shimMs grows with work inside SQLite and resets', async () => {
    await setup()
    assert.ok(d1.shimMs() >= 0)
    const before = d1.shimMs()
    const rows = Array.from({ length: 2000 }, (_, i) =>
      db.prepare('INSERT INTO t (name, n) VALUES (?, ?)').bind(`n${i}`, i),
    )
    await db.batch(rows)
    assert.ok(d1.shimMs() > before)
    d1.resetShimMs()
    assert.equal(d1.shimMs(), 0)
  })
})
