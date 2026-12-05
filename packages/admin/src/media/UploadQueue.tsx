import type { VNode } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { ApiFailure, patch } from '../lib/api'
import { t } from '../lib/i18n'
import { nfc } from '../lib/text'
import { Button, Icon, showToast } from '../ui'
import type { MediaItem } from './mediaIndex'
import { type QueuedFile, uploadMedia } from './upload'
import { contentLocales, formatBytes, languageName } from './util'

type Status = 'waiting' | 'working' | 'done' | 'error'

type Entry = {
  key: number
  file: File
  isImage: boolean
  status: Status
  phase: 'compressing' | 'uploading'
  progress: number
  error: string | null
  alt: Record<string, string>
  /** The alt texts the server holds for a finished upload. */
  savedAlt: Record<string, string>
  summary: string | null
  preview: string | null
}

const IMAGE_NAME = /\.(jpe?g|png|webp|gif|avif|heic|heif|bmp|tiff?)$/i

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_NAME.test(file.name)
}

function stem(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

/** The localized message for a failed compression or upload. */
function failureMessage(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (error instanceof ApiFailure) {
    if (error.status === 413 || error.code === 'payload_too_large') return t('media.error.payload')
    if (error.status === 422) return t('media.error.invalid')
    if (error.status === 0) return t('error.network')
    if (error.status === 403) return t('error.forbidden')
    return t('error.generic')
  }
  if (code === 'decode_failed') return t('media.error.decode_failed')
  if (code === 'too_large') return t('media.error.too_large')
  return t('error.generic')
}

function previewOf(file: File): string | null {
  try {
    return URL.createObjectURL(file)
  } catch {
    return null
  }
}

export type UploadQueueProps = {
  /** `image` takes photos only; `file` and `any` take everything (photos are compressed). */
  kind: 'image' | 'file' | 'any'
  /** The `accept` of the file chooser. */
  accept?: string | undefined
  /** An upload finished. */
  onUploaded: (item: MediaItem) => void
  /** The alt text of a finished upload was saved. */
  onUpdated?: (item: MediaItem) => void
}

/**
 * The upload queue: one file at a time, photos made smaller in the browser first (the `compress`
 * chunk loads on the first photo), progress per file, alt text per content language, retry per
 * item and localized errors. A finished upload keeps its alt fields: editing saves with PATCH.
 */
export function UploadQueue(props: UploadQueueProps): VNode {
  const locales = contentLocales()
  const [entries, setEntries] = useState<Entry[]>([])
  const latest = useRef<Entry[]>([])
  const running = useRef(false)
  const keys = useRef(0)
  const callbacks = useRef(props)
  callbacks.current = props

  const commit = (fn: (list: Entry[]) => Entry[]) => {
    latest.current = fn(latest.current)
    setEntries(latest.current)
  }
  const patchEntry = (key: number, change: Partial<Entry>) =>
    commit((list) => list.map((e) => (e.key === key ? { ...e, ...change } : e)))

  const add = (files: FileList | File[] | null) => {
    if (files === null) return
    const fresh: Entry[] = []
    for (const file of Array.from(files)) {
      const isImage = isImageFile(file)
      if (props.kind === 'image' && !isImage) continue
      fresh.push({
        key: ++keys.current,
        file,
        isImage,
        status: 'waiting',
        phase: 'compressing',
        progress: 0,
        error: null,
        alt: {},
        savedAlt: {},
        summary: null,
        preview: isImage ? previewOf(file) : null,
      })
    }
    if (fresh.length > 0) commit((list) => [...list, ...fresh])
  }

  const remove = (key: number) => {
    const gone = latest.current.find((e) => e.key === key)
    if (gone?.preview) URL.revokeObjectURL(gone.preview)
    commit((list) => list.filter((e) => e.key !== key))
  }

  async function altPatch(key: number, media: MediaItem): Promise<void> {
    const entry = latest.current.find((e) => e.key === key)
    if (entry === undefined) return
    const alt = Object.fromEntries(locales.map((l) => [l, nfc(entry.alt[l] ?? '').trim()]))
    const same = locales.every((l) => (alt[l] ?? '') === (entry.savedAlt[l] ?? ''))
    if (same) return
    try {
      const updated = await patch<MediaItem>(`/media/${media.id}`, { alt })
      patchEntry(key, { savedAlt: alt })
      callbacks.current.onUpdated?.(updated)
    } catch (error) {
      showToast({ kind: 'error', message: failureMessage(error) })
    }
  }

  const media = useRef(new Map<number, MediaItem>())

  async function process(entry: Entry): Promise<void> {
    let queued: QueuedFile
    let summary: string
    let sentAlt: Record<string, string> = {}
    try {
      if (entry.isImage) {
        patchEntry(entry.key, { status: 'working', phase: 'compressing', error: null })
        const { compressImage } = await import('./compress')
        const out = await compressImage(entry.file)
        const ext = out.type === 'image/webp' ? 'webp' : 'jpg'
        const current = latest.current.find((e) => e.key === entry.key)
        sentAlt = Object.fromEntries(locales.map((l) => [l, nfc(current?.alt[l] ?? '').trim()]))
        queued = {
          kind: 'image',
          filename: `${stem(entry.file.name)}.${ext}`,
          width: out.width,
          height: out.height,
          alt: sentAlt,
          variants: out.variants,
        }
        const total = out.variants.reduce((sum, v) => sum + v.blob.size, 0)
        summary = t('media.uploaded_image', {
          from: formatBytes(entry.file.size),
          count: out.variants.length,
          to: formatBytes(total),
        })
      } else {
        queued = { kind: 'file', file: entry.file }
        summary = t('media.uploaded_file', { size: formatBytes(entry.file.size) })
      }
      patchEntry(entry.key, { status: 'working', phase: 'uploading', progress: 0 })
      const item = await uploadMedia(queued, (fraction) =>
        patchEntry(entry.key, { progress: fraction }),
      )
      media.current.set(entry.key, item)
      running.current = false
      patchEntry(entry.key, { status: 'done', summary, savedAlt: sentAlt, progress: 1 })
      callbacks.current.onUploaded(item)
      // Alt text typed while the file was on its way.
      void altPatch(entry.key, item)
    } catch (error) {
      running.current = false
      patchEntry(entry.key, { status: 'error', error: failureMessage(error) })
    }
  }

  // One at a time, in order.
  useEffect(() => {
    if (running.current) return
    const next = entries.find((e) => e.status === 'waiting')
    if (next === undefined) return
    running.current = true
    void process(next)
  }, [entries])

  useEffect(
    () => () => {
      for (const e of latest.current) if (e.preview) URL.revokeObjectURL(e.preview)
    },
    [],
  )

  const done = entries.filter((e) => e.status === 'done').length
  const accept = props.accept ?? (props.kind === 'image' ? 'image/*' : undefined)

  return (
    <div class="upload">
      <label
        class="dropzone"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          add(e.dataTransfer?.files ?? null)
        }}
      >
        <Icon name="upload" />
        <span>
          <b>{t(props.kind === 'image' ? 'media.dropzone_photos' : 'media.dropzone_title')}</b>
          <br />
          {t('media.dropzone_body')}
        </span>
        <input
          class="sr"
          type="file"
          multiple
          accept={accept}
          onChange={(e) => {
            const input = e.currentTarget as HTMLInputElement
            add(input.files)
            // The same file can be chosen again.
            try {
              input.value = ''
            } catch {
              // Not every environment lets the value be reset.
            }
          }}
        />
      </label>
      {entries.length > 0 && (
        <div class="queue">
          <div class="queue__head">
            <span>
              {entries.length === 1
                ? t('media.queue_file')
                : t('media.queue_files', { count: entries.length })}
            </span>
            <span class="muted" role="status">
              {t('media.queue_done', { done, total: entries.length })}
            </span>
          </div>
          {entries.map((e) => (
            <QueueItem
              key={e.key}
              entry={e}
              locales={locales}
              onAlt={(locale, value) => patchEntry(e.key, { alt: { ...e.alt, [locale]: value } })}
              onSaveAlt={() => {
                const item = media.current.get(e.key)
                if (e.status === 'done' && item !== undefined) void altPatch(e.key, item)
              }}
              onRetry={() => patchEntry(e.key, { status: 'waiting', error: null })}
              onRemove={() => remove(e.key)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function QueueItem(props: {
  entry: Entry
  locales: string[]
  onAlt: (locale: string, value: string) => void
  onSaveAlt: () => void
  onRetry: () => void
  onRemove: () => void
}): VNode {
  const { entry } = props
  const failed = entry.status === 'error'
  let meta: string
  if (failed) meta = entry.error ?? ''
  else if (entry.status === 'done') meta = entry.summary ?? ''
  else if (entry.status === 'waiting') {
    meta = t(entry.isImage ? 'media.waiting_image' : 'media.waiting_file')
  } else if (entry.phase === 'compressing') meta = t('media.compressing')
  else meta = t('media.uploading', { percent: Math.round(entry.progress * 100) })
  return (
    <div class={`queue__item${failed ? ' queue__item--error' : ''}`}>
      {entry.preview !== null && !failed ? (
        <img class="queue__thumb" src={entry.preview} alt="" />
      ) : (
        <span class="queue__thumb" />
      )}
      <div>
        <div class="queue__name">{entry.file.name}</div>
        <div class="queue__meta">{meta}</div>
        {entry.status === 'working' && entry.phase === 'uploading' && (
          <progress
            class="progress"
            value={entry.progress}
            max={1}
            aria-label={t('media.upload_progress')}
          />
        )}
      </div>
      <div class="queue__act">
        {entry.status === 'done' && (
          <span class="queue__ok" role="img" aria-label={t('media.done_mark')}>
            <Icon name="check" />
          </span>
        )}
        {failed && <Button onClick={props.onRetry}>{t('media.retry')}</Button>}
        {(entry.status === 'waiting' || failed) && (
          <Button
            variant="ghost"
            icon
            aria-label={t('media.remove_queue')}
            onClick={props.onRemove}
          >
            <Icon name="x" />
          </Button>
        )}
      </div>
      {entry.isImage && !failed && (
        <div class="queue__alt">
          {props.locales.map((l) => (
            <div class="affix" key={l}>
              <span class="affix__pre">{l.toUpperCase()}</span>
              <input
                class="input"
                aria-label={t('media.alt_label', { language: languageName(l) })}
                placeholder={t('media.alt_placeholder')}
                value={entry.alt[l] ?? ''}
                onInput={(ev) => props.onAlt(l, (ev.currentTarget as HTMLInputElement).value)}
                onBlur={props.onSaveAlt}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
