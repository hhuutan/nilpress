import type { VNode } from 'preact'
import { useId, useState } from 'preact/hooks'
import { t } from '../lib/i18n'
import { can } from '../lib/perms'
import { Button, Dialog, EmptyState, Icon, PageLoading } from '../ui'
import { type MediaItem, useMediaIndex } from './mediaIndex'
import { Thumb } from './Thumb'
import { UploadQueue } from './UploadQueue'
import { useDebounced, useMediaList } from './useMediaList'

export type MediaPickerProps = {
  /** Only photos or only other files; both when omitted. */
  kind?: 'image' | 'file'
  /** Several items (checkboxes) or one (radio buttons). */
  many: boolean
  /** The most that can be added now (a field's free slots); no limit when omitted. */
  max?: number
  /** Ids that cannot be picked again (already in the field). */
  exclude?: readonly string[]
  onPick: (items: MediaItem[]) => void
  onClose: () => void
}

function titleKey(kind: MediaPickerProps['kind'], many: boolean): string {
  if (kind === 'image') return many ? 'media.pick_images' : 'media.pick_image'
  return many ? 'media.pick_files' : 'media.pick_file'
}

function addKey(kind: MediaPickerProps['kind'], count: number): string {
  if (kind === 'image') return count === 1 ? 'media.pick_add_photo' : 'media.pick_add_photos'
  return count === 1 ? 'media.pick_add_file' : 'media.pick_add_files'
}

/**
 * Picks media from the library: a dialog with search and "Load more", and an upload panel (the
 * new files are selected as they finish). `onPick` gets the chosen items in the order picked;
 * they are already in the media index.
 */
export function MediaPicker(props: MediaPickerProps): VNode {
  const { kind, many, max, onPick, onClose } = props
  const exclude = props.exclude ?? []
  const index = useMediaIndex()
  const group = useId()
  const [q, setQ] = useState('')
  const [uploading, setUploading] = useState(false)
  const [selected, setSelected] = useState<MediaItem[]>([])
  const list = useMediaList(kind, useDebounced(q.trim()))
  const slots = many ? (max ?? Number.POSITIVE_INFINITY) : 1
  const full = selected.length >= slots

  const toggle = (item: MediaItem) =>
    setSelected((prev) => {
      if (!many) return [item]
      if (prev.some((p) => p.id === item.id)) return prev.filter((p) => p.id !== item.id)
      return prev.length >= slots ? prev : [...prev, item]
    })

  const uploaded = (item: MediaItem) => {
    index.add([item])
    list.prepend(item)
    setSelected((prev) => (many ? (prev.length >= slots ? prev : [...prev, item]) : [item]))
  }

  const status =
    max === undefined
      ? t('media.pick_selected', { count: selected.length })
      : t('media.pick_status', { count: selected.length, more: Math.max(0, max - selected.length) })

  return (
    <Dialog
      title={t(titleKey(kind, many))}
      onClose={onClose}
      wide
      footer={
        <>
          {many && <span class="dialog__foot-start muted">{status}</span>}
          <Button onClick={onClose}>{t('action.cancel')}</Button>
          <Button
            variant="primary"
            disabled={selected.length === 0}
            onClick={() => onPick(selected)}
          >
            {many
              ? t(addKey(kind, selected.length), { count: selected.length })
              : t('media.choose')}
          </Button>
        </>
      }
    >
      <div class="toolbar toolbar--tight">
        <div class="search">
          <Icon name="search" />
          <label class="sr" for={`${group}-q`}>
            {t('media.search')}
          </label>
          <input
            class="input"
            id={`${group}-q`}
            type="search"
            placeholder={t('media.search_placeholder')}
            value={q}
            onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
          />
        </div>
        {can('media.upload') && (
          <Button aria-expanded={uploading} onClick={() => setUploading((v) => !v)}>
            <Icon name="upload" />
            {t('media.upload')}
          </Button>
        )}
      </div>
      {uploading && (
        <div class="pick-upload">
          <UploadQueue
            kind={kind ?? 'any'}
            onUploaded={uploaded}
            onUpdated={(item) => {
              index.add([item])
              list.replace(item)
              setSelected((prev) => prev.map((p) => (p.id === item.id ? item : p)))
            }}
          />
        </div>
      )}
      {list.loading ? (
        <PageLoading />
      ) : list.failed && list.items.length === 0 ? (
        <EmptyState
          icon="alert"
          title={t('error.generic')}
          action={<Button onClick={list.retry}>{t('media.retry')}</Button>}
        />
      ) : list.items.length === 0 ? (
        <EmptyState icon="image" title={t(q === '' ? 'media.empty' : 'media.no_match')} />
      ) : (
        <ul class="pick-grid">
          {list.items.map((item) => {
            const chosen = selected.some((s) => s.id === item.id)
            const taken = exclude.includes(item.id)
            return (
              <li key={item.id}>
                <label class="pick">
                  <input
                    type={many ? 'checkbox' : 'radio'}
                    name={group}
                    checked={chosen}
                    disabled={taken || (many && full && !chosen)}
                    onChange={() => toggle(item)}
                  />
                  <Thumb item={item} />
                  <span class="pick__name">{item.filename}</span>
                  {taken && <span class="pick__note muted">{t('media.pick_added')}</span>}
                </label>
              </li>
            )
          })}
        </ul>
      )}
      {list.hasMore && (
        <div class="load-more">
          <Button disabled={list.loadingMore} onClick={list.loadMore}>
            {t('media.load_more')}
          </Button>
        </div>
      )}
    </Dialog>
  )
}
