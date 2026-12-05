import { index, type TableSpec, text } from '../schema/model'

/** The audit log table: one row per write or security-relevant event. */
export function auditSystemTables(): TableSpec[] {
  return [
    {
      name: 'np_audit_log',
      kind: 'table',
      columns: [
        text('id', true),
        text('at', true),
        text('actor'),
        text('action', true),
        text('target_type', true),
        text('target_id'),
        text('summary'),
      ],
      primaryKey: ['id'],
      indexes: [
        index('np_audit_log', ['at', 'id'], false),
        index('np_audit_log', ['target_type', 'target_id'], false),
      ],
    },
  ]
}
