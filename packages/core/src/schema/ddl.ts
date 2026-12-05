import { ident, idents } from '../util/ident'
import type { ColumnSpec, IndexSpec, TableSpec } from './model'

export function columnSql(c: ColumnSpec): string {
  return `${ident(c.name)} ${c.type}${c.notNull ? ' NOT NULL' : ''}`
}

export function indexSql(table: string, i: IndexSpec): string {
  return `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${i.name} ON ${table} (${idents(i.columns)})`
}

export function ddlFor(spec: TableSpec): string[] {
  if (spec.kind === 'fts') {
    const cols = spec.columns.map((c) =>
      spec.unindexed.includes(c) ? `${ident(c)} UNINDEXED` : ident(c),
    )
    return [
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${spec.name} USING fts5(${cols.join(', ')}, tokenize = 'unicode61 remove_diacritics 2')`,
    ]
  }
  const body = [...spec.columns.map(columnSql), `PRIMARY KEY (${idents(spec.primaryKey)})`]
  return [
    `CREATE TABLE IF NOT EXISTS ${spec.name} (${body.join(', ')})`,
    ...spec.indexes.map((i) => indexSql(spec.name, i)),
  ]
}
