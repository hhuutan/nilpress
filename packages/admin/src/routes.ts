import type { AdminCollection } from '@nilpress/core/shared'
import { type ComponentType, h } from 'preact'
import { AuditLog } from './admin/AuditLog'
import { Redirects } from './admin/Redirects'
import { Roles } from './admin/Roles'
import { Users } from './admin/Users'
import { AccountPage } from './auth/AccountPage'
import { LoginPage } from './auth/LoginPage'
import { CollectionList } from './content/CollectionList'
import { Dashboard } from './content/Dashboard'
import { EntryEditor } from './content/EntryEditor'
import { ReviewQueue } from './content/ReviewQueue'
import { SingletonEditor } from './content/SingletonEditor'
import { FormInbox } from './forms/FormInbox'
import { label, t } from './lib/i18n'
import { can } from './lib/perms'
import type { Params } from './lib/router'
import { schema } from './lib/session'
import { MediaLibrary } from './media/MediaLibrary'
import { canEditContent, canReview } from './shell/Nav'

export type RouteDef = {
  /** Relative to `/admin/`; `:name` segments become params. */
  pattern: string
  /** Shown without a session, outside the app frame. */
  public?: boolean
  /** Whether the signed-in caller may open it; a failing predicate renders the 403 screen. */
  allowed: (params: Params) => boolean
  /** The area named by the 403 screen. */
  area: (params: Params) => string
  /** The permission the 403 screen names, when one permission decides it. */
  needs?: () => { action: string; permission: string }
  component: ComponentType<{ params: Params }>
}

const anyone = () => true

function collectionOf(params: Params): AdminCollection | undefined {
  return schema.value?.collections.find((c) => c.name === params.collection)
}

/** Content routes need the collection to exist and the caller to hold `update` or `publish`. */
const contentAllowed = (params: Params): boolean => {
  const col = collectionOf(params)
  return col !== undefined && col.builtin === null && canEditContent(col)
}
const contentArea = (params: Params): string => {
  const col = collectionOf(params)
  return col === undefined ? t('nav.content') : label(col.label)
}

function perm(
  permission: string,
  key: string,
  areaKey: string,
  component: RouteDef['component'],
): Omit<RouteDef, 'pattern'> {
  return {
    allowed: () => can(permission),
    area: () => t(areaKey),
    needs: () => ({ action: t(`${key}.action`), permission: t(key) }),
    component,
  }
}

const formOf = (params: Params) => schema.value?.forms.find((f) => f.name === params.form)

const settings = (areaKey: string, component: RouteDef['component']) =>
  perm('settings.manage', 'perm.settings.manage', areaKey, component)

const SiteSettings: RouteDef['component'] = ({ params }) =>
  h(SingletonEditor, { params, builtin: 'site' })
const ThemeOptions: RouteDef['component'] = ({ params }) =>
  h(SingletonEditor, { params, builtin: 'theme' })

/**
 * Every route, first match wins (so `new` precedes `:id`). `allowed` only decides what the UI
 * shows; the API still enforces permissions.
 */
export const routes: RouteDef[] = [
  { pattern: 'login', public: true, allowed: anyone, area: () => '', component: LoginPage },
  { pattern: '', allowed: anyone, area: () => t('nav.dashboard'), component: Dashboard },
  {
    pattern: 'content/:collection',
    allowed: contentAllowed,
    area: contentArea,
    // Singletons open their editor; a list collection opens the list.
    component: ({ params }) =>
      collectionOf(params)?.singleton === true
        ? h(SingletonEditor, { params })
        : h(CollectionList, { params }),
  },
  // One component for both: a new entry keeps its editor when it takes its own address.
  ...['content/:collection/new', 'content/:collection/:id'].map(
    (pattern): RouteDef => ({
      pattern,
      allowed: contentAllowed,
      area: contentArea,
      component: EntryEditor,
    }),
  ),
  ...['forms/:form', 'forms/:form/:id'].map(
    (pattern): RouteDef => ({
      pattern,
      allowed: (params) => formOf(params) !== undefined,
      area: (params) => {
        const form = formOf(params)
        return form === undefined ? t('nav.forms') : label(form.label)
      },
      component: FormInbox,
    }),
  ),
  {
    pattern: 'media',
    ...perm('media.read', 'perm.media.read', 'nav.media', MediaLibrary),
  },
  {
    pattern: 'reviews',
    allowed: canReview,
    area: () => t('nav.review'),
    component: ReviewQueue,
  },
  { pattern: 'settings/site', ...settings('nav.site_settings', SiteSettings) },
  {
    pattern: 'settings/theme',
    ...settings('nav.theme', ThemeOptions),
    allowed: () =>
      can('settings.manage') &&
      (schema.value?.collections ?? []).some((c) => c.builtin === 'theme'),
  },
  { pattern: 'settings/redirects', ...settings('nav.redirects', Redirects) },
  ...['users', 'users/:id'].map(
    (pattern): RouteDef => ({
      pattern,
      ...perm('users.manage', 'perm.users.manage', 'nav.users', Users),
    }),
  ),
  ...['roles', 'roles/:key'].map(
    (pattern): RouteDef => ({
      pattern,
      ...perm('roles.manage', 'perm.roles.manage', 'nav.roles', Roles),
    }),
  ),
  {
    pattern: 'audit',
    ...perm('audit.view', 'perm.audit.view', 'nav.audit', AuditLog),
  },
  {
    pattern: 'account',
    allowed: anyone,
    area: () => t('nav.account'),
    component: AccountPage,
  },
]

export const patterns: string[] = routes.map((r) => r.pattern)

export function routeFor(pattern: string | null): RouteDef | undefined {
  return pattern === null ? undefined : routes.find((r) => r.pattern === pattern)
}
