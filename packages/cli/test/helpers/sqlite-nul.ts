import { DatabaseSync } from 'node:sqlite'

// Node 22's node:sqlite truncates a TEXT value at U+0000 when reading it back (storing is fine).
// Node 24 reads it intact. Tests that read a NUL through node:sqlite are skipped where it truncates.
export const SQLITE_READS_NUL = (() => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE t (v TEXT)')
    db.prepare('INSERT INTO t (v) VALUES (?)').run('a\u0000b')
    return (db.prepare('SELECT v FROM t').get() as { v: string }).v === 'a\u0000b'
  } finally {
    db.close()
  }
})()
