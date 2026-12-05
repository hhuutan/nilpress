import { type ColumnSpec, type IndexSpec, index, type TableSpec, text } from '../schema/model'

const int = (name: string) => ({ name, type: 'INTEGER' as const })

function table(
  name: string,
  columns: ColumnSpec[],
  primaryKey: string[],
  indexes: IndexSpec[] = [],
): TableSpec {
  return { name, kind: 'table', columns, primaryKey, indexes }
}

/** Fixed system tables for users, roles, sessions, tokens, passkeys and the site secret. */
export function systemSchema(): TableSpec[] {
  return [
    table(
      'np_users',
      [
        text('id', true),
        text('email', true),
        text('name'),
        text('password_hash'),
        int('disabled'),
        text('created_at'),
        text('updated_at'),
      ],
      ['id'],
      [index('np_users', ['email'], true)],
    ),
    table(
      'np_roles',
      [text('id', true), text('name'), int('builtin'), text('created_at'), text('updated_at')],
      ['id'],
    ),
    table(
      'np_role_permissions',
      [text('role_id', true), text('permission', true)],
      ['role_id', 'permission'],
    ),
    table(
      'np_user_roles',
      [text('user_id', true), text('role_id', true)],
      ['user_id', 'role_id'],
      [index('np_user_roles', ['role_id'], false)],
    ),
    table(
      'np_sessions',
      [
        text('token_hash', true),
        text('user_id', true),
        text('created_at'),
        text('last_seen_at'),
        text('expires_at'),
        text('absolute_expires_at'),
      ],
      ['token_hash'],
      [index('np_sessions', ['user_id'], false), index('np_sessions', ['expires_at'], false)],
    ),
    table(
      'np_login_attempts',
      [text('key', true), int('failures'), text('window_start'), text('locked_until')],
      ['key'],
    ),
    table(
      'np_api_tokens',
      [
        text('id', true),
        text('user_id', true),
        text('name'),
        text('secret_hash', true),
        text('permissions'),
        text('created_at'),
        text('expires_at'),
        text('revoked_at'),
      ],
      ['id'],
      [index('np_api_tokens', ['user_id'], false)],
    ),
    table(
      'np_passkeys',
      [
        text('id', true),
        text('user_id', true),
        text('public_key', true),
        int('alg'),
        int('counter'),
        text('name'),
        text('created_at'),
        text('last_used_at'),
      ],
      ['id'],
      [index('np_passkeys', ['user_id'], false)],
    ),
    table(
      'np_webauthn_challenges',
      [text('challenge', true), text('user_id'), text('kind', true), text('expires_at', true)],
      ['challenge'],
      [index('np_webauthn_challenges', ['expires_at'], false)],
    ),
    // The per-site secret (`site-secret.ts`): one row, `id = 'site'`, 32 random bytes in hex.
    table('np_secrets', [text('id', true), text('value', true)], ['id']),
  ]
}
