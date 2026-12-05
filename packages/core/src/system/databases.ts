import { ApiError } from '../api/errors'
import type { NilpressEnv } from '../app'
import type { ResolvedConfig } from '../content/resolve'

/** The D1 database a table lives in: `DB` (`main`) or, with `auxDatabase`, `DB_AUX` (`aux`). */
export type TableDb = 'main' | 'aux'

/** The system tables of `DB_AUX`: written by anonymous traffic or churned by the cron. */
const AUX_SYSTEM_TABLES: ReadonlySet<string> = new Set([
  'np_login_attempts',
  'np_webauthn_challenges',
  'np_purge_queue',
  'np_jobs',
  'np_deliveries',
  'np_form_uploads_pending',
])

/**
 * Whether a table belongs in `DB_AUX` when `auxDatabase` is on: every form-submission table
 * (`f_*`), `np_login_attempts`, `np_webauthn_challenges`, `np_purge_queue`,
 * `np_form_uploads_pending`, `np_jobs` and `np_deliveries`. Nothing joins one of them with a table of `DB`.
 */
export const isAuxTable = (name: string): boolean =>
  name.startsWith('f_') || AUX_SYSTEM_TABLES.has(name)

/** The startup problem of a config with `auxDatabase` and a Worker without `DB_AUX`. */
export const AUX_DATABASE_MISSING = 'auxDatabase is on but the DB_AUX binding is missing'

/** The content database and the database of the anonymous, high-churn tables. */
export type Databases = { main: D1Database; aux: D1Database }

/**
 * The databases of a request or a cron run: `aux` is `env.DB_AUX` with `auxDatabase`, else
 * `env.DB`. With `auxDatabase` and no `DB_AUX` binding it throws (a 500 carrying
 * `AUX_DATABASE_MISSING`), never falling back to `DB`.
 */
export function databasesFor(
  config: ResolvedConfig,
  env: Pick<NilpressEnv, 'DB' | 'DB_AUX'>,
): Databases {
  if (!config.auxDatabase) return { main: env.DB, aux: env.DB }
  if (env.DB_AUX === undefined || env.DB_AUX === null) {
    throw new ApiError('internal', AUX_DATABASE_MISSING)
  }
  return { main: env.DB, aux: env.DB_AUX }
}
