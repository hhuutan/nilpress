import type { ComponentChildren, VNode } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { t } from '../lib/i18n'
import { Button, Icon, type IconName } from '../ui'

/** A secondary editor action: a link (preview, live page) or a button (discard, unpublish, delete). */
export type EditorAction = {
  key: string
  label: string
  icon: IconName
  href?: string
  run?: () => void
  danger?: boolean
}

/** One choice of the publish menu: its label and the line under it. */
export type PublishChoice = { label: string; hint: string; disabled: boolean; run: () => void }

export type ActionBarProps = {
  /** Without drafts there is one Save, live at once. */
  drafts: boolean
  canSave: boolean
  dirty: boolean
  busy: boolean
  save: () => void
  /** The primary publish button ("Save & publish EN"); null without `publish`. */
  publish: { label: string; disabled: boolean; run: () => void } | null
  /** The caret's choices; null without language tabs. */
  choices: PublishChoice[] | null
  /** Submit for review (editors without `publish`). */
  review: (() => void) | null
  preview: string | null
  /** Repeated in a "More actions" menu on phones (the rail holds them on wider screens). */
  more: EditorAction[]
}

/** A `<details>` menu that closes on Escape, an outside click and a choice. */
export function Dropdown(props: {
  class?: string
  summaryClass: string
  label: string
  summary: ComponentChildren
  children: (close: () => void) => ComponentChildren
}): VNode {
  const ref = useRef<HTMLDetailsElement>(null)
  const close = () => ref.current?.removeAttribute('open')
  useEffect(() => {
    const onDown = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [])
  return (
    <details class={`dropdown${props.class === undefined ? '' : ` ${props.class}`}`} ref={ref}>
      <summary class={props.summaryClass} aria-label={props.label}>
        {props.summary}
      </summary>
      <div class="menu" role="menu">
        {props.children(close)}
      </div>
    </details>
  )
}

/** An editor action: a menu item inside a menu (`close` given), else a plain link or button. */
export function ActionItem(props: { action: EditorAction; close?: () => void }): VNode {
  const { action } = props
  const cls = action.danger === true ? 'danger' : undefined
  const role = props.close === undefined ? undefined : 'menuitem'
  if (action.href !== undefined) {
    return (
      <a role={role} class={cls} href={action.href} target="_blank" rel="noopener">
        <Icon name={action.icon} />
        {action.label}
      </a>
    )
  }
  return (
    <button
      type="button"
      role={role}
      class={cls}
      onClick={() => {
        props.close?.()
        action.run?.()
      }}
    >
      <Icon name={action.icon} />
      {action.label}
    </button>
  )
}

/**
 * The editor's actions: sticky in the header on desktop, a bottom bar on phones. Save draft, the
 * publish split button (or Submit for review) and, on phones, a menu of the rail's actions.
 */
export function ActionBar(props: ActionBarProps): VNode {
  const { busy } = props
  return (
    // biome-ignore lint/a11y/useSemanticElements: a labelled row of buttons, not a set of form controls
    <div class="actionbar" role="group" aria-label={t('editor.actions')}>
      {props.preview !== null && (
        <a class="btn btn--ghost hide-sm" href={props.preview} target="_blank" rel="noopener">
          <Icon name="eye" />
          {t('editor.preview')}
        </a>
      )}
      {props.canSave && (
        <Button
          variant={props.drafts ? 'default' : 'primary'}
          disabled={busy || !props.dirty}
          onClick={props.save}
        >
          {props.drafts ? t('editor.save_draft') : t('editor.save')}
        </Button>
      )}
      {props.publish !== null && (
        <span class="split">
          <Button
            variant="primary"
            disabled={busy || props.publish.disabled}
            onClick={props.publish.run}
          >
            {props.publish.label}
          </Button>
          {props.choices !== null && (
            <Dropdown
              summaryClass="btn btn--primary"
              label={t('editor.publish_options')}
              summary={<Icon name="chevron-down" />}
            >
              {(close) => (
                <>
                  <div class="menu__head">{t('editor.publish_which')}</div>
                  {props.choices?.map((choice) => (
                    <button
                      key={choice.label}
                      type="button"
                      role="menuitem"
                      disabled={busy || choice.disabled}
                      onClick={() => {
                        close()
                        choice.run()
                      }}
                    >
                      <span class="lines">
                        {choice.label}
                        <small>{choice.hint}</small>
                      </span>
                    </button>
                  ))}
                </>
              )}
            </Dropdown>
          )}
        </span>
      )}
      {props.review !== null && (
        <Button variant="primary" disabled={busy} onClick={props.review}>
          <Icon name="send" />
          {t('editor.submit_review')}
        </Button>
      )}
      {props.more.length > 0 && (
        <Dropdown
          class="actionbar__more"
          summaryClass="btn btn--icon"
          label={t('editor.more_actions')}
          summary={<Icon name="more" />}
        >
          {(close) => props.more.map((a) => <ActionItem key={a.key} action={a} close={close} />)}
        </Dropdown>
      )}
    </div>
  )
}
