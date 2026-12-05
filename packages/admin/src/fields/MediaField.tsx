import type { VNode } from 'preact'
import { useState } from 'preact/hooks'
import { t } from '../lib/i18n'
import { MediaPicker } from '../media/MediaPicker'
import { type MediaItem, useMediaIndex } from '../media/mediaIndex'
import { Thumb } from '../media/Thumb'
import { formatBytes } from '../media/util'
import { Button, Field, Icon } from '../ui'
import { hintOf, labelOf } from './common'
import { RowActions } from './RowActions'
import { registerWidget, type WidgetProps } from './registry'

const DEFAULT_MAX_ITEMS = 100

/** The item for `id` as the index knows it, and whether the server said it is gone. */
function useItem(id: string | undefined): { item: MediaItem | undefined; gone: boolean } {
  const index = useMediaIndex()
  if (id === undefined) return { item: undefined, gone: false }
  index.ensure([id])
  return { item: index.items.value[id], gone: index.missing.value.has(id) }
}

function AltFlag(props: { item: MediaItem; locale: string }): VNode | null {
  if (props.item.kind !== 'image') return null
  const has = (props.item.alt[props.locale] ?? '').trim() !== ''
  return has ? (
    <span>
      <Icon name="check" small />
      {t('media.alt_ok')}
    </span>
  ) : (
    <span class="warn">
      <Icon name="alert" small />
      {t('media.alt_none')}
    </span>
  )
}

/** `image` and `file`: one item, with Choose / Replace and Remove. */
function SingleMedia(props: WidgetProps): VNode {
  const { field, value, onChange, error, disabled, locale } = props
  const id = typeof value === 'string' && value !== '' ? value : undefined
  const { item, gone } = useItem(id)
  const [picking, setPicking] = useState(false)
  const isFile = field.kind === 'file'
  const name = id === undefined ? '' : (item?.filename ?? id)
  let meta: string | VNode = ''
  if (id !== undefined) {
    if (gone) meta = t('media.unavailable')
    else if (item === undefined) meta = t('common.loading')
    else if (item.kind === 'file') meta = `${item.mime} · ${formatBytes(item.size)}`
    else meta = <AltFlag item={item} locale={locale} />
  }
  return (
    <Field label={labelOf(field)} required={field.required} hint={hintOf(field)} error={error}>
      {({ id: controlId, describedBy }) => (
        <>
          <fieldset
            class="media-field"
            id={controlId}
            aria-label={labelOf(field)}
            aria-describedby={describedBy}
          >
            {item !== undefined ? (
              <Thumb item={item} class="media-field__img" />
            ) : (
              <span class="media-field__img">
                <Icon name={isFile ? 'file' : 'image'} />
              </span>
            )}
            <div class="media-field__meta">
              {id !== undefined && <b>{name}</b>}
              {id === undefined ? (
                <span>{t(isFile ? 'media.no_file' : 'media.no_image')}</span>
              ) : (
                <span>{meta}</span>
              )}
            </div>
            <span class="actions">
              <Button disabled={disabled} onClick={() => setPicking(true)}>
                {t(id === undefined ? 'media.choose' : 'media.replace')}
              </Button>
              {id !== undefined && (
                <Button variant="ghost" disabled={disabled} onClick={() => onChange(null)}>
                  {t('action.remove')}
                </Button>
              )}
            </span>
          </fieldset>
          {picking && (
            <MediaPicker
              kind={isFile ? 'file' : 'image'}
              many={false}
              {...(id === undefined ? {} : { exclude: [id] })}
              onClose={() => setPicking(false)}
              onPick={(picked) => {
                setPicking(false)
                const first = picked[0]
                if (first !== undefined) onChange(first.id)
              }}
            />
          )}
        </>
      )}
    </Field>
  )
}

function GalleryItem(props: {
  id: string
  index: number
  count: number
  locale: string
  disabled: boolean
  onMove: (by: number) => void
  onRemove: () => void
}): VNode {
  const { item, gone } = useItem(props.id)
  return (
    <li class="thumb">
      {item !== undefined ? (
        <Thumb item={item} />
      ) : (
        <span class="thumb__img thumb__img--file">
          <Icon name="image" />
        </span>
      )}
      <div class="thumb__bar thumb__bar--edit">
        <span class="thumb__flags">
          {props.index === 0 && <b class="thumb__cover">{t('media.cover')}</b>}
          {item !== undefined && <AltFlag item={item} locale={props.locale} />}
          {gone && <span class="warn">{t('media.unavailable')}</span>}
        </span>
        <span class="thumb__tools">
          <RowActions
            name={item?.filename ?? `${t('media.photo')} ${props.index + 1}`}
            index={props.index}
            count={props.count}
            disabled={props.disabled}
            onMove={props.onMove}
            onRemove={props.onRemove}
          />
        </span>
      </div>
    </li>
  )
}

/** `images`: ordered, move buttons, "Cover" on the first, Add photos opens the picker. */
function MediaGallery(props: WidgetProps): VNode {
  const { field, value, onChange, error, disabled, locale } = props
  const ids = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
  const max = field.constraints.maxItems ?? DEFAULT_MAX_ITEMS
  const [picking, setPicking] = useState(false)
  const move = (from: number, by: number) => {
    const to = from + by
    if (to < 0 || to >= ids.length) return
    const next = [...ids]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved as string)
    onChange(next)
  }
  return (
    <Field
      label={labelOf(field)}
      required={field.required}
      hint={hintOf(field)}
      error={error}
      counter={ids.length > 0 ? `${ids.length} / ${max}` : undefined}
      counterWarn={ids.length > max}
    >
      {({ id, describedBy }) => (
        <>
          <ul
            class="thumbs thumbs--edit"
            id={id}
            aria-label={labelOf(field)}
            aria-describedby={describedBy}
          >
            {ids.map((mediaId, i) => (
              <GalleryItem
                key={mediaId}
                id={mediaId}
                index={i}
                count={ids.length}
                locale={locale}
                disabled={disabled}
                onMove={(by) => move(i, by)}
                onRemove={() => onChange(ids.filter((x) => x !== mediaId))}
              />
            ))}
            {!disabled && ids.length < max && (
              <li>
                <button type="button" class="thumb thumb--add" onClick={() => setPicking(true)}>
                  <Icon name="plus" />
                  {t('media.add_photos')}
                </button>
              </li>
            )}
          </ul>
          {picking && (
            <MediaPicker
              kind="image"
              many
              max={max - ids.length}
              exclude={ids}
              onClose={() => setPicking(false)}
              onPick={(picked) => {
                setPicking(false)
                if (picked.length > 0) onChange([...ids, ...picked.map((p) => p.id)])
              }}
            />
          )}
        </>
      )}
    </Field>
  )
}

/** The widget of `image`, `images` and `file` fields. */
export function MediaField(props: WidgetProps): VNode {
  return props.field.kind === 'images' ? <MediaGallery {...props} /> : <SingleMedia {...props} />
}

registerWidget('image', MediaField)
registerWidget('images', MediaField)
registerWidget('file', MediaField)
