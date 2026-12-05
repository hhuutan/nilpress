import { post, putBlob } from '../lib/api'
import type { MediaItem } from './mediaIndex'

/** What the upload queue sends: a photo as compressed variants, or a file as chosen. */
export type QueuedFile =
  | {
      kind: 'image'
      /** The name to show; its extension names the variants' type (`photo.webp`). */
      filename: string
      /** The width and height of the largest variant. */
      width: number
      height: number
      alt: Record<string, string>
      variants: { width: number; blob: Blob }[]
    }
  | { kind: 'file'; file: File }

type Ticket = { id: string; ticket: string; files: { name: string; url: string }[] }

/**
 * Uploads `item` in three steps: a ticket (`POST /media/uploads`), one raw PUT per variant or
 * file with that ticket, then `POST /media/uploads/:id/complete`. `onProgress` gets the share
 * of all bytes sent (0 to 1).
 */
export async function uploadMedia(
  item: QueuedFile,
  onProgress: (fraction: number) => void,
): Promise<MediaItem> {
  // The ticket lists an image's files by ascending width.
  const variants = item.kind === 'image' ? [...item.variants].sort((a, b) => a.width - b.width) : []
  const blobs = item.kind === 'image' ? variants.map((v) => v.blob) : [item.file]
  const declared =
    item.kind === 'image'
      ? {
          kind: 'image',
          width: item.width,
          height: item.height,
          filename: item.filename,
          alt: item.alt,
          variants: variants.map((v) => ({ width: v.width, size: v.blob.size })),
        }
      : {
          kind: 'file',
          filename: item.file.name,
          size: item.file.size,
          ...(item.file.type === '' ? {} : { type: item.file.type }),
        }
  const ticket = await post<Ticket>('/media/uploads', declared)
  if (ticket.files.length !== blobs.length) throw new Error('The upload ticket lists other files')
  const total = blobs.reduce((sum, b) => sum + b.size, 0)
  let sent = 0
  for (const [i, file] of ticket.files.entries()) {
    const blob = blobs[i] as Blob
    await putBlob(file.url, blob, { 'x-nilpress-ticket': ticket.ticket }, (fraction) =>
      onProgress(total === 0 ? 0 : (sent + fraction * blob.size) / total),
    )
    sent += blob.size
  }
  onProgress(1)
  return post<MediaItem>(`/media/uploads/${ticket.id}/complete`, { ticket: ticket.ticket })
}
