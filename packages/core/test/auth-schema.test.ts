import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { systemSchema } from '../src/auth/schema'
import { ConfigError, resolveConfig } from '../src/content/resolve'
import { diffSnapshots } from '../src/schema/diff'
import { allTablesFor, schemaFor } from '../src/schema/model'
import { toSnapshot } from '../src/schema/snapshot'
import { applySchema } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SYSTEM = [
  'np_users',
  'np_roles',
  'np_role_permissions',
  'np_user_roles',
  'np_sessions',
  'np_login_attempts',
  'np_api_tokens',
  'np_passkeys',
  'np_webauthn_challenges',
  'np_secrets',
]
const cfg = resolveConfig(testConfig)
const problemsFor = (auth: object) => {
  try {
    resolveConfig({ ...testConfig, auth })
  } catch (e) {
    if (e instanceof ConfigError) return e.problems
    throw e
  }
  return []
}

describe('auth config', () => {
  it('applies defaults', () => {
    expect(cfg.auth).toEqual({ sessionIdleDays: 7, sessionMaxDays: 30 })
  })

  it('rejects invalid session lifetimes', () => {
    expect(problemsFor({ sessionIdleDays: 0 })).toHaveLength(1)
    expect(problemsFor({ sessionIdleDays: 40, sessionMaxDays: 30 })).toHaveLength(1)
  })
})

describe('system schema', () => {
  it('lists the system tables in order', () => {
    expect(systemSchema().map((t) => t.name)).toEqual(SYSTEM)
  })

  it('allTablesFor starts with the system tables', () => {
    const names = allTablesFor(cfg).map((t) => t.name)
    expect(names.slice(0, SYSTEM.length)).toEqual(SYSTEM)
    expect(names.length).toBe(22 + schemaFor(cfg).length)
  })

  it('applies twice without error', async () => {
    await applySchema(env.DB, cfg)
    await applySchema(env.DB, cfg)
  })

  it('diffs to exactly the system tables, non-destructively', () => {
    const plan = diffSnapshots(toSnapshot(schemaFor(cfg)), toSnapshot(allTablesFor(cfg)))
    expect(plan.destructive).toBe(false)
    const created = plan.statements.filter((s) => s.startsWith('CREATE TABLE'))
    expect(created).toHaveLength(22)
    for (const n of [
      ...SYSTEM,
      'np_entry_paths',
      'np_redirects',
      'np_purge_queue',
      'np_purge_failure',
      'np_purge_state',
      'np_audit_log',
      'np_media',
      'np_media_usage',
      'np_media_pending',
      'np_form_uploads_pending',
      'np_jobs',
      'np_deliveries',
    ])
      expect(created.some((s) => s.includes(n))).toBe(true)
  })
})
