import type { VNode } from 'preact'
import { t } from '../lib/i18n'
import { Link } from '../lib/router'
import { me } from '../lib/session'
import { Icon } from './Icon'

function roleName(): string {
  const key = me.value?.user.roles[0] ?? ''
  return key === '' ? '' : key.charAt(0).toLocaleUpperCase() + key.slice(1)
}

/** The 403 screen: names the area, the missing permission and who to ask. */
export function Forbidden(props: { area: string; action?: string; permission?: string }): VNode {
  const role = roleName()
  const body =
    props.permission === undefined || props.action === undefined
      ? t('forbidden.body_generic', { role })
      : t('forbidden.body', { action: props.action, permission: props.permission, role })
  return (
    <main class="forbidden" id="main">
      <Icon name="lock" />
      <h1>{t('forbidden.title', { area: props.area })}</h1>
      <p>{body}</p>
      <div class="actions">
        <Link class="btn btn--primary" to="">
          {t('forbidden.back')}
        </Link>
      </div>
    </main>
  )
}
