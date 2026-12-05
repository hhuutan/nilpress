import type { VNode } from 'preact'
import { t } from '../lib/i18n'
import { Button } from './Button'
import { Icon } from './Icon'

/** "1-20 of 24" with Previous and Next. `total` may be omitted when it is unknown. */
export function Pagination(props: {
  from: number
  to: number
  total?: number
  hasPrev: boolean
  hasNext: boolean
  onPrev: () => void
  onNext: () => void
}): VNode {
  const range = `${props.from}–${props.to}`
  return (
    <nav class="pager" aria-label={t('pagination.label')}>
      <span>
        {props.total === undefined ? range : t('pagination.range', { range, total: props.total })}
      </span>
      <span class="actions">
        <Button disabled={!props.hasPrev} onClick={props.onPrev}>
          <Icon name="chevron-left" />
          {t('pagination.prev')}
        </Button>
        <Button disabled={!props.hasNext} onClick={props.onNext}>
          {t('pagination.next')}
          <Icon name="chevron-right" />
        </Button>
      </span>
    </nav>
  )
}
