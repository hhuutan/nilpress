import type { VNode } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { ApiFailure } from '../lib/api'
import {
  isCancelled,
  passkeysAvailable,
  signInError,
  signInWithPasskey,
  signInWithPassword,
} from '../lib/auth'
import { t } from '../lib/i18n'
import { navigate } from '../lib/router'
import { bootstrap, loadSession } from '../lib/session'
import { initials } from '../lib/text'
import { loadTurnstile } from '../lib/turnstile'
import { Button } from '../ui/Button'
import { Field } from '../ui/Field'
import { Icon } from '../ui/Icon'

const ADMIN = '/admin/'

/** The path inside the admin named by `?next=`, or '' (the dashboard) when it is anything else. */
export function nextPath(search: string): string {
  const next = new URLSearchParams(search).get('next')
  if (next === null || !next.startsWith(ADMIN)) return ''
  // Only a plain in-admin path: no backslashes, control characters or dot segments.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\\\u0000-\u001f]/.test(next) || next.split('/').includes('..')) return ''
  return next.slice(ADMIN.length)
}

type Problem = { icon: 'alert' | 'lock' | 'shield'; kind: 'danger' | 'warn'; text: string }

/** The Turnstile widget; reports each token it gets, and an empty one when it expires. */
function TurnstileBox(props: {
  siteKey: string
  onToken: (token: string) => void
  resetRef: { current: (() => void) | null }
}): VNode {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let id: string | undefined
    let api: Awaited<ReturnType<typeof loadTurnstile>> | undefined
    let gone = false
    loadTurnstile()
      .then((turnstile) => {
        if (gone || host.current === null) return
        api = turnstile
        id = turnstile.render(host.current, {
          sitekey: props.siteKey,
          callback: props.onToken,
          'error-callback': () => props.onToken(''),
          'expired-callback': () => props.onToken(''),
        })
        props.resetRef.current = () => turnstile.reset(id)
      })
      .catch(() => props.onToken(''))
    return () => {
      gone = true
      props.resetRef.current = null
      if (api !== undefined && id !== undefined) api.remove(id)
    }
  }, [props.siteKey])
  return <div class="turnstile-slot" ref={host} />
}

/** The sign-in page: password, optional Turnstile after failed attempts, optional passkey. */
export function LoginPage(): VNode {
  const config = bootstrap.value
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<Problem | null>(null)
  const [challenge, setChallenge] = useState(false)
  const token = useRef('')
  const reset = useRef<(() => void) | null>(null)

  const turnstile = config?.auth.turnstile ?? 'off'
  const siteKey = config?.auth.turnstileSiteKey ?? null
  const misconfigured = turnstile === 'misconfigured'
  const showWidget = challenge && turnstile === 'ready' && siteKey !== null

  const fail = (error: unknown) => {
    if (isCancelled(error)) return
    if (error instanceof ApiFailure && error.code === 'turnstile_required') {
      // Misconfigured: the page already says so, and no script is loaded.
      if (misconfigured) return
      if (turnstile !== 'ready' || siteKey === null) {
        // The protection changed after this page loaded: say so instead of a silent form.
        setProblem({ kind: 'danger', icon: 'alert', text: t('login.turnstile_reload') })
        return
      }
      setProblem(
        challenge
          ? { kind: 'danger', icon: 'alert', text: t('login.turnstile_failed') }
          : { kind: 'warn', icon: 'shield', text: t('login.turnstile') },
      )
      setChallenge(true)
      return
    }
    const locked = error instanceof ApiFailure && error.code === 'too_many_attempts'
    setProblem({ kind: 'danger', icon: locked ? 'lock' : 'alert', text: signInError(error) })
  }

  const attempt = async (run: () => Promise<unknown>) => {
    setBusy(true)
    setProblem(null)
    try {
      await run()
      await loadSession()
      navigate(nextPath(window.location.search))
    } catch (error) {
      fail(error)
    } finally {
      setBusy(false)
    }
  }

  const submit = (e: Event) => {
    e.preventDefault()
    const sent = token.current
    // A token works once: the widget starts over whatever the answer is.
    token.current = ''
    void attempt(async () => {
      try {
        return await signInWithPassword(email, password, sent === '' ? undefined : sent)
      } finally {
        reset.current?.()
      }
    })
  }

  return (
    <main id="main" class="login">
      <div class="login__card">
        <div class="login__site">
          <span class="site-mark" aria-hidden="true">
            {initials(config?.site.name ?? '')}
          </span>
          <div>
            <b>{config?.site.name}</b>
            <small>{t('login.site_admin')}</small>
          </div>
        </div>
        <h1>{t('login.title')}</h1>
        {misconfigured && (
          <div class="callout callout--danger" role="alert">
            <Icon name="alert" />
            <p>{t('login.misconfigured')}</p>
          </div>
        )}
        {problem !== null && (
          <div class={`callout callout--${problem.kind}`} role="alert">
            <Icon name={problem.icon} />
            <p>{problem.text}</p>
          </div>
        )}
        {problem?.icon !== 'lock' && (
          <form onSubmit={submit}>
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
            <Field label={t('login.password')}>
              {({ id }) => (
                <input
                  class="input"
                  id={id}
                  type="password"
                  autocomplete="current-password"
                  value={password}
                  onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
                  required
                />
              )}
            </Field>
            {showWidget && (
              <TurnstileBox
                siteKey={siteKey}
                resetRef={reset}
                onToken={(value) => {
                  token.current = value
                }}
              />
            )}
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? t('login.deriving') : t('login.submit')}
            </Button>
          </form>
        )}
        {passkeysAvailable() && (
          <>
            <div class="or">{t('login.or')}</div>
            <Button block disabled={busy} onClick={() => void attempt(signInWithPasskey)}>
              <Icon name="key" />
              {t('login.passkey')}
            </Button>
          </>
        )}
        <p class="login__foot">{t('login.forgot')}</p>
      </div>
    </main>
  )
}
