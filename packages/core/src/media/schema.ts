import { type ColumnSpec, index, type TableSpec, text } from '../schema/model'

const int = (name: string): ColumnSpec => ({ name, type: 'INTEGER' })

/**
 * The media library (`np_media`), where each item is used (`np_media_usage`) and the uploads
 * still on their way (`np_media_pending`).
 */
export function mediaSystemTables(): TableSpec[] {
  return [
    {
      name: 'np_media',
      kind: 'table',
      columns: [
        text('id', true),
        text('kind', true),
        text('mime', true),
        text('filename'),
        int('size'),
        int('width'),
        int('height'),
        // JSON `[{ width, height, key, size, mime }]`, sorted by width.
        text('variants'),
        text('file_key'),
        // JSON locale → alt text.
        text('alt'),
        // foldText(filename + ' ' + alt values), for `?q=`.
        text('search'),
        text('created_by'),
        text('created_at'),
        text('updated_at'),
      ],
      primaryKey: ['id'],
      indexes: [index('np_media', ['created_at', 'id'], false)],
    },
    {
      name: 'np_media_usage',
      kind: 'table',
      columns: [text('media_id', true), text('collection', true), text('entry_id', true)],
      primaryKey: ['media_id', 'collection', 'entry_id'],
      indexes: [index('np_media_usage', ['collection', 'entry_id'], false)],
    },
    {
      // Uploads whose files are on their way (ticketed PUTs), until completed or swept.
      name: 'np_media_pending',
      kind: 'table',
      columns: [
        text('id', true),
        // JSON array of the R2 keys its files are written to.
        text('keys', true),
        // JSON: the record to insert on completion, without id, author and timestamps.
        text('record', true),
        text('actor'),
        text('expires_at', true),
      ],
      primaryKey: ['id'],
      indexes: [index('np_media_pending', ['expires_at'], false)],
    },
  ]
}
