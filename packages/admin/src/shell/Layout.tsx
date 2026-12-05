import { signal } from '@preact/signals'
import type { ComponentChildren, VNode } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { signOut } from '../lib/auth'
import { type AdminLocale, chooseLocale, locale, t } from '../lib/i18n'
import { canLeave, Link, useRoute } from '../lib/router'
import { bootstrap, me, schema } from '../lib/session'
import { initials } from '../lib/text'
import { navigateQuietly } from '../lib/unsaved'
import { Button } from '../ui/Button'
import { Icon } from '../ui/Icon'
import { useNarrow } from '../ui/media'
import { useModal } from '../ui/modal'
import { Toast } from '../ui/Toast'
import { CacheBanner } from './CacheBanner'
import { Nav } from './Nav'
import { SessionDialog } from './SessionDialog'

const navOpen = signal(false)

function roleLabel(): string {
  const key = me.value?.user.roles[0] ?? ''
  return key === '' ? '' : key.charAt(0).toLocaleUpperCase() + key.slice(1)
}

const LANGUAGES: { code: AdminLocale; name: string }[] = [
  { code: 'en', name: 'English' },
  { code: 'vi', name: 'Tiếng Việt' },
]

/** Up and Down move between the items of the open account menu. */
function onMenuKey(e: KeyboardEvent): void {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  const items = [
    ...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role^="menuitem"]'),
  ]
  const at = items.indexOf(document.activeElement as HTMLElement)
  const next = e.key === 'ArrowDown' ? at + 1 : at - 1
  items[(next + items.length) % items.length]?.focus()
  e.preventDefault()
}

function AccountMenu(): VNode {
  const details = useRef<HTMLDetailsElement>(null)
  const user = me.value?.user
  const display = user?.name ?? user?.email ?? ''
  const close = () => details.current?.removeAttribute('open')
  const closeToSummary = () => {
    close()
    details.current?.querySelector('summary')?.focus()
  }
  useEffect(() => {
    const onDown = (e: Event) => {
      const el = details.current
      if (el?.hasAttribute('open') && !el.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && details.current?.hasAttribute('open')) closeToSummary()
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [])

  const out = async () => {
    close()
    // Unsaved editor text is lost with the session: ask first, and stop when the user declines.
    if (!canLeave('login')) return
    try {
      await signOut()
    } catch {
      // The session may already be gone; leave the app either way.
    }
    me.value = null
    schema.value = null
    navigateQuietly('login', { replace: true })
  }

  return (
    <details class="me" ref={details}>
      <summary>
        <span class="avatar" aria-hidden="true">
          {initials(display)}
        </span>
        <span class="me__who">
          {display}
          <small>{roleLabel()}</small>
        </span>
        <Icon name="chevron-down" />
      </summary>
      <div class="menu" role="menu" onKeyDown={onMenuKey}>
        <div class="menu__head" role="presentation">
          {t('account.language')}
        </div>
        {LANGUAGES.map((l) => (
          <button
            key={l.code}
            type="button"
            role="menuitemradio"
            aria-checked={locale.value === l.code}
            onClick={() => {
              void chooseLocale(l.code)
              close()
            }}
          >
            {l.name}
          </button>
        ))}
        <hr />
        <Link to="account" role="menuitem">
          <Icon name="user" />
          {t('nav.account')}
        </Link>
        <button type="button" role="menuitem" onClick={() => void out()}>
          <Icon name="logout" />
          {t('nav.sign_out')}
        </button>
      </div>
    </details>
  )
}

/** The signed-in frame: sidebar (a drawer on phones), top bar, cache banner, sign-in dialog and toasts. */
export function Layout(props: { children?: ComponentChildren }): VNode {
  const { path } = useRoute()
  const site = bootstrap.value?.site.name ?? 'Nilpress'
  const user = me.value?.user
  const display = user?.name ?? user?.email ?? ''

  // Following a link closes the phone drawer.
  useEffect(() => {
    navOpen.value = false
  }, [path])
  // On phones the open sidebar is a modal drawer: focus moves in, stays in and returns on close.
  const narrow = useNarrow()
  const side = useRef<HTMLElement>(null)
  const modal = narrow && navOpen.value
  useModal(
    side,
    () => {
      navOpen.value = false
    },
    modal,
  )

  return (
    <div class={`app${navOpen.value ? ' app--nav-open' : ''}`}>
      <a class="skip sr" href="#main">
        {t('nav.skip')}
      </a>
      <aside
        class="side"
        id="nav"
        ref={side}
        {...(modal ? { role: 'dialog', 'aria-modal': 'true' } : {})}
        aria-label={modal ? t('nav.menu') : t('nav.main')}
      >
        <div class="side__site">
          <span class="site-mark" aria-hidden="true">
            {initials(site)}
          </span>
          <div class="side__name">
            {site}
            <a href="/">
              {t('nav.view_site')}
              <Icon name="external" small />
            </a>
          </div>
          <Button
            variant="ghost"
            icon
            class="side__close"
            aria-label={t('nav.close_menu')}
            onClick={() => {
              navOpen.value = false
            }}
          >
            <Icon name="x" />
          </Button>
        </div>
        <Nav />
        <div class="side__me">
          <AccountMenu />
        </div>
      </aside>
      <div
        class="drawer-scrim"
        aria-hidden="true"
        onClick={() => {
          navOpen.value = false
        }}
      />
      <div class="main">
        <div class="topbar">
          <Button
            variant="ghost"
            icon
            aria-label={t('nav.open_menu')}
            aria-expanded={navOpen.value}
            aria-controls="nav"
            onClick={() => {
              navOpen.value = true
            }}
          >
            <Icon name="menu" />
          </Button>
          <span class="topbar__title">{site}</span>
          <Link class="btn btn--ghost btn--icon" to="account" aria-label={t('nav.account')}>
            <span class="avatar" aria-hidden="true">
              {initials(display)}
            </span>
          </Link>
        </div>
        <CacheBanner />
        {props.children}
      </div>
      <SessionDialog />
      <Toast />
    </div>
  )
}
