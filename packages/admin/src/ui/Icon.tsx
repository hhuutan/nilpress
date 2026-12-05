import type { VNode } from 'preact'
import { ICONS } from './icon-data'

export type IconName = keyof typeof ICONS

/** One icon from the inline sprite (`IconSprite` must be on the page). Decorative: hidden from readers. */
export function Icon(props: { name: IconName; small?: boolean; class?: string }): VNode {
  const cls = ['i', props.small === true ? 'i--sm' : '', props.class ?? '']
    .filter(Boolean)
    .join(' ')
  return (
    <svg class={cls} aria-hidden="true" focusable="false">
      <use href={`#i-${props.name}`} />
    </svg>
  )
}

const SPRITE = Object.entries(ICONS)
  .map(([name, inner]) => `<symbol id="i-${name}" viewBox="0 0 24 24">${inner}</symbol>`)
  .join('')

/** The sprite of every icon, rendered once at the root of the app. */
export function IconSprite(): VNode {
  return (
    <svg
      class="sprite"
      aria-hidden="true"
      focusable="false"
      dangerouslySetInnerHTML={{ __html: SPRITE }}
    />
  )
}
