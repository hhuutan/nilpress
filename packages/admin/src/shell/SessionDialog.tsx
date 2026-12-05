import type { VNode } from 'preact'
import { useState } from 'preact/hooks'
import { ApiFailure } from '../lib/api'
import {
  isCancelled,
  passkeysAvailable,
  signInError,
  signInWithPasskey,
  signInWithPassword,
} from '../lib/auth'
import { t } from '../lib/i18n'
import { abandon, expired, loadSession, me, resume } from '../lib/session'
import { Button } from '../ui/Button'
import { Dialog } from '../ui/Dialog'
import { Field } from '../ui/Field'
import { Icon } from '../ui/Icon'

function messageOf(error: unknown): string {
  if (error instanceof ApiFailure && error.code === 'turnstile_required') {
    return t('session.turnstile')
  }
  return signInError(error)
}

function Form(): VNode {
  const [email, setEmail] = useState(me.value?.user.email ?? '')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const done = () => {
    resume()
    // Refresh who is signed in and what they may do; the screen underneath stays as it is.
    void loadSession().catch(() => undefined)
  }
  const attempt = async (run: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await run()
      done()
    } catch (e) {
      // A cancelled passkey prompt is not an error worth showing.
      if (!isCancelled(e)) setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void attempt(() => signInWithPassword(email, password))
      }}
    >
      <p>{t('session.body')}</p>
      <Field label={t('login.email')}>
        {({ id }) => (
          <input
            class="input"
            id={id}
            type="email"
            autocomplete="username"
            value={email}
            onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
            required
          />
        )}
      </Field>
      <Field label={t('login.password')} error={error}>
        {({ id, describedBy, invalid }) => (
          <input
            class="input"
            id={id}
            type="password"
            autocomplete="current-password"
            data-autofocus
            value={password}
            aria-invalid={invalid}
            aria-describedby={describedBy}
            onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
            required
          />
        )}
      </Field>
      <div class="dialog-actions">
        <Button type="submit" variant="primary" block disabled={busy}>
          {busy ? t('login.deriving') : t('login.submit')}
        </Button>
        {passkeysAvailable() && (
          <Button block disabled={busy} onClick={() => void attempt(signInWithPasskey)}>
            <Icon name="key" />
            {t('login.passkey')}
          </Button>
        )}
        <Button variant="ghost" block onClick={abandon}>
          {t('action.cancel')}
        </Button>
      </div>
    </form>
  )
}

/**
 * Shown over the current screen while a call is held by a 401. Signing in resumes the held
 * calls; cancelling fails them. Nothing the user typed is touched.
 */
export function SessionDialog(): VNode | null {
  if (!expired.value) return null
  return (
    <Dialog title={t('session.title')} onClose={abandon} closeOnScrim={false}>
      <Form />
    </Dialog>
  )
}
