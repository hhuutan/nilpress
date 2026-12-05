import type { VNode } from 'preact'
import { t } from '../lib/i18n'
import { Link } from '../lib/router'

/** An admin URL that matches no screen. */
export function NotFound(): VNode {
  return (
    <main class="forbidden" id="main">
      <h1>{t('notfound.title')}</h1>
      <p>{t('notfound.body')}</p>
      <div class="actions">
        <Link class="btn btn--primary" to="">
          {t('forbidden.back')}
        </Link>
      </div>
    </main>
  )
}
