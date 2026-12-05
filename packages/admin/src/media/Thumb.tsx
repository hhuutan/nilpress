import type { VNode } from 'preact'
import { Icon } from '../ui'
import { type MediaItem, thumbUrl } from './mediaIndex'

/**
 * A lazy thumbnail: the smallest variant of an image (decorative, the name is shown beside it),
 * a file icon for other files. The URL always comes from the API.
 */
export function Thumb(props: { item: MediaItem; class?: string }): VNode {
  const extra = props.class === undefined ? '' : ` ${props.class}`
  if (props.item.kind === 'file') {
    return (
      <span class={`thumb__img thumb__img--file${extra}`}>
        <Icon name="file" />
      </span>
    )
  }
  return (
    <img
      class={`thumb__img${extra}`}
      src={thumbUrl(props.item)}
      alt=""
      loading="lazy"
      decoding="async"
    />
  )
}
