import type { ResolvedConfig } from '../content/resolve'
import { fieldColumns, index, type TableSpec, text } from '../schema/model'
import type { ResolvedForm } from './define'

/**
 * The table of a form: the submission columns, then one column per field (mapped as content
 * fields are; an attachments field is one TEXT column of JSON), indexed for the newest-first
 * inbox, with or without a status filter (so a page of it reads its own rows, not every
 * submission in the status).
 */
export function formTable(form: ResolvedForm): TableSpec {
  const { table } = form
  return {
    name: table,
    kind: 'table',
    columns: [
      text('id', true),
      text('created_at', true),
      text('status', true),
      text('note'),
      text('page'),
      text('country'),
      ...Object.entries(form.fields).flatMap(([name, field]) =>
        // An attachments field: one JSON list of its stored files.
        field.kind === 'attachments' ? [text(name)] : fieldColumns(name, field),
      ),
    ],
    primaryKey: ['id'],
    indexes: [
      index(table, ['created_at', 'id'], false),
      index(table, ['status', 'created_at', 'id'], false),
    ],
  }
}

/** The tables of every form, in config order. */
export function formTables(config: ResolvedConfig): TableSpec[] {
  return [...config.forms.values()].map(formTable)
}

/**
 * The attachment uploads of public forms still on their way (`np_form_uploads_pending`, in
 * `DB_AUX`): one row per ticket, keyed by the submission id its files are stored under, with
 * the SHA-256 of the ticket. The submission deletes it in its write batch; an expired one is
 * swept with its objects (`sweepExpiredFormUploads`).
 */
export function formSystemTables(): TableSpec[] {
  return [
    {
      name: 'np_form_uploads_pending',
      kind: 'table',
      columns: [
        text('submission_id', true),
        text('form', true),
        text('ticket_hash', true),
        text('expires_at', true),
      ],
      primaryKey: ['submission_id'],
      indexes: [index('np_form_uploads_pending', ['expires_at'], false)],
    },
  ]
}
