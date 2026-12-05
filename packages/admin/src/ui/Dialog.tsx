import type { ComponentChildren, VNode } from 'preact'
import { useId, useRef } from 'preact/hooks'
import { t } from '../lib/i18n'
import { Button } from './Button'
import { Icon } from './Icon'
import { useNarrow } from './media'
import { useModal } from './modal'

export type DialogProps = {
  title: string
  onClose: () => void
  children?: ComponentChildren
  /** Buttons for the footer. */
  footer?: ComponentChildren
  wide?: boolean
  /** Whether a click on the backdrop closes the dialog (default true). */
  closeOnScrim?: boolean
}

/**
 * A modal dialog: `aria-modal`, labelled by its title, focus trapped, Escape closes, focus
 * returns on close. A bottom sheet (class `sheet`) below 768px.
 */
export function Dialog(props: DialogProps): VNode {
  const titleId = useId()
  const ref = useRef<HTMLDivElement>(null)
  const narrow = useNarrow()
  useModal(ref, props.onClose)
  const sheet = narrow ? ' sheet' : ''
  return (
    <div class={`layer${sheet}`}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer shortcut; keyboard users have Escape and the close button */}
      <div
        class="scrim"
        role="presentation"
        onClick={props.closeOnScrim === false ? undefined : props.onClose}
      />
      <div
        class={`dialog${props.wide === true ? ' dialog--wide' : ''}${sheet}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={ref}
      >
        <div class="dialog__head">
          <h2 id={titleId}>{props.title}</h2>
          <Button variant="ghost" icon aria-label={t('action.close')} onClick={props.onClose}>
            <Icon name="x" />
          </Button>
        </div>
        <div class="dialog__body">{props.children}</div>
        {props.footer !== undefined && <div class="dialog__foot">{props.footer}</div>}
      </div>
    </div>
  )
}
