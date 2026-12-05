import type { User } from '@nilpress/core/shared'
import { slugify } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { ApiFailure, del, get, patch, post } from '../lib/api'
import { t } from '../lib/i18n'
import { Link, navigate, type Params } from '../lib/router'
import { nfc } from '../lib/text'
import { navigateQuietly, useUnsavedChanges } from '../lib/unsaved'
import { Button, Dialog, EmptyState, Field, Icon, PageLoading } from '../ui'
import { showToast } from '../ui/Toast'
import { PermissionPicker } from './PermissionPicker'
import { type RoleRecord, roleName } from './roleNames'

const ROLE_KEY = /^[a-z][a-z0-9-]{0,62}$/

function Crumbs(props: { current?: string }): VNode {
  return (
    <nav class="crumbs" aria-label={t('nav.admin')}>
      <span>{t('roles.crumb')}</span>
      <span aria-hidden="true">/</span>
      {props.current !== undefined && (
        <>
          <Link to="roles">{t('nav.roles')}</Link>
          <span aria-hidden="true">/</span>
        </>
      )}
    </nav>
  )
}

function peopleText(n: number | null): string | null {
  if (n === null) return null
  if (n === 0) return t('roles.people_none')
  return n === 1 ? t('roles.people_one') : t('roles.people', { n })
}

function RoleList(props: { roles: RoleRecord[]; users: User[] | null }): VNode {
  const count = (id: string) =>
    props.users === null ? null : props.users.filter((u) => u.roles.includes(id)).length
  // Built-ins first, in their own order; custom roles by name after them.
  const order = ['owner', 'admin', 'editor', 'viewer']
  const sorted = [...props.roles].sort((a, b) => {
    if (a.builtin !== b.builtin) return a.builtin ? -1 : 1
    if (a.builtin) return order.indexOf(a.id) - order.indexOf(b.id)
    return a.name.localeCompare(b.name)
  })
  return (
    <ul class="rows rows--people">
      {sorted.map((role) => (
        <li key={role.id}>
          <span class="rows__main">
            <Link to={`roles/${encodeURIComponent(role.id)}`}>
              <b>{roleName(role)}</b>
            </Link>
            {role.builtin && (
              <>
                {' '}
                <span class="badge-builtin">{t('roles.builtin')}</span>
              </>
            )}
            <small>
              {role.builtin
                ? t(`role.${role.id}.long`)
                : t('roles.perm_count', { n: role.permissions.length })}
            </small>
          </span>
          <span class="muted">{peopleText(count(role.id))}</span>
        </li>
      ))}
    </ul>
  )
}

function messageOf(error: unknown): string {
  if (!(error instanceof ApiFailure)) return t('error.generic')
  if (error.status === 0) return t('error.network')
  if (error.reason === 'permission_not_held') return t('roles.err.permission_not_held')
  return error.message
}

function RoleEditor(props: { id: string; roles: RoleRecord[] }): VNode {
  const creating = props.id === 'new'
  const existing = creating ? undefined : props.roles.find((r) => r.id === props.id)
  const owner = existing?.id === 'owner'
  const builtin = existing?.builtin === true
  const [name, setName] = useState(existing?.name ?? '')
  const [key, setKey] = useState('')
  const [keyTouched, setKeyTouched] = useState(false)
  const [permissions, setPermissions] = useState(existing?.permissions ?? [])
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [errors, setErrors] = useState<{ name?: string; key?: string }>({})
  const [problem, setProblem] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    if (!creating && existing === undefined) navigate('roles', { replace: true })
  }, [creating, existing])

  const dirty =
    !saved &&
    (creating
      ? name !== '' || key !== '' || permissions.length > 0
      : existing !== undefined &&
        ((!builtin && name !== existing.name) ||
          permissions.join() !== existing.permissions.join()))
  useUnsavedChanges(dirty)

  if (!creating && existing === undefined) return <PageLoading />

  const title = creating ? t('roles.new') : existing === undefined ? '' : roleName(existing)

  const save = async (e: Event) => {
    e.preventDefault()
    const found: typeof errors = {}
    if (!builtin && name.trim() === '') found.name = t('roles.name_required')
    if (creating && !ROLE_KEY.test(key)) found.key = t('roles.key_invalid')
    setErrors(found)
    setProblem(null)
    if (Object.keys(found).length > 0) return
    setBusy(true)
    try {
      if (creating) {
        await post('/roles', { id: key, name: name.trim(), permissions })
      } else {
        await patch(`/roles/${encodeURIComponent(props.id)}`, {
          ...(builtin ? {} : { name: name.trim() }),
          permissions,
        })
      }
      setSaved(true)
      showToast({ kind: 'success', message: t(creating ? 'roles.created' : 'roles.saved') })
      navigateQuietly('roles')
    } catch (error) {
      if (error instanceof ApiFailure && error.reason === 'role_exists') {
        setErrors({ key: t('roles.key_taken') })
      } else if (error instanceof ApiFailure && error.code === 'validation_failed') {
        const issues = (Array.isArray(error.details) ? error.details : []) as { path: string }[]
        const next: typeof errors = {}
        if (issues.some((i) => i.path === 'id')) next.key = t('roles.key_invalid')
        if (issues.some((i) => i.path === 'name')) next.name = t('roles.name_required')
        if (Object.keys(next).length > 0) setErrors(next)
        else setProblem(messageOf(error))
      } else {
        setProblem(messageOf(error))
      }
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    setBusy(true)
    try {
      await del(`/roles/${encodeURIComponent(props.id)}`)
      setSaved(true)
      setDeleting(false)
      showToast({ kind: 'success', message: t('roles.deleted') })
      navigateQuietly('roles')
    } catch (error) {
      setDeleting(false)
      setProblem(messageOf(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main id="main">
      <header class="page-head">
        <div>
          <Crumbs current={title} />
          <h1 class="page-title">{title}</h1>
        </div>
        {!owner && (
          <div class="actions">
            {!creating && !builtin && (
              <Button variant="danger" onClick={() => setDeleting(true)}>
                <Icon name="trash" />
                {t('roles.delete')}
              </Button>
            )}
            <Button variant="primary" type="submit" form="role-form" disabled={busy}>
              {t(creating ? 'roles.create' : 'roles.save')}
            </Button>
          </div>
        )}
      </header>
      <div class="page-body">
        {owner && (
          <div class="callout">
            <Icon name="lock" />
            <p>
              <b>{t('roles.owner_note_title')}</b> {t('roles.owner_note')}
            </p>
          </div>
        )}
        {problem !== null && (
          <div class="callout callout--danger" role="alert">
            <Icon name="alert" />
            <p>{problem}</p>
          </div>
        )}
        <form id="role-form" onSubmit={(e) => void save(e)} noValidate>
          {!owner && (
            <section class="panel">
              <div class="panel__head">
                <h2>{t('roles.name')}</h2>
                <p>{t('roles.name_sub')}</p>
              </div>
              <Field
                label={t('roles.name_label')}
                error={errors.name}
                hint={builtin ? t('roles.name_fixed') : undefined}
              >
                {({ id, describedBy, invalid }) => (
                  <input
                    class="input"
                    id={id}
                    value={builtin && existing !== undefined ? roleName(existing) : name}
                    readOnly={builtin}
                    aria-invalid={invalid}
                    aria-describedby={describedBy}
                    onInput={(e) => {
                      const next = nfc((e.target as HTMLInputElement).value)
                      setName(next)
                      if (creating && !keyTouched) setKey(slugify(next))
                    }}
                  />
                )}
              </Field>
              <Field
                label={t('roles.key')}
                note={t('roles.key_note')}
                error={errors.key}
                hint={creating ? t('roles.key_hint') : undefined}
              >
                {({ id, describedBy, invalid }) => (
                  <input
                    class="input input--mono"
                    id={id}
                    value={creating ? key : props.id}
                    readOnly={!creating}
                    autocomplete="off"
                    aria-invalid={invalid}
                    aria-describedby={describedBy}
                    onInput={(e) => {
                      setKeyTouched(true)
                      setKey((e.target as HTMLInputElement).value)
                    }}
                  />
                )}
              </Field>
            </section>
          )}
          {!owner && (
            <section class="panel">
              <div class="panel__head">
                <h2>{t('roles.permissions')}</h2>
                <p>{t('roles.permissions_sub')}</p>
              </div>
              <PermissionPicker value={permissions} onChange={setPermissions} />
            </section>
          )}
        </form>
      </div>
      {deleting && existing !== undefined && (
        <Dialog
          title={t('roles.delete_title', { name: roleName(existing) })}
          onClose={() => setDeleting(false)}
          footer={
            <>
              <Button onClick={() => setDeleting(false)}>{t('action.cancel')}</Button>
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                {t('roles.delete_confirm')}
              </Button>
            </>
          }
        >
          <p>{t('roles.delete_body')}</p>
        </Dialog>
      )}
    </main>
  )
}

/** The role list (`/roles`) and the role editor (`/roles/:key`, `new` for a new role). */
export function Roles(props: { params: Params }): VNode {
  const [roles, setRoles] = useState<RoleRecord[] | null>(null)
  const [users, setUsers] = useState<User[] | null>(null)
  const [failed, setFailed] = useState(false)
  const id = props.params.key

  useEffect(() => {
    let live = true
    // The list is read afresh whenever it is shown, so saved changes appear.
    if (id === undefined) setRoles(null)
    get<RoleRecord[]>('/roles').then(
      (r) => live && setRoles(r),
      () => live && setFailed(true),
    )
    // Member counts are decoration: without `users.manage` the list simply omits them.
    get<User[]>('/users').then(
      (u) => live && setUsers(u),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [id === undefined])

  if (id !== undefined && roles !== null) return <RoleEditor key={id} id={id} roles={roles} />
  return (
    <main id="main">
      <header class="page-head">
        <div>
          <Crumbs />
          <h1 class="page-title">{t('nav.roles')}</h1>
          <p class="page-sub">{t('roles.sub')}</p>
        </div>
        <div class="actions">
          <Link class="btn btn--primary" to="roles/new">
            <Icon name="plus" />
            {t('roles.new')}
          </Link>
        </div>
      </header>
      <div class="content">
        {failed && <p role="alert">{t('error.generic')}</p>}
        {roles === null && !failed && <PageLoading />}
        {roles !== null &&
          (roles.length === 0 ? (
            <EmptyState icon="shield" title={t('roles.not_found')} />
          ) : (
            <RoleList roles={roles} users={users} />
          ))}
      </div>
    </main>
  )
}
