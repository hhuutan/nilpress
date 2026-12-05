import type { VNode } from 'preact'
import { dateTime } from '../lib/format'
import { t } from '../lib/i18n'
import { schema } from '../lib/session'
import { Icon } from '../ui/Icon'

/**
 * Warns when public pages can lag: the last cache purge failed, or purging is not set up and
 * pages are cached for a short time instead. Shows nothing otherwise.
 */
export function CacheBanner(): VNode | null {
  const cache = schema.value?.cache
  if (cache === undefined) return null
  if (cache.lastFailure !== null) {
    return (
      <div class="banner" role="status">
        <Icon name="alert" />
        <p>
          <b>{t('cache.failed_title', { date: dateTime(cache.lastFailure.at) })}</b>{' '}
          {t('cache.failed_body', { status: cache.lastFailure.status })}
        </p>
      </div>
    )
  }
  if (cache.mode === 'short-ttl') {
    return (
      <div class="banner" role="status">
        <Icon name="clock" />
        <p>
          <b>{t('cache.short_title')}</b> {t('cache.short_body')}
        </p>
      </div>
    )
  }
  return null
}
