import { rebuildCountersSql } from '../content/counters'
import { LOCALE_SORT_COPIES } from './model'
import type { SchemaSnapshot, SnapshotCollection } from './snapshot'

/**
 * Whether `main` belongs to a collection, not a singleton: only a collection is listed, so only
 * its main table has the sort indexes (`collectionSpecs`). True of every snapshot that has the
 * counters table, whose collections all have them.
 */
function isListed(s: SchemaSnapshot, main: string): boolean {
  const table = s.tables.find((t) => t.name === main)
  return table?.kind === 'table' && table.indexes.some((i) => i.columns.join() === 'created_at,id')
}

/**
 * The statements that count the entries a collection already has: when the counters table is
 * new, when its draft tables are created or dropped (dropped ones are no longer counted, though
 * they are still there when this runs), when it gets its first localized field (its entries are
 * counted by locale from then on), and when a singleton becomes a collection (no write of its one
 * entry moved a counter). A new collection has no entries. When the table is new, singletons are
 * filled too; theirs are never read.
 */
function counterBackfill(
  prev: SchemaSnapshot,
  next: SchemaSnapshot,
  localizedNow: readonly string[],
): string[] {
  const before = new Set(prev.tables.map((t) => t.name))
  const after = new Set(next.tables.map((t) => t.name))
  if (!after.has('np_counters')) return []
  return Object.keys(next.collections)
    .sort()
    .flatMap((collection) => {
      const c = next.collections[collection] as SnapshotCollection
      const main = c.table
      if (!before.has(main)) return []
      const draft = `${main}__draft`
      const drafted = after.has(draft)
      const localized = Object.values(c.fields).some((f) => f.localized)
      // A version-1 snapshot has no collections, and is older than the counters table.
      const old = prev.collections[collection]
      const wasLocalized =
        old === undefined ||
        Object.entries(old.fields).some(
          ([name, f]) => f.localized && !localizedNow.includes(`${collection}.${name}`),
        )
      const stale =
        !before.has('np_counters') ||
        before.has(draft) !== drafted ||
        (localized && !wasLocalized) ||
        isListed(prev, main) !== isListed(next, main)
      if (!stale) return []
      return rebuildCountersSql({
        collection,
        main,
        locales: `${main}_locales`,
        draftMain: drafted ? draft : null,
        draftLocales: drafted ? `${main}_locales__draft` : null,
        localized,
      })
    })
}

/**
 * The statements that fill columns a migration adds to tables that already hold rows, from the
 * rows they copy. They run right after the columns are added, before the indexes on them are
 * created, so that filling a column does not also rewrite its index entries.
 *
 * A live locale table that gains `LOCALE_SORT_COPIES` gets them from its entry's live main row.
 * A table new in `next` starts empty, and one that had the copies is kept up to date by every
 * write, so neither needs a backfill.
 *
 * The counters of existing collections (`counterBackfill`) follow: the tables a migration
 * creates exist by then. `localizedNow` names the shared fields (`<collection>.<field>`) that a
 * rename plan makes localized: `prev`, rewritten through the plan, already shows them so.
 */
export function backfillStatements(
  prev: SchemaSnapshot | null,
  next: SchemaSnapshot,
  localizedNow: readonly string[] = [],
): string[] {
  if (prev === null) return []
  const before = new Map(prev.tables.map((t) => [t.name, t]))
  const after = new Map(next.tables.map((t) => [t.name, t]))
  const copies = Object.entries(LOCALE_SORT_COPIES)
  const out: string[] = []
  const mains = Object.values(next.collections)
    .map((c) => c.table)
    .sort()
  for (const main of mains) {
    const name = `${main}_locales`
    const a = before.get(name)
    const b = after.get(name)
    if (a?.kind !== 'table' || b?.kind !== 'table') continue
    const had = new Set(a.columns.map((c) => c.name))
    const has = new Set(b.columns.map((c) => c.name))
    if (!copies.some(([, copy]) => has.has(copy) && !had.has(copy))) continue
    const set = copies
      .filter(([, copy]) => has.has(copy))
      .map(
        ([column, copy]) => `${copy} = (SELECT ${column} FROM ${main} WHERE id = ${name}.entry_id)`,
      )
    out.push(`UPDATE ${name} SET ${set.join(', ')}`)
  }
  return [...out, ...counterBackfill(prev, next, localizedNow)]
}
