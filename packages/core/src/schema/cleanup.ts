/** A collection (or singleton) or form that a migration removes or renames. */
export type CleanupTarget = {
  type: 'collection' | 'form'
  /** The name in the previous snapshot. */
  name: string
  /** Its main table in the previous snapshot. */
  table: string
  /** The new name, for `'renamed'`. */
  to?: string
}

/**
 * A SQL string literal. Only validated names, the configured host and timestamps reach it;
 * quotes are doubled anyway.
 */
export const sqlString = (value: string): string => `'${value.replaceAll("'", "''")}'`

/** The statement that queues a purge of the whole site (`<host>:all`). */
export const purgeAllStatement = (host: string, now: string): string =>
  `INSERT OR IGNORE INTO np_purge_queue (tag, enqueued_at, attempts) VALUES (${sqlString(`${host}:all`)}, ${sqlString(now)}, 0)`

/**
 * Moves the permissions under `from` (a prefix ending in `.`) to `to`: role rows are renamed
 * (a role that already held the new permission keeps one row) and API-token permission lists
 * are rewritten without duplicates, in their order.
 */
function permissionRewrite(from: string, to: string): string[] {
  const like = sqlString(`${from}%`)
  const rest = from.length + 1
  const renamed = `CASE WHEN type = 'text' AND value LIKE ${like} THEN ${sqlString(to)} || substr(value, ${rest}) ELSE value END`
  return [
    `UPDATE OR IGNORE np_role_permissions SET permission = ${sqlString(to)} || substr(permission, ${rest}) WHERE permission LIKE ${like}`,
    `DELETE FROM np_role_permissions WHERE permission LIKE ${like}`,
    'UPDATE np_api_tokens SET permissions = (' +
      'SELECT json_group_array(p) FROM (' +
      `SELECT p FROM (SELECT ${renamed} AS p, key AS k FROM json_each(np_api_tokens.permissions)) ` +
      'GROUP BY p ORDER BY min(k))) ' +
      "WHERE CASE WHEN json_valid(permissions) AND json_type(permissions) = 'array' THEN " +
      `EXISTS (SELECT 1 FROM json_each(np_api_tokens.permissions) WHERE type = 'text' AND value LIKE ${like}) ` +
      'ELSE 0 END',
  ]
}

/**
 * The system-data statements for a collection or form that a migration removes or renames,
 * placed before its `DROP`/`RENAME` statements:
 * - always one queued purge of `<host>:all` (a separate statement, first);
 * - a removed collection: redirects to its paths and the paths themselves become 410s, its
 *   path, media-usage and counter rows go (role permissions and audit rows stay; doctor lists
 *   them);
 * - a renamed collection: its path, media-usage and counter rows follow it, then its
 *   permissions;
 * - a renamed form: its `forms.<name>.` permissions.
 *
 * `counters: false` leaves the counter rows out: these statements run before the migration's
 * `CREATE TABLE`s, so in the migration that creates `np_counters` it does not exist yet (and is
 * then filled under the new names).
 */
export function cleanupStatements(
  kind: 'removed' | 'renamed',
  target: CleanupTarget,
  opts: { host: string; now: string; counters?: boolean },
): string[] {
  const out = [purgeAllStatement(opts.host, opts.now)]
  const name = sqlString(target.name)
  const counters = opts.counters !== false
  if (kind === 'removed') {
    if (target.type === 'collection') {
      const paths = `SELECT path FROM np_entry_paths WHERE collection = ${name}`
      out.push(
        `UPDATE np_redirects SET to_path = NULL, code = 410 WHERE to_path IN (${paths})`,
        `INSERT OR REPLACE INTO np_redirects (from_path, to_path, code, created_at, source) SELECT path, NULL, 410, ${sqlString(opts.now)}, 'auto' FROM np_entry_paths WHERE collection = ${name}`,
        `DELETE FROM np_entry_paths WHERE collection = ${name}`,
        `DELETE FROM np_media_usage WHERE collection = ${name}`,
      )
      if (counters) {
        out.push(
          `DELETE FROM np_counters WHERE collection = ${name}`,
          `DELETE FROM np_counter_recounts WHERE collection = ${name}`,
        )
      }
    }
    return out
  }
  const to = target.to
  if (to === undefined) throw new Error(`cleanupStatements: renamed ${target.name} needs "to"`)
  if (target.type === 'collection') {
    out.push(
      `UPDATE np_entry_paths SET collection = ${sqlString(to)} WHERE collection = ${name}`,
      `UPDATE np_media_usage SET collection = ${sqlString(to)} WHERE collection = ${name}`,
      ...(counters
        ? [
            // A recount in progress goes on under the new name, with its `~<key>` rows.
            `UPDATE np_counters SET collection = ${sqlString(to)} WHERE collection = ${name}`,
            `UPDATE np_counter_recounts SET collection = ${sqlString(to)} WHERE collection = ${name}`,
          ]
        : []),
      ...permissionRewrite(`${target.name}.`, `${to}.`),
    )
  } else {
    out.push(...permissionRewrite(`forms.${target.name}.`, `forms.${to}.`))
  }
  return out
}
