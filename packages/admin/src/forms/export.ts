import { getTextPage } from '../lib/api'

/**
 * Exports a form's submissions (of one `status`, or all when ''): requests the CSV in cursor
 * pages, one after the other, reporting the rows received so far, then joins them into one Blob
 * and downloads it as `<form>.csv`. The first page carries the BOM and header; later pages only rows.
 */
export async function exportCsv(
  form: string,
  status: string,
  onProgress: (rows: number) => void,
): Promise<Blob> {
  const path = `/forms/${encodeURIComponent(form)}/export.csv`
  const parts: ArrayBuffer[] = []
  let cursor: string | null = null
  let rows = 0
  do {
    const page = await getTextPage(path, {
      status: status === '' ? undefined : status,
      cursor: cursor ?? undefined,
    })
    parts.push(page.data)
    rows += page.rows
    onProgress(rows)
    cursor = page.next
  } while (cursor !== null)
  const blob = new Blob(parts, { type: 'text/csv;charset=utf-8' })
  const href = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = href
  a.download = `${form}.csv`
  document.body.append(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(href)
  return blob
}
