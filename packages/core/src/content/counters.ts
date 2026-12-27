import { sqlString } from '../schema/cleanup'
import { type TableSpec, text } from '../schema/model'
import type { ResolvedCollection } from './resolve'
import type { EntryState } from './rows'

/**
 * How many entries of a collection count under each heading of the admin's quick view. For one
 * entry (`entryCounts`) each number is 0 or 1. The meanings are those of `countEntries`, which
 * counts the entries themselves and stays the exact reference:
 * - `total`: every entry;
 * - `notLive`: a draft main row or a draft locale row exists;
 * - `inReview`: the draft main row has a review request;
 * - `published`: live, without any draft row;
 * - `locales`: by locale, a draft or live row in it (only with localized fields).
 */
export interface CounterVector {
  total: number
  notLive: number
  inReview: number
  published: number
  locales: Record<string, number>
}

/** The tables the counters of a collection are counted from. */
export interface CounterTables {
  collection: string
  main: string
  locales: string
  draftMain: string | null
  draftLocales: string | null
  /** The collection has localized fields, so its entries are counted by locale. */
  localized: boolean
}

/**
 * The counters of every collection, one row per key (`total`, `notLive`, `inReview`,
 * `published`, `locale:<code>`; a missing row reads as 0), and the recounts in progress: a
 * recount builds its numbers in `~<key>` rows, for the entries up to its cursor. Both are in
 * `DB`, written in the batch of each content write.
 */
export function contentSystemTables(): TableSpec[] {
  return [
    {
      name: 'np_counters',
      kind: 'table',
      columns: [
        text('collection', true),
        text('key', true),
        { name: 'n', type: 'INTEGER', notNull: true },
      ],
      primaryKey: ['collection', 'key'],
      indexes: [],
    },
    {
      name: 'np_counter_recounts',
      kind: 'table',
      columns: [text('collection', true), text('cursor', true)],
      primaryKey: ['collection'],
      indexes: [],
    },
  ]
}

export function counterTablesOf(col: ResolvedCollection): CounterTables {
  const { main, locales, draftMain, draftLocales } = col.tables
  const localized = col.localizedFields.length > 0
  return { collection: col.name, main, locales, draftMain, draftLocales, localized }
}

/** What the entry `state` adds to the counters of its collection; all 0 without a main row. */
export function entryCounts(col: ResolvedCollection, state: EntryState): CounterVector {
  const counts: CounterVector = { total: 0, notLive: 0, inReview: 0, published: 0, locales: {} }
  if (state.liveMain === null && state.draftMain === null) return counts
  const drafted = state.draftMain !== null || Object.keys(state.draftLocales).length > 0
  counts.total = 1
  if (drafted) counts.notLive = 1
  else counts.published = 1
  if ((state.draftMain?.review_requested_at ?? null) !== null) counts.inReview = 1
  if (col.localizedFields.length > 0) {
    for (const locale of [...Object.keys(state.liveLocales), ...Object.keys(state.draftLocales)]) {
      counts.locales[locale] = 1
    }
  }
  return counts
}

/** The vector by row key. */
function byKey(counts: CounterVector): Record<string, number> {
  const { locales, ...rest } = counts
  const out: Record<string, number> = rest
  for (const [locale, n] of Object.entries(locales)) out[`locale:${locale}`] = n
  return out
}

/** The keys whose number changes from `before` to `after`, with the difference. */
function changedCounts(before: CounterVector, after: CounterVector): Record<string, number> {
  const a = byKey(before)
  const b = byKey(after)
  const out: Record<string, number> = {}
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const change = (b[key] ?? 0) - (a[key] ?? 0)
    if (change !== 0) out[key] = change
  }
  return out
}

/** Whether two vectors count the same (a missing locale is 0). */
export function sameCounts(a: CounterVector, b: CounterVector): boolean {
  return Object.keys(changedCounts(a, b)).length === 0
}

/**
 * The statements that move the counters of `col` when a write takes its entry `id` from `before`
 * to `after`; none when the two are equal. The changes are one JSON parameter, so the number of
 * locales does not add parameters.
 *
 * The second statement moves the `~<key>` rows of a recount in progress (`recountStep`) that has
 * already counted the entry (its id is at or before the cursor). It changes nothing otherwise: an
 * entry after the cursor is counted later, as this write leaves it. It inserts a row that is
 * missing: that of a locale added to the config after the recount started.
 */
export function counterStatements(
  db: D1Database,
  col: ResolvedCollection,
  id: string,
  before: CounterVector,
  after: CounterVector,
): D1PreparedStatement[] {
  const changes = changedCounts(before, after)
  if (Object.keys(changes).length === 0) return []
  const json = JSON.stringify(changes)
  return [
    db
      .prepare(
        // `WHERE true` keeps the parser from reading ON CONFLICT as a join condition.
        'INSERT INTO np_counters (collection, key, n) ' +
          'SELECT ?1, j.key, j.value FROM json_each(?2) j WHERE true ' +
          'ON CONFLICT (collection, key) DO UPDATE SET n = n + excluded.n',
      )
      .bind(col.name, json),
    db
      .prepare(
        'INSERT INTO np_counters (collection, key, n) ' +
          "SELECT ?1, '~' || j.key, j.value FROM json_each(?2) j " +
          'WHERE ?3 <= (SELECT r.cursor FROM np_counter_recounts r WHERE r.collection = ?1) ' +
          'ON CONFLICT (collection, key) DO UPDATE SET n = n + excluded.n',
      )
      .bind(col.name, json, id),
  ]
}

/** Not JSON: `json()` raises on it, which fails (and rolls back) the batch of a stale write. */
export const STALE_GUARD = 'stale-entry-guard'

/**
 * A statement that raises, failing its batch, unless the entry's stored rows still count as
 * `before`. The counters move by the difference between the state a write read and the one it
 * leaves, so that state must still be the stored one. The guard on `updated_at` does not see a
 * review request, which leaves it alone, nor a discard after a publish of some locales, which
 * left both main rows with one `updated_at`. An entry read without a main row counts as nothing,
 * whatever locale rows a write race of an earlier version left of it, so then the guard only
 * checks that it still has none. It reads the entry's own rows by primary key, and runs before
 * the batch changes any of them.
 */
export function counterGuard(
  db: D1Database,
  col: ResolvedCollection,
  id: string,
  before: CounterVector,
): D1PreparedStatement {
  const t = counterTablesOf(col)
  const row = (table: string, key: string) => `EXISTS (SELECT 1 FROM ${table} WHERE ${key} = ?1)`
  const either = (list: string[]) => `(${list.join(' OR ')})`
  const mains = [t.main, ...(t.draftMain === null ? [] : [t.draftMain])]
  const params: (string | number)[] = [id]
  const checks: string[] = []
  const check = (sql: string, value: string | number) => {
    params.push(value)
    checks.push(`${sql} = ?${params.length}`)
  }
  // `published` follows from these: an entry is published or has a draft row, never both.
  check(either(mains.map((m) => row(m, 'id'))), before.total)
  if (before.total !== 0 && t.draftMain !== null && t.draftLocales !== null) {
    check(either([row(t.draftMain, 'id'), row(t.draftLocales, 'entry_id')]), before.notLive)
    check(
      `EXISTS (SELECT 1 FROM ${t.draftMain} WHERE id = ?1 AND review_requested_at IS NOT NULL)`,
      before.inReview,
    )
  }
  if (before.total !== 0 && t.localized) {
    const tables = [t.locales, ...(t.draftLocales === null ? [] : [t.draftLocales])]
    const rows = tables.map((l) => `SELECT locale FROM ${l} WHERE entry_id = ?1`).join(' UNION ')
    const locales = Object.keys(before.locales).filter((l) => before.locales[l] !== 0)
    params.push(JSON.stringify(locales))
    const list = `(SELECT value FROM json_each(?${params.length}))`
    checks.push(
      `(SELECT COUNT(*) FROM (${rows}) x WHERE x.locale IN ${list}) = ${locales.length}`,
      `NOT EXISTS (SELECT 1 FROM (${rows}) x WHERE x.locale NOT IN ${list})`,
    )
  }
  return db
    .prepare(`SELECT CASE WHEN ${checks.join(' AND ')} THEN 0 ELSE json('${STALE_GUARD}') END`)
    .bind(...params)
}

/**
 * The statements that count every entry of a collection into its counters again, exactly as
 * `countEntries` counts them. They have no parameters, so a migration can hold them. A recount
 * in progress is dropped with its `~<key>` rows: it counted by the old tables, and the counters
 * are exact now.
 */
export function rebuildCountersSql(t: CounterTables): string[] {
  const name = sqlString(t.collection)
  const { draftMain: dm, draftLocales: dl } = t
  const drafted = dm !== null && dl !== null
  const entries = drafted
    ? `SELECT 1 AS drafted, d.review_requested_at IS NOT NULL AS review FROM ${dm} d ` +
      `UNION ALL SELECT EXISTS (SELECT 1 FROM ${dl} x WHERE x.entry_id = l.id), 0 FROM ${t.main} l ` +
      `WHERE NOT EXISTS (SELECT 1 FROM ${dm} d WHERE d.id = l.id)`
    : `SELECT 0 AS drafted, 0 AS review FROM ${t.main}`
  const out = [
    `DELETE FROM np_counter_recounts WHERE collection = ${name}`,
    `DELETE FROM np_counters WHERE collection = ${name}`,
    // One pass over the entries (the one row of `c`), then one row per key.
    `INSERT INTO np_counters (collection, key, n) SELECT ${name}, k.value, CASE k.value ` +
      "WHEN 'total' THEN c.total WHEN 'notLive' THEN c.not_live " +
      "WHEN 'inReview' THEN c.in_review ELSE c.total - c.not_live END " +
      'FROM (SELECT COUNT(*) AS total, COALESCE(SUM(m.drafted), 0) AS not_live, ' +
      `COALESCE(SUM(m.review), 0) AS in_review FROM (${entries}) m) c ` +
      `CROSS JOIN json_each('["total","notLive","inReview","published"]') k`,
  ]
  if (t.localized) {
    const rows = [t.locales, ...(drafted ? [dl] : [])]
      .map((l) => `SELECT entry_id, locale FROM ${l}`)
      .join(' UNION ')
    const exists = [t.main, ...(drafted ? [dm] : [])]
      .map((m) => `EXISTS (SELECT 1 FROM ${m} e WHERE e.id = x.entry_id)`)
      .join(' OR ')
    out.push(
      `INSERT INTO np_counters (collection, key, n) SELECT ${name}, 'locale:' || x.locale, ` +
        `COUNT(*) FROM (${rows}) x WHERE ${exists} GROUP BY x.locale`,
    )
  }
  return out
}

const ENTRY_KEYS = ['total', 'notLive', 'inReview', 'published'] as const

/**
 * The statements that start a recount of each collection of `list`, dropping what an earlier one
 * left: the cursor goes before the first entry, and every `~<key>` row a write may move is 0,
 * one per locale of `locales` included (for a collection with localized fields). With
 * `restart: false`, a collection whose recount is in progress keeps it.
 */
export function startRecountStatements(
  db: D1Database,
  list: Pick<CounterTables, 'collection' | 'localized'>[],
  opts: { locales: readonly string[]; restart: boolean },
): D1PreparedStatement[] {
  const starts = list.map(({ collection, localized }) => ({
    collection,
    keys: [...ENTRY_KEYS, ...(localized ? opts.locales.map((l) => `locale:${l}`) : [])],
  }))
  const names =
    "(SELECT s.value ->> 'collection' AS collection, s.value -> 'keys' AS keys FROM json_each(?1) s" +
    (opts.restart
      ? ')'
      : " WHERE s.value ->> 'collection' NOT IN (SELECT r.collection FROM np_counter_recounts r))")
  return [
    // `~` sorts after every other key's first character.
    `DELETE FROM np_counters WHERE collection IN (SELECT s.collection FROM ${names} s) AND key >= '~'`,
    'INSERT INTO np_counters (collection, key, n) ' +
      `SELECT s.collection, '~' || k.value, 0 FROM ${names} s, json_each(s.keys) k`,
    // Last: the statements above look for the row it writes.
    'INSERT INTO np_counter_recounts (collection, cursor) ' +
      `SELECT s.collection, '' FROM ${names} s WHERE true ` +
      "ON CONFLICT (collection) DO UPDATE SET cursor = ''",
  ].map((sql) => db.prepare(sql).bind(JSON.stringify(starts)))
}

/**
 * One step of a recount, in one D1 batch: it counts the next `limit` entries by id into the
 * `~<key>` rows and moves the cursor past them. When no entry is left after the cursor, the same
 * batch puts those rows in the place of the counters and ends the recount.
 *
 * The numbers stay exact while entries are written, because the batch itself reads the cursor and
 * the rows it counts: a write commits before the step, which counts what it left, or after it,
 * and then moves the `~<key>` rows itself (`counterStatements`).
 *
 * A step starts the recount with `restart`, or when none is in progress. With `cursor`, it only
 * continues the recount that stands at that cursor: when another caller has moved or ended it, the
 * step counts nothing. Either way the answer is where the recount stands after the step, so
 * callers that share a recount finish it together and no page is counted twice.
 */
export async function recountStep(
  db: D1Database,
  t: CounterTables,
  opts: { limit: number; restart: boolean; locales: readonly string[]; cursor?: string },
): Promise<{ processed: number; done: boolean; cursor: string | null }> {
  const { draftMain: dm, draftLocales: dl } = t
  const drafted = dm !== null && dl !== null
  const mains = drafted ? [t.main, dm] : [t.main]
  // NULL, which no id is after, without a recount at the expected cursor.
  const from =
    '(SELECT r.cursor FROM np_counter_recounts r ' +
    'WHERE r.collection = ?1 AND (?3 IS NULL OR r.cursor = ?3))'
  const page = `SELECT id FROM (${mains
    .map((m) => `SELECT id FROM (SELECT id FROM ${m} WHERE id > ${from} ORDER BY id LIMIT ?2)`)
    .join(' UNION ')}) ORDER BY id LIMIT ?2`
  // What `entryCounts` says of each entry of the page; every one has a main row.
  const flags = drafted
    ? `EXISTS (SELECT 1 FROM ${dm} d WHERE d.id = p.id) OR ` +
      `EXISTS (SELECT 1 FROM ${dl} x WHERE x.entry_id = p.id) AS drafted, ` +
      `EXISTS (SELECT 1 FROM ${dm} d WHERE d.id = p.id AND d.review_requested_at IS NOT NULL) AS review`
    : '0 AS drafted, 0 AS review'
  const add = 'ON CONFLICT (collection, key) DO UPDATE SET n = n + excluded.n'
  const paged = [
    `SELECT COUNT(*) AS n FROM (${page})`,
    "INSERT INTO np_counters (collection, key, n) SELECT ?1, '~' || c.key, c.n FROM (" +
      "SELECT k.value AS key, CASE k.value WHEN 'total' THEN s.total " +
      "WHEN 'notLive' THEN s.not_live WHEN 'inReview' THEN s.in_review " +
      'ELSE s.total - s.not_live END AS n FROM (SELECT COUNT(*) AS total, ' +
      'SUM(e.drafted) AS not_live, SUM(e.review) AS in_review ' +
      `FROM (SELECT ${flags} FROM (${page}) p) e) s ` +
      `CROSS JOIN json_each('${JSON.stringify(ENTRY_KEYS)}') k) c WHERE c.n > 0 ${add}`,
  ]
  if (t.localized) {
    // CROSS JOIN keeps the page outside: the planner would read the whole locale table first.
    const rows = (drafted ? [t.locales, dl] : [t.locales])
      .map(
        (l) => `SELECT l.entry_id, l.locale FROM page p CROSS JOIN ${l} l WHERE l.entry_id = p.id`,
      )
      .join(' UNION ')
    paged.push(
      `INSERT INTO np_counters (collection, key, n) WITH page AS (${page}) ` +
        `SELECT ?1, '~locale:' || x.locale, COUNT(*) FROM (${rows}) x WHERE true ` +
        `GROUP BY x.locale ${add}`,
    )
  }
  // After every statement that reads the page: it moves the cursor the page starts from.
  paged.push(
    `UPDATE np_counter_recounts SET cursor = COALESCE((SELECT MAX(id) FROM (${page})), cursor) ` +
      'WHERE collection = ?1',
  )
  const cursor = '(SELECT r.cursor FROM np_counter_recounts r WHERE r.collection = ?1)'
  const ended =
    `${cursor} IS NOT NULL AND ` +
    mains.map((m) => `NOT EXISTS (SELECT 1 FROM ${m} WHERE id > ${cursor})`).join(' AND ')
  const last = [
    `DELETE FROM np_counters WHERE collection = ?1 AND key < '~' AND ${ended}`,
    `UPDATE np_counters SET key = substr(key, 2) WHERE collection = ?1 AND key >= '~' AND ${ended}`,
    `DELETE FROM np_counter_recounts WHERE collection = ?1 AND ${ended}`,
    'SELECT cursor FROM np_counter_recounts WHERE collection = ?1',
  ]
  const { limit, restart, locales } = opts
  const start =
    opts.cursor === undefined ? startRecountStatements(db, [t], { locales, restart }) : []
  const results = await db.batch<Record<string, unknown>>([
    ...start,
    ...paged.map((sql) => db.prepare(sql).bind(t.collection, limit, opts.cursor ?? null)),
    ...last.map((sql) => db.prepare(sql).bind(t.collection)),
  ])
  const at = results.at(-1)?.results[0]?.cursor
  return {
    processed: Number(results[start.length]?.results[0]?.n ?? 0),
    done: at === undefined,
    cursor: at === undefined ? null : String(at),
  }
}
