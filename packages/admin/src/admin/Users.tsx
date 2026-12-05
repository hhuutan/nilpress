import { checkPasswordPolicy, type User } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { ApiFailure, del, get, patch, post } from '../lib/api'
import { currentKey, newCredential } from '../lib/auth'
import { t } from '../lib/i18n'
import { Link, navigate, type Params } from '../lib/router'
import { me } from '../lib/session'
import { initials, nfc } from '../lib/text'
import { Button, Dialog, Drawer, EmptyState, Field, Icon, PageLoading, Pagination } from '../ui'
import { showToast } from '../ui/Toast'
import { type RoleRecord, roleBlurb, roleName } from './roleNames'

const PAGE = 20
const MIN_PASSWORD = 12

/** The caller's own password is asked for only when they have one (not a passkey-only user). */
const asksCurrent = (): boolean => me.value?.hasPassword === true

/** The message for a password the policy refuses. */
const policyMessage = (problem: 'too_short' | 'too_long'): string =>
  problem === 'too_short'
    ? t('account.password.short', { min: MIN_PASSWORD })
    : t('users.err.password_long')

/** The "Your current password" field of a dialog that creates or resets a credential. */
function CurrentField(props: {
  value: string
  error: string | undefined | null
  onInput: (value: string) => void
}): VNode {
  return (
    <Field label={t('users.confirm_current')} error={props.error} required>
      {({ id, describedBy, invalid }) => (
        <input
          class="input"
          id={id}
          type="password"
          autocomplete="current-password"
          value={props.value}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          onInput={(e) => props.onInput((e.target as HTMLInputElement).value)}
        />
      )}
    </Field>
  )
}

/** The current-password failure of a call, as the field's message; null for any other failure. */
function currentProblem(error: unknown): string | null {
  if (!(error instanceof ApiFailure)) return null
  if (error.code === 'invalid_credentials') return t('account.password.wrong')
  if (error.code === 'too_many_attempts') return t('account.password.locked')
  if (error.code === 'password_reset_required') return t('account.password.legacy')
  return null
}

/** What the user sees for a failed call: a callout for the last owner, else one line. */
type Problem = { kind: 'last_owner' } | { kind: 'text'; text: string }

const display = (user: User) => ((user.name ?? '') === '' ? user.email : (user.name as string))

function problemOf(error: unknown): Problem {
  if (!(error instanceof ApiFailure)) return { kind: 'text', text: t('error.generic') }
  if (error.status === 0) return { kind: 'text', text: t('error.network') }
  switch (error.reason) {
    case 'last_owner':
      return { kind: 'last_owner' }
    case 'email_taken':
    case 'owner_only':
    case 'permission_not_held':
    case 'self_action':
      return { kind: 'text', text: t(`users.err.${error.reason}`) }
  }
  // Anything else: the server's own message.
  return { kind: 'text', text: error.message }
}

function Problem(props: { problem: Problem; name: string }): VNode {
  const { problem, name } = props
  return (
    <div class="callout callout--danger" role="alert">
      <Icon name="alert" />
      {problem.kind === 'last_owner' ? (
        <p>
          <b>{t('users.err.last_owner_title', { name })}</b> {t('users.err.last_owner', { name })}
        </p>
      ) : (
        <p>{problem.text}</p>
      )}
    </div>
  )
}

function RoleChecks(props: {
  roles: RoleRecord[]
  chosen: string[]
  onChange: (next: string[]) => void
}): VNode {
  return (
    <fieldset>
      <legend class="label">{t('users.roles')}</legend>
      {props.roles.map((role) => {
        const blurb = roleBlurb(role)
        return (
          <label class="check" key={role.id}>
            <input
              type="checkbox"
              checked={props.chosen.includes(role.id)}
              onChange={(e) => {
                const on = (e.target as HTMLInputElement).checked
                props.onChange(
                  on ? [...props.chosen, role.id] : props.chosen.filter((r) => r !== role.id),
                )
              }}
            />
            <span>
              {roleName(role)}
              {blurb !== null && <span class="muted"> · {blurb}</span>}
            </span>
          </label>
        )
      })}
    </fieldset>
  )
}

function AddUser(props: { roles: RoleRecord[]; onClose: () => void; onDone: (u: User) => void }) {
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [current, setCurrent] = useState('')
  const [chosen, setChosen] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<{
    email?: string
    password?: string
    roles?: string
    current?: string
  }>({})
  const [problem, setProblem] = useState<Problem | null>(null)

  const submit = async (e: Event) => {
    e.preventDefault()
    const found: typeof errors = {}
    const weak = checkPasswordPolicy(password)
    if (weak !== null) found.password = policyMessage(weak)
    if (chosen.length === 0) found.roles = t('users.roles_required')
    setErrors(found)
    setProblem(null)
    if (found.password !== undefined || found.roles !== undefined) return
    setBusy(true)
    try {
      const credential = await newCredential(password)
      const created = await post<User>('/users', {
        email: email.trim(),
        name: name.trim() === '' ? null : name.trim(),
        credential,
        roles: chosen,
        ...(asksCurrent() ? { currentKey: await currentKey(current) } : {}),
      })
      props.onDone(created)
    } catch (error) {
      const failed: typeof errors = {}
      const wrong = currentProblem(error)
      if (wrong !== null) {
        failed.current = wrong
      } else if (error instanceof ApiFailure && error.reason === 'email_taken') {
        failed.email = t('users.err.email_taken')
      } else if (error instanceof ApiFailure && error.code === 'validation_failed') {
        const issues = (Array.isArray(error.details) ? error.details : []) as {
          path: string
          code: string
        }[]
        for (const issue of issues) {
          if (issue.path === 'email') {
            failed.email = t(
              issue.code === 'max_length' ? 'users.err.email_long' : 'users.err.email_pattern',
            )
          }
        }
      }
      if (Object.keys(failed).length > 0) setErrors(failed)
      else setProblem(problemOf(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Drawer
      dock
      title={t('users.add')}
      onClose={props.onClose}
      footer={
        <>
          <Button variant="primary" type="submit" form="user-add" disabled={busy}>
            {t('users.create')}
          </Button>
          <Button onClick={props.onClose}>{t('action.cancel')}</Button>
        </>
      }
    >
      <form id="user-add" onSubmit={(e) => void submit(e)} noValidate>
        {problem !== null && <Problem problem={problem} name="" />}
        <Field label={t('users.email')} error={errors.email} required>
          {({ id, describedBy, invalid }) => (
            <input
              class="input"
              id={id}
              type="email"
              autocomplete="off"
              value={email}
              aria-invalid={invalid}
              aria-describedby={describedBy}
              onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
            />
          )}
        </Field>
        <Field label={t('users.name')} optional>
          {({ id }) => (
            <input
              class="input"
              id={id}
              autocomplete="off"
              value={name}
              onInput={(e) => setName(nfc((e.target as HTMLInputElement).value))}
            />
          )}
        </Field>
        <Field
          label={t('users.password_temp')}
          hint={t('users.password_hint_new', { min: MIN_PASSWORD })}
          error={errors.password}
          required
        >
          {({ id, describedBy, invalid }) => (
            <input
              class="input input--mono"
              id={id}
              autocomplete="off"
              value={password}
              aria-invalid={invalid}
              aria-describedby={describedBy}
              onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
            />
          )}
        </Field>
        <RoleChecks roles={props.roles} chosen={chosen} onChange={setChosen} />
        {asksCurrent() && (
          <CurrentField value={current} error={errors.current} onInput={setCurrent} />
        )}
        {errors.roles !== undefined && (
          <p class="err">
            <Icon name="alert" small />
            <span>{errors.roles}</span>
          </p>
        )}
      </form>
    </Drawer>
  )
}

function ResetPassword(props: { user: User; onClose: () => void; onDone: () => void }) {
  const [password, setPassword] = useState('')
  const [current, setCurrent] = useState('')
  const [currentError, setCurrentError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const who = display(props.user)

  const reset = async (e: Event) => {
    e.preventDefault()
    const weak = checkPasswordPolicy(password)
    if (weak !== null) {
      setError(policyMessage(weak))
      return
    }
    setBusy(true)
    setError(null)
    setCurrentError(null)
    try {
      const credential = await newCredential(password)
      await patch(`/users/${encodeURIComponent(props.user.id)}`, {
        credential,
        ...(asksCurrent() ? { currentKey: await currentKey(current) } : {}),
      })
      props.onDone()
    } catch (failure) {
      const wrong = currentProblem(failure)
      if (wrong !== null) {
        setCurrentError(wrong)
        return
      }
      const problem = problemOf(failure)
      setError(problem.kind === 'text' ? problem.text : t('error.generic'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={t('users.reset_title', { name: who })}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>{t('action.cancel')}</Button>
          <Button variant="danger" type="submit" form="user-reset" disabled={busy}>
            {t('users.reset_confirm')}
          </Button>
        </>
      }
    >
      <form id="user-reset" onSubmit={(e) => void reset(e)} noValidate>
        <div class="callout callout--warn">
          <Icon name="alert" />
          <p>{t('users.reset_warn', { name: who })}</p>
        </div>
        <Field
          label={t('users.password_temp')}
          hint={t('users.password_hint', { min: MIN_PASSWORD, name: who })}
          error={error}
          required
        >
          {({ id, describedBy, invalid }) => (
            <input
              class="input input--mono"
              id={id}
              autocomplete="off"
              value={password}
              aria-invalid={invalid}
              aria-describedby={describedBy}
              onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
            />
          )}
        </Field>
        {asksCurrent() && (
          <CurrentField value={current} error={currentError} onInput={setCurrent} />
        )}
      </form>
    </Dialog>
  )
}

function EditUser(props: {
  user: User
  roles: RoleRecord[]
  onClose: () => void
  onChanged: (u: User) => void
  onDeleted: () => void
}) {
  const { user } = props
  const self = user.id === me.value?.user.id
  const who = display(user)
  const [name, setName] = useState(user.name ?? '')
  const [chosen, setChosen] = useState(user.roles)
  const [disabled, setDisabled] = useState(user.disabled)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<Problem | null>(null)
  const [resetting, setResetting] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const save = async (e: Event) => {
    e.preventDefault()
    const body: Record<string, unknown> = {}
    if (name.trim() !== (user.name ?? '')) body.name = name.trim() === '' ? null : name.trim()
    if (disabled !== user.disabled) body.disabled = disabled
    if ([...chosen].sort().join() !== [...user.roles].sort().join()) body.roles = chosen
    if (Object.keys(body).length === 0) {
      props.onClose()
      return
    }
    setBusy(true)
    setProblem(null)
    try {
      const updated = await patch<User>(`/users/${encodeURIComponent(user.id)}`, body)
      props.onChanged(updated)
      showToast({ kind: 'success', message: t('users.saved') })
    } catch (error) {
      setProblem(problemOf(error))
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    setBusy(true)
    try {
      await del(`/users/${encodeURIComponent(user.id)}`)
      setDeleting(false)
      props.onDeleted()
      showToast({ kind: 'success', message: t('users.deleted', { name: who }) })
    } catch (error) {
      setDeleting(false)
      setProblem(problemOf(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Drawer
        dock
        title={self ? `${who} (${t('common.you')})` : who}
        onClose={props.onClose}
        footer={
          <>
            <Button variant="primary" type="submit" form="user-edit" disabled={busy}>
              {t('users.save')}
            </Button>
            <Button onClick={props.onClose}>{t('action.cancel')}</Button>
            {!self && (
              <Button variant="danger" onClick={() => setDeleting(true)}>
                <Icon name="trash" />
                {t('users.delete')}
              </Button>
            )}
          </>
        }
      >
        <form id="user-edit" onSubmit={(e) => void save(e)} noValidate>
          <p class="muted">{user.email}</p>
          {problem !== null && <Problem problem={problem} name={who} />}
          <Field label={t('users.name')} optional>
            {({ id }) => (
              <input
                class="input"
                id={id}
                value={name}
                onInput={(e) => setName(nfc((e.target as HTMLInputElement).value))}
              />
            )}
          </Field>
          <RoleChecks roles={props.roles} chosen={chosen} onChange={setChosen} />
          {!self && (
            <div class="field">
              <label class="switch">
                <input
                  type="checkbox"
                  // biome-ignore lint/a11y/useAriaPropsForRole: a native checkbox exposes its checked state
                  role="switch"
                  checked={disabled}
                  onChange={(e) => setDisabled((e.target as HTMLInputElement).checked)}
                />
                <span>{t('users.disable')}</span>
              </label>
              <p class="hint">{t('users.disable_hint', { name: who })}</p>
            </div>
          )}
        </form>
        {!self && (
          <section>
            <h3 class="block-title">{t('users.password_title')}</h3>
            <p class="hint">{t('users.reset_hint', { name: who })}</p>
            <div class="form-actions">
              <Button onClick={() => setResetting(true)}>
                <Icon name="key" />
                {t('users.reset')}
              </Button>
            </div>
          </section>
        )}
      </Drawer>
      {resetting && (
        <ResetPassword
          user={user}
          onClose={() => setResetting(false)}
          onDone={() => {
            setResetting(false)
            showToast({ kind: 'success', message: t('users.reset_done', { name: who }) })
          }}
        />
      )}
      {deleting && (
        <Dialog
          title={t('users.delete_title', { name: who })}
          onClose={() => setDeleting(false)}
          footer={
            <>
              <Button onClick={() => setDeleting(false)}>{t('action.cancel')}</Button>
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                {t('users.delete_confirm')}
              </Button>
            </>
          }
        >
          <p>{t('users.delete_body', { name: who })}</p>
        </Dialog>
      )}
    </>
  )
}

/** The user list with its add and edit drawers (`/users`, `/users/new`, `/users/:id`). */
export function Users(props: { params: Params }): VNode {
  const [users, setUsers] = useState<User[] | null>(null)
  const [roles, setRoles] = useState<RoleRecord[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [page, setPage] = useState(0)
  const openId = props.params.id

  useEffect(() => {
    let live = true
    Promise.all([get<User[]>('/users'), get<RoleRecord[]>('/roles')]).then(
      ([u, r]) => {
        if (!live) return
        setUsers(u)
        setRoles(r)
      },
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [])

  const byId = new Map((roles ?? []).map((r) => [r.id, r]))
  const open = openId !== undefined && openId !== 'new' ? users?.find((u) => u.id === openId) : null
  useEffect(() => {
    if (users !== null && openId !== undefined && openId !== 'new' && open === undefined) {
      navigate('users', { replace: true })
    }
  }, [users, openId, open])

  const close = () => navigate('users')
  const from = page * PAGE
  const shown = (users ?? []).slice(from, from + PAGE)
  const currentId = me.value?.user.id

  return (
    <main id="main">
      <header class="page-head">
        <div>
          <nav class="crumbs" aria-label={t('nav.admin')}>
            <span>{t('nav.admin')}</span>
            <span aria-hidden="true">/</span>
          </nav>
          <h1 class="page-title">{t('nav.users')}</h1>
          {users !== null && <p class="page-sub">{t('users.sub', { n: users.length })}</p>}
        </div>
        <div class="actions">
          <Link class="btn btn--primary" to="users/new">
            <Icon name="plus" />
            {t('users.add')}
          </Link>
        </div>
      </header>
      <div class="content">
        {failed && <p role="alert">{t('error.generic')}</p>}
        {users === null && !failed && <PageLoading />}
        {users !== null &&
          (users.length === 0 ? (
            <EmptyState icon="users" title={t('users.empty')} />
          ) : (
            <>
              <ul class="rows rows--people">
                {shown.map((user) => (
                  <li key={user.id}>
                    <span class="avatar" aria-hidden="true">
                      {initials(display(user))}
                    </span>
                    <span class="rows__main">
                      <Link to={`users/${encodeURIComponent(user.id)}`}>
                        <b>{display(user)}</b>
                      </Link>
                      {user.id === currentId && <span class="muted"> ({t('common.you')})</span>}
                      <small>{user.email}</small>
                    </span>
                    <span class="tags">
                      {user.roles.map((id) => {
                        const role = byId.get(id)
                        return (
                          <span class="tag tag--quiet" key={id}>
                            {role === undefined ? id : roleName(role)}
                          </span>
                        )
                      })}
                      {user.disabled && <span class="tag tag--off">{t('users.disabled')}</span>}
                    </span>
                  </li>
                ))}
              </ul>
              {users.length > PAGE && (
                <Pagination
                  from={from + 1}
                  to={from + shown.length}
                  total={users.length}
                  hasPrev={page > 0}
                  hasNext={from + PAGE < users.length}
                  onPrev={() => setPage(page - 1)}
                  onNext={() => setPage(page + 1)}
                />
              )}
            </>
          ))}
      </div>
      {openId === 'new' && roles !== null && (
        <AddUser
          roles={roles}
          onClose={close}
          onDone={(created) => {
            setUsers([...(users ?? []), created])
            showToast({ kind: 'success', message: t('users.created', { name: display(created) }) })
            close()
          }}
        />
      )}
      {open != null && roles !== null && (
        <EditUser
          key={open.id}
          user={open}
          roles={roles}
          onClose={close}
          onChanged={(updated) =>
            setUsers((users ?? []).map((u) => (u.id === updated.id ? updated : u)))
          }
          onDeleted={() => {
            setUsers((users ?? []).filter((u) => u.id !== open.id))
            close()
          }}
        />
      )}
    </main>
  )
}
