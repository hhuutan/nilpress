import type { ComponentChildren, RefObject, VNode } from 'preact'
import { useEffect, useId, useRef } from 'preact/hooks'
import { t } from '../lib/i18n'
import { Button } from './Button'
import { Icon } from './Icon'
import { useDockable, useNarrow } from './media'
import { useModal } from './modal'

export type DrawerProps = {
  title: string
  onClose: () => void
  children?: ComponentChildren
  footer?: ComponentChildren
  /** From 1600px the drawer docks next to its list (a labelled region, no scrim, no focus trap). */
  dock?: boolean
}

/** Docked mode: the list stays usable, so there is no trap; Escape still closes. */
function useDockedEscape(ref: RefObject<HTMLElement>, onClose: () => void, active: boolean): void {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    if (!active) return
    const previous = document.activeElement as HTMLElement | null
    // Focus moves to the heading so the new panel is announced; the list stays usable after.
    ref.current?.querySelector<HTMLElement>('[data-dock-title]')?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // Only from inside the panel (or with nothing focused): not from the list's search box or a menu.
      const at = document.activeElement
      if (at !== null && at !== document.body && ref.current?.contains(at) !== true) return
      // A dialog above (a confirmation) takes the key first.
      if (document.querySelector('[aria-modal="true"]') !== null) return
      close.current()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      const root = ref.current
      const at = document.activeElement
      if (
        previous !== null &&
        document.contains(previous) &&
        (at === null || at === document.body || root?.contains(at) === true)
      )
        previous.focus()
    }
  }, [active, ref])
}

/** A side panel: slides in from the right on desktop, fills the screen on phones. */
export function Drawer(props: DrawerProps): VNode {
  const titleId = useId()
  const ref = useRef<HTMLDivElement>(null)
  const narrow = useNarrow()
  const docked = useDockable() && props.dock === true
  useModal(ref, props.onClose, !docked)
  useDockedEscape(ref, props.onClose, docked)
  if (docked) {
    return (
      <div class="layer layer--drawer layer--dock">
        <section class="drawer" aria-labelledby={titleId} ref={ref}>
          <div class="drawer__head">
            <h2 id={titleId} tabIndex={-1} data-dock-title>
              {props.title}
            </h2>
            <Button variant="ghost" icon aria-label={t('action.close')} onClick={props.onClose}>
              <Icon name="x" />
            </Button>
          </div>
          <div class="drawer__body">{props.children}</div>
          {props.footer !== undefined && <div class="drawer__foot">{props.footer}</div>}
        </section>
      </div>
    )
  }
  return (
    <div class={`layer layer--drawer${narrow ? ' sheet' : ''}`}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer shortcut; keyboard users have Escape and the close button */}
      <div class="scrim" role="presentation" onClick={props.onClose} />
      <div class="drawer" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref}>
        <div class="drawer__head">
          <h2 id={titleId}>{props.title}</h2>
          <Button variant="ghost" icon aria-label={t('action.close')} onClick={props.onClose}>
            <Icon name="x" />
          </Button>
        </div>
        <div class="drawer__body">{props.children}</div>
        {props.footer !== undefined && <div class="drawer__foot">{props.footer}</div>}
      </div>
    </div>
  )
}
