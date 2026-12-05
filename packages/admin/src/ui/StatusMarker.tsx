import type { LocaleStatus } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { t } from '../lib/i18n'

const CLASS: Record<LocaleStatus | 'empty', string> = {
  published: 'st--live',
  changed: 'st--changed',
  draft: 'st--draft',
  empty: 'st--empty',
}

/** The marker class of a status: `st--live`, `st--changed`, `st--draft` or `st--empty`. */
export function statusClass(status: LocaleStatus | 'empty'): string {
  return CLASS[status]
}

/**
 * A language's status: a square marker, the language code and a word (never color alone).
 * Filled is published, half is changed, hollow is draft, dashed is empty.
 */
export function StatusMarker(props: { locale: string; status: LocaleStatus | 'empty' }): VNode {
  return (
    <span class={`st ${CLASS[props.status]}`}>
      <b>{props.locale.toUpperCase()}</b>
      {t(`status.${props.status}`)}
    </span>
  )
}
