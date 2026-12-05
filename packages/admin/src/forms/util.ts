import type { AdminField, AdminForm } from '@nilpress/core/shared'

export type Attachment = { n: number; mime: string; size: number; filename: string }

/** A submission as `GET /forms/:name/submissions` returns it. */
export type Submission = {
  id: string
  createdAt: string
  status: string
  note: string | null
  page: string | null
  country: string | null
  data: Record<string, unknown>
}

export type Page = { items: Submission[]; next: string | null }

/** The dialable form of a phone value: digits with an optional leading `+`; '' when none remain. */
export function dialable(value: string): string {
  const digits = value.replace(/\D/g, '')
  if (digits === '') return ''
  return value.trim().startsWith('+') ? `+${digits}` : digits
}

export function attachmentsOf(value: unknown): Attachment[] {
  return Array.isArray(value) ? (value as Attachment[]) : []
}

export const isHeic = (mime: string) => /^image\/hei[cf]$/i.test(mime)

export const attachmentUrl = (form: string, id: string, field: string, n: number) =>
  `/api/v1/forms/${encodeURIComponent(form)}/submissions/${encodeURIComponent(id)}/files/${encodeURIComponent(field)}/${n}`

export function text(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.map(text).join(', ')
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** What a row shows: the first text answer as the title, short answers as the subline, the long answer as the preview. */
export function summarize(form: AdminForm, s: Submission) {
  const fields = form.fields.filter((f) => f.kind !== 'attachments')
  const title = fields.find((f) => f.kind === 'text' && f.format !== 'phone')
  const phone = fields.find((f) => f.format === 'phone')
  const message = fields.find((f) => f.kind === 'textarea')
  const sub: AdminField[] = fields.filter(
    (f) => f !== title && f !== message && f !== phone && f.kind !== 'textarea',
  )
  return {
    title: title === undefined ? '' : text(s.data[title.name]),
    sub: [phone, ...sub]
      .filter((f): f is AdminField => f !== undefined)
      .map((f) => text(s.data[f.name]))
      .filter((v) => v !== ''),
    message: message === undefined ? '' : text(s.data[message.name]),
    photos: form.fields.some(
      (f) => f.kind === 'attachments' && attachmentsOf(s.data[f.name]).length > 0,
    ),
  }
}
