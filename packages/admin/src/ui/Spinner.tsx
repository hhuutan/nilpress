import type { VNode } from 'preact'
import { t } from '../lib/i18n'

/** A loading indicator that announces itself. */
export function Spinner(props: { label?: string }): VNode {
  return <span class="spinner" role="status" aria-label={props.label ?? t('common.loading')} />
}

/** A centered spinner for a screen that is loading. */
export function PageLoading(): VNode {
  return (
    <div class="page-loading">
      <Spinner />
    </div>
  )
}
