import type { AdminCollection } from '@nilpress/core/shared'
import type { ComponentChildren, VNode } from 'preact'
import { label, t } from '../lib/i18n'
import { can } from '../lib/perms'
import { Link, useRoute } from '../lib/router'
import { schema } from '../lib/session'
import { Icon, type IconName } from '../ui/Icon'
import { formCounts, reviewCount } from './store'

/** Content reads in the admin are draft reads, which need `update` or `publish` (ruling R10). */
export function canEditContent(col: AdminCollection): boolean {
  return can(col.access.update) || can(col.access.publish)
}

/** Whether the caller can publish in any collection: the Review queue is theirs. */
export function canReview(): boolean {
  return (schema.value?.collections ?? []).some((c) => can(c.access.publish))
}

function current(path: string, to: string): boolean {
  if (to === '') return path === ''
  return path === to || path.startsWith(`${to}/`)
}

function Item(props: {
  to: string
  icon: IconName
  path: string
  children: ComponentChildren
  aside?: ComponentChildren
}): VNode {
  const active = current(props.path, props.to)
  return (
    <Link to={props.to} aria-current={active ? 'page' : undefined}>
      <Icon name={props.icon} />
      {props.children}
      {props.aside}
    </Link>
  )
}

function Group(props: { label?: string; children: ComponentChildren }): VNode {
  return (
    <div class="nav__group">
      {props.label !== undefined && <div class="nav__label">{props.label}</div>}
      {props.children}
    </div>
  )
}

/** The sidebar navigation, in its designed order, shaped by what the caller may use. */
export function Nav(): VNode {
  const { path } = useRoute()
  const s = schema.value
  const collections = (s?.collections ?? []).filter((c) => c.builtin === null && canEditContent(c))
  const forms = s?.forms ?? []
  const hasTheme = (s?.collections ?? []).some((c) => c.builtin === 'theme')
  const media = can('media.read')
  const review = reviewCount.value
  const counts = formCounts.value
  const admin = can('users.manage') || can('roles.manage') || can('audit.view')

  return (
    <nav class="nav" aria-label={t('nav.main')}>
      <Group>
        <Item to="" icon="home" path={path}>
          {t('nav.dashboard')}
        </Item>
        {canReview() && (
          <Item
            to="reviews"
            icon="review"
            path={path}
            aside={
              review !== null && review > 0 ? (
                <span class="count count--quiet">{review}</span>
              ) : undefined
            }
          >
            {t('nav.review')}
          </Item>
        )}
      </Group>

      {(collections.length > 0 || media) && (
        <Group label={t('nav.content')}>
          {collections.map((col) => (
            <Item
              key={col.name}
              to={`content/${col.name}`}
              icon={col.singleton ? 'file' : 'folder'}
              path={path}
              aside={col.singleton ? <span class="nav__hint">{t('nav.single')}</span> : undefined}
            >
              {label(col.label)}
            </Item>
          ))}
          {collections.length > 0 && media && <div class="nav__rule" aria-hidden="true" />}
          {media && (
            <Item to="media" icon="image" path={path}>
              {t('nav.media')}
            </Item>
          )}
        </Group>
      )}

      {forms.length > 0 && (
        <Group label={t('nav.forms')}>
          {forms.map((form) => {
            const n = counts[form.name] ?? 0
            return (
              <Item
                key={form.name}
                to={`forms/${form.name}`}
                icon="inbox"
                path={path}
                aside={n > 0 ? <span class="count">{n}</span> : undefined}
              >
                {label(form.label)}
              </Item>
            )
          })}
        </Group>
      )}

      {can('settings.manage') && (
        <Group label={t('nav.settings')}>
          <Item to="settings/site" icon="sliders" path={path}>
            {t('nav.site_settings')}
          </Item>
          {hasTheme && (
            <Item to="settings/theme" icon="palette" path={path}>
              {t('nav.theme')}
            </Item>
          )}
          <Item to="settings/redirects" icon="redirect" path={path}>
            {t('nav.redirects')}
          </Item>
        </Group>
      )}

      {admin && (
        <Group label={t('nav.admin')}>
          {can('users.manage') && (
            <Item to="users" icon="users" path={path}>
              {t('nav.users')}
            </Item>
          )}
          {can('roles.manage') && (
            <Item to="roles" icon="shield" path={path}>
              {t('nav.roles')}
            </Item>
          )}
          {can('audit.view') && (
            <Item to="audit" icon="list" path={path}>
              {t('nav.audit')}
            </Item>
          )}
        </Group>
      )}
    </nav>
  )
}
