import { checkPasswordPolicy } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { ApiFailure, del, get, post } from '../lib/api'
import { currentKey, isCancelled, newCredential } from '../lib/auth'
import { relativeDate } from '../lib/format'
import { t } from '../lib/i18n'
import { can } from '../lib/perms'
import { bootstrap, me, passwordSalt, schema } from '../lib/session'
import { type CreateOptionsJson, credentialToJson, toCreateOptions } from '../lib/webauthn'
import { Button } from '../ui/Button'
import { Dialog } from '../ui/Dialog'
import { Field } from '../ui/Field'
import { Icon } from '../ui/Icon'
import { PageLoading } from '../ui/Spinner'
import { showToast } from '../ui/Toast'

const MIN_PASSWORD = 12

type ApiToken = {
  id: string
  name: string
  permissions: string[]
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
}
type Passkey = { id: string; name: string; createdAt: string; lastUsedAt: string | null }

function failure(error: unknown): string {
  if (error instanceof ApiFailure && error.status === 0) return t('error.network')
  return t('error.generic')
}

/** The message for a failed current-password check; null for any other failure. */
function reauthProblem(error: unknown): string | null {
  if (!(error instanceof ApiFailure)) return null
  if (error.code === 'invalid_credentials') return t('account.password.wrong')
  if (error.code === 'too_many_attempts') return t('account.password.locked')
  if (error.code === 'password_reset_required') return t('account.password.legacy')
  return null
}

/**
 * Whether a new token or passkey needs the current password. A user without one (passkey-only)
 * is not asked: a known v0.1 limitation, see docs/security.md.
 */
const asksPassword = (): boolean => me.value?.hasPassword === true

/** The current-password field of a dialog that adds a credential. */
function CurrentPasswordField(props: {
  hint: string
  value: string
  error: string | null
  onInput: (value: string) => void
}): VNode {
  return (
    <Field label={t('account.password.current')} hint={props.hint} error={props.error}>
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
          required
        />
      )}
    </Field>
  )
}

function PasswordPanel(): VNode {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [busy, setBusy] = useState(false)
  const [currentError, setCurrentError] = useState<string | null>(null)
  const [nextError, setNextError] = useState<string | null>(null)

  const submit = async (e: Event) => {
    e.preventDefault()
    setCurrentError(null)
    setNextError(null)
    const weak = checkPasswordPolicy(next)
    if (weak !== null) {
      setNextError(
        weak === 'too_short'
          ? t('account.password.short', { min: MIN_PASSWORD })
          : t('users.err.password_long'),
      )
      return
    }
    setBusy(true)
    try {
      const credential = await newCredential(next)
      await post('/auth/password', {
        currentKey: await currentKey(current),
        newSalt: credential.salt,
        newKey: credential.key,
      })
      passwordSalt.value = credential.salt
      setCurrent('')
      setNext('')
      showToast({ kind: 'success', message: t('account.password.changed') })
    } catch (error) {
      const problem = reauthProblem(error)
      if (problem !== null) {
        setCurrentError(problem)
      } else if (error instanceof ApiFailure && error.code === 'validation_failed') {
        setNextError(t('account.password.short', { min: MIN_PASSWORD }))
      } else {
        showToast({ kind: 'error', message: failure(error) })
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section class="panel" aria-labelledby="pw-h">
      <div class="panel__head">
        <h2 id="pw-h">{t('account.password')}</h2>
        <p>{t('account.password.sub')}</p>
      </div>
      <form onSubmit={submit}>
        <Field label={t('account.password.current')} error={currentError}>
          {({ id, describedBy, invalid }) => (
            <input
              class="input"
              id={id}
              type="password"
              autocomplete="current-password"
              value={current}
              aria-invalid={invalid}
              aria-describedby={describedBy}
              onInput={(e) => setCurrent((e.target as HTMLInputElement).value)}
              required
            />
          )}
        </Field>
        <Field
          label={t('account.password.new')}
          hint={t('account.password.hint', { min: MIN_PASSWORD })}
          error={nextError}
        >
          {({ id, describedBy, invalid }) => (
            <input
              class="input"
              id={id}
              type="password"
              autocomplete="new-password"
              value={next}
              aria-invalid={invalid}
              aria-describedby={describedBy}
              onInput={(e) => setNext((e.target as HTMLInputElement).value)}
              required
            />
          )}
        </Field>
        <div class="form-actions">
          <Button type="submit" variant="primary" disabled={busy}>
            {t('account.password.submit')}
          </Button>
        </div>
      </form>
      <p class="hint">{t('account.password.note')}</p>
    </section>
  )
}

function Confirm(props: {
  title: string
  body: string
  action: string
  onConfirm: () => Promise<void>
  onClose: () => void
}): VNode {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog
      title={props.title}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>{t('action.cancel')}</Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              void props.onConfirm().finally(() => setBusy(false))
            }}
          >
            {props.action}
          </Button>
        </>
      }
    >
      <p>{props.body}</p>
    </Dialog>
  )
}

function AddPasskeyDialog(props: { onDone: () => void; onClose: () => void }): VNode {
  const confirm = asksPassword()
  const [name, setName] = useState('')
  const [current, setCurrent] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [currentError, setCurrentError] = useState<string | null>(null)

  const add = async (e: Event) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    setCurrentError(null)
    try {
      const options = await post<CreateOptionsJson>(
        '/auth/passkeys/register/options',
        confirm ? { currentKey: await currentKey(current) } : {},
      )
      const credential = (await navigator.credentials.create({
        publicKey: toCreateOptions(options),
      })) as PublicKeyCredential | null
      if (credential === null) return
      await post('/auth/passkeys/register/verify', { ...credentialToJson(credential), name })
      showToast({ kind: 'success', message: t('account.passkeys.added') })
      props.onDone()
    } catch (err) {
      const problem = reauthProblem(err)
      if (problem !== null) setCurrentError(problem)
      else if (!isCancelled(err)) setError(failure(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog title={t('account.passkeys.add_title')} onClose={props.onClose}>
      <form onSubmit={add}>
        <Field
          label={t('account.passkeys.name')}
          hint={t('account.passkeys.name_hint')}
          error={error}
        >
          {({ id, describedBy, invalid }) => (
            <input
              class="input"
              id={id}
              type="text"
              value={name}
              maxLength={100}
              data-autofocus
              aria-invalid={invalid}
              aria-describedby={describedBy}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
            />
          )}
        </Field>
        {confirm && (
          <CurrentPasswordField
            hint={t('account.passkeys.confirm_hint')}
            value={current}
            error={currentError}
            onInput={setCurrent}
          />
        )}
        <div class="dialog-actions">
          <Button type="submit" variant="primary" block disabled={busy}>
            {t('account.passkeys.add_submit')}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

function PasskeysPanel(): VNode {
  const [items, setItems] = useState<Passkey[] | null>(null)
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<Passkey | null>(null)
  const supported = typeof PublicKeyCredential !== 'undefined'

  const load = () =>
    get<Passkey[]>('/auth/passkeys')
      .then(setItems)
      .catch((e) => showToast({ kind: 'error', message: failure(e) }))
  useEffect(() => {
    void load()
  }, [])

  return (
    <section class="panel" aria-labelledby="pk-h">
      <div class="panel__head">
        <h2 id="pk-h">{t('account.passkeys')}</h2>
        <p>{t('account.passkeys.sub')}</p>
      </div>
      {items === null ? (
        <PageLoading />
      ) : (
        <ul class="rows">
          {items.length === 0 && (
            <li>
              <span class="rows__main">
                <small>{t('account.passkeys.none')}</small>
              </span>
            </li>
          )}
          {items.map((p) => (
            <li key={p.id}>
              <Icon name="key" />
              <span class="rows__main">
                <b>{p.name === '' ? t('account.passkeys.unnamed') : p.name}</b>
                <small>
                  {p.lastUsedAt === null
                    ? t('account.passkeys.meta_unused', { added: relativeDate(p.createdAt) })
                    : t('account.passkeys.meta', {
                        added: relativeDate(p.createdAt),
                        used: relativeDate(p.lastUsedAt),
                      })}
                </small>
              </span>
              <Button variant="ghost" class="btn--danger" onClick={() => setRemoving(p)}>
                {t('action.remove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div class="form-actions">
        <Button disabled={!supported} onClick={() => setAdding(true)}>
          <Icon name="plus" />
          {t('account.passkeys.add')}
        </Button>
      </div>
      {!supported && <p class="hint">{t('account.passkeys.unsupported')}</p>}
      {adding && (
        <AddPasskeyDialog
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false)
            void load()
          }}
        />
      )}
      {removing !== null && (
        <Confirm
          title={t('account.passkeys.remove_title')}
          body={t('account.passkeys.remove_body', { name: removing.name })}
          action={t('action.remove')}
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            try {
              await del(`/auth/passkeys/${encodeURIComponent(removing.id)}`)
              setRemoving(null)
              await load()
            } catch (e) {
              showToast({ kind: 'error', message: failure(e) })
            }
          }}
        />
      )}
    </section>
  )
}

/**
 * The permissions a token may be given: every known one the user holds (a `*` holder gets them
 * all, granular), plus the user's own group grants such as `media.*`. The API stays the authority.
 */
function offered(): string[] {
  const own = me.value?.permissions ?? []
  const known = (schema.value?.permissions ?? []).filter(can)
  return [...new Set([...known, ...own.filter((p) => p !== '*')])].sort()
}

function CreateTokenDialog(props: {
  onClose: () => void
  onCreated: (created: { token: string; record: ApiToken }) => void
}): VNode {
  const held = offered()
  const confirm = asksPassword()
  const [name, setName] = useState('')
  const [chosen, setChosen] = useState<string[]>([])
  const [current, setCurrent] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [currentError, setCurrentError] = useState<string | null>(null)

  const toggle = (permission: string, on: boolean) =>
    setChosen(on ? [...chosen, permission] : chosen.filter((p) => p !== permission))

  const create = async (e: Event) => {
    e.preventDefault()
    if (name.trim() === '' || chosen.length === 0) {
      setError(
        t(name.trim() === '' ? 'account.tokens.need_name' : 'account.tokens.need_permission'),
      )
      return
    }
    setBusy(true)
    setError(null)
    setCurrentError(null)
    try {
      const created = await post<{ token: string; record: ApiToken }>('/auth/tokens', {
        name: name.trim(),
        permissions: held.filter((p) => chosen.includes(p)),
        ...(confirm ? { currentKey: await currentKey(current) } : {}),
      })
      props.onCreated(created)
    } catch (err) {
      const problem = reauthProblem(err)
      if (problem !== null) setCurrentError(problem)
      else setError(failure(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={t('account.tokens.create_title')}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>{t('action.cancel')}</Button>
          <Button type="submit" variant="primary" form="token-form" disabled={busy}>
            {t('account.tokens.create_submit')}
          </Button>
        </>
      }
    >
      <form id="token-form" onSubmit={create}>
        <Field label={t('account.tokens.name')} hint={t('account.tokens.name_hint')} error={error}>
          {({ id, describedBy, invalid }) => (
            <input
              class="input"
              id={id}
              type="text"
              value={name}
              maxLength={100}
              data-autofocus
              aria-invalid={invalid}
              aria-describedby={describedBy}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
            />
          )}
        </Field>
        <fieldset class="field">
          <legend class="label">
            {t('account.tokens.permissions')}{' '}
            <span class="opt">{t('account.tokens.permissions_note')}</span>
          </legend>
          {held.map((permission) => (
            <label class="check" key={permission}>
              <input
                type="checkbox"
                checked={chosen.includes(permission)}
                onChange={(e) => toggle(permission, (e.target as HTMLInputElement).checked)}
              />
              <span class="mono">{permission}</span>
            </label>
          ))}
        </fieldset>
        {confirm && (
          <CurrentPasswordField
            hint={t('account.tokens.confirm_hint')}
            value={current}
            error={currentError}
            onInput={setCurrent}
          />
        )}
      </form>
    </Dialog>
  )
}

function CreatedDialog(props: {
  created: { token: string; record: ApiToken }
  onClose: () => void
}): VNode {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.created.token)
      setCopied(true)
    } catch {
      showToast({ kind: 'error', message: t('account.tokens.copy_failed') })
    }
  }
  return (
    <Dialog
      title={t('account.tokens.created_title')}
      onClose={props.onClose}
      closeOnScrim={false}
      footer={
        <Button variant="primary" onClick={props.onClose}>
          {t('account.tokens.copied')}
        </Button>
      }
    >
      <div class="callout callout--warn">
        <Icon name="alert" />
        <p>
          <b>{t('account.tokens.once')}</b> {t('account.tokens.once_body')}
        </p>
      </div>
      <div class="secret">
        <code>{props.created.token}</code>
        <Button onClick={() => void copy()}>
          <Icon name="copy" />
          {copied ? t('account.tokens.copy_done') : t('account.tokens.copy')}
        </Button>
      </div>
      <p class="hint">
        {props.created.record.name} · {props.created.record.permissions.join(', ')}
      </p>
    </Dialog>
  )
}

function TokensPanel(): VNode {
  const [items, setItems] = useState<ApiToken[] | null>(null)
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<{ token: string; record: ApiToken } | null>(null)
  const [revoking, setRevoking] = useState<ApiToken | null>(null)

  const load = () =>
    get<ApiToken[]>('/auth/tokens')
      .then(setItems)
      .catch((e) => showToast({ kind: 'error', message: failure(e) }))
  useEffect(() => {
    void load()
  }, [])

  const state = (token: ApiToken): string | null => {
    if (token.revokedAt !== null) return t('account.tokens.revoked')
    if (token.expiresAt !== null && Date.parse(token.expiresAt) <= Date.now()) {
      return t('account.tokens.expired')
    }
    return null
  }

  return (
    <section class="panel" aria-labelledby="tk-h">
      <div class="panel__head">
        <h2 id="tk-h">{t('account.tokens')}</h2>
        <p>{t('account.tokens.sub')}</p>
      </div>
      {items === null ? (
        <PageLoading />
      ) : (
        <ul class="rows">
          {items.length === 0 && (
            <li>
              <span class="rows__main">
                <small>{t('account.tokens.none')}</small>
              </span>
            </li>
          )}
          {items.map((token) => {
            const ended = state(token)
            return (
              <li key={token.id}>
                <span class="rows__main">
                  <b>{token.name}</b>
                  <small>
                    {token.permissions.join(', ')} ·{' '}
                    {t('account.tokens.created', { date: relativeDate(token.createdAt) })}
                    {ended !== null && ` · ${ended}`}
                  </small>
                </span>
                {token.revokedAt === null && (
                  <Button variant="ghost" class="btn--danger" onClick={() => setRevoking(token)}>
                    {t('account.tokens.revoke')}
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      <div class="form-actions">
        <Button onClick={() => setCreating(true)}>
          <Icon name="plus" />
          {t('account.tokens.create')}
        </Button>
      </div>
      {creating && (
        <CreateTokenDialog
          onClose={() => setCreating(false)}
          onCreated={(result) => {
            setCreating(false)
            setCreated(result)
            void load()
          }}
        />
      )}
      {created !== null && <CreatedDialog created={created} onClose={() => setCreated(null)} />}
      {revoking !== null && (
        <Confirm
          title={t('account.tokens.revoke_title')}
          body={t('account.tokens.revoke_body', { name: revoking.name })}
          action={t('account.tokens.revoke')}
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            try {
              await del(`/auth/tokens/${encodeURIComponent(revoking.id)}`)
              setRevoking(null)
              await load()
            } catch (e) {
              showToast({ kind: 'error', message: failure(e) })
            }
          }}
        />
      )}
    </section>
  )
}

/** Password, passkeys and API tokens of the signed-in user. */
export function AccountPage(): VNode {
  const user = me.value?.user
  const role = user?.roles[0] ?? ''
  const who = [
    user?.name,
    user?.email,
    role === '' ? '' : role.charAt(0).toLocaleUpperCase() + role.slice(1),
  ]
    .filter((x): x is string => x !== undefined && x !== null && x !== '')
    .join(' · ')
  return (
    <main id="main">
      <header class="page-head">
        <div>
          <h1 class="page-title">{t('account.title')}</h1>
          <p class="page-sub">{who}</p>
        </div>
      </header>
      <div class="page-body page-body--panels">
        <PasswordPanel />
        {bootstrap.value?.auth.passkeys === true && <PasskeysPanel />}
        <TokensPanel />
      </div>
    </main>
  )
}
