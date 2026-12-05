import { type ColumnSpec, type IndexSpec, index, type TableSpec, text } from '../schema/model'

const int = (name: string, notNull = false): ColumnSpec => ({
  name,
  type: 'INTEGER',
  ...(notNull ? { notNull: true } : {}),
})

function table(
  name: string,
  columns: ColumnSpec[],
  primaryKey: string[],
  indexes: IndexSpec[] = [],
): TableSpec {
  return { name, kind: 'table', columns, primaryKey, indexes }
}

/**
 * Fixed system tables for public routing: entry paths, redirects, the cache purge queue, the
 * last permanent purge failure and the zone's purge pacing; and `np_jobs`, the cron's one row
 * per job and `np_deliveries`, the queued hook events (`DB_AUX`).
 */
export function siteSystemTables(): TableSpec[] {
  return [
    table(
      'np_entry_paths',
      [
        text('collection', true),
        text('entry_id', true),
        text('locale', true),
        text('path', true),
        int('noindex'),
        text('updated_at'),
      ],
      ['collection', 'entry_id', 'locale'],
      [
        index('np_entry_paths', ['path'], true),
        // A sitemap chunk's page (`listAlternateRows`) and the counts of the sitemap index, read
        // in index order. Its entry's other paths are read by the primary key.
        index('np_entry_paths', ['collection', 'locale', 'noindex', 'path'], false),
      ],
    ),
    table(
      'np_redirects',
      [
        text('from_path', true),
        text('to_path'),
        int('code', true),
        text('created_at'),
        text('source'),
      ],
      ['from_path'],
    ),
    table(
      'np_purge_queue',
      [text('tag', true), text('enqueued_at', true), int('attempts')],
      ['tag'],
      [index('np_purge_queue', ['enqueued_at'], false)],
    ),
    // One row (`id = 'last'`) while the last purge request failed for good.
    table(
      'np_purge_failure',
      [text('id', true), text('at', true), int('status', true), int('dropped', true)],
      ['id'],
    ),
    // One row (`id = 'zone'`): no purge request before `next_at` (after a refusal), and whether
    // tags wait in the queue (`backlog`, 0 or 1). In `DB`, so a publish reads it in its own batch.
    table('np_purge_state', [text('id', true), text('next_at'), int('backlog', true)], ['id']),
    // One row per cron job: when it last ran and whether it left work (`more`) for the next tick.
    table('np_jobs', [text('name', true), text('last_run_at', true), int('more', true)], ['name']),
    // Hook events waiting for the cron's `deliveries` job (free platform): the event as JSON.
    table(
      'np_deliveries',
      [text('id', true), text('event', true), text('enqueued_at', true), int('attempts', true)],
      ['id'],
      [index('np_deliveries', ['enqueued_at'], false)],
    ),
  ]
}
