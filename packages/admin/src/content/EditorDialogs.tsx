import type { VNode } from 'preact'
import { useState } from 'preact/hooks'
import { findField } from '../fields/errors'
import { clock } from '../lib/format'
import { label, t } from '../lib/i18n'
import { languageName } from '../lib/language'
import { nameOf } from '../lib/people'
import { Button, Dialog } from '../ui'
import type { EditorModel } from './useEditor'

type ConflictState = Extract<NonNullable<EditorModel['dialog']>, { kind: 'conflict' }>

/** The fields this user changed, each marked when the other save changed it too. */
function changedItems(editor: EditorModel, d: ConflictState) {
  const patch = d.retry?.body ?? editor.pending
  const items: { key: string; text: string; theirs: boolean }[] = []
  const fieldLabel = (name: string) => {
    const field = findField(editor.col.fields, name)
    return field === undefined ? name : label(field.label)
  }
  for (const name of Object.keys(patch.data ?? {})) {
    items.push({
      key: `data:${name}`,
      text: fieldLabel(name),
      theirs: d.theirs?.has(`data:${name}`) === true,
    })
  }
  for (const [l, scope] of Object.entries(patch.locales ?? {})) {
    for (const name of Object.keys(scope)) {
      items.push({
        key: `${l}:${name}`,
        text: editor.tabs ? `${languageName(l)} · ${fieldLabel(name)}` : fieldLabel(name),
        theirs: d.theirs?.has(`${l}:${name}`) === true,
      })
    }
  }
  return items
}

/**
 * Someone else saved after this page loaded (409 `stale_entry`). Nothing is overwritten and the
 * form keeps every edit; the user can save on top, reload, or keep editing. An empty `updatedAt`
 * means the entry was deleted meanwhile: there is nothing to save on top of.
 */
function ConflictDialog(props: { editor: EditorModel; d: ConflictState }): VNode {
  const { editor, d } = props
  const close = () => editor.setDialog(null)
  const who = d.updatedBy === null ? null : nameOf(d.updatedBy).value
  const deleted = d.updatedAt === ''
  const time = deleted ? '' : clock(d.updatedAt)
  const onTop = d.retry !== null && !deleted
  const items = changedItems(editor, d)
  return (
    <Dialog
      title={t(deleted ? 'conflict.deleted_title' : 'conflict.title')}
      onClose={close}
      footer={
        <>
          <Button variant="danger" onClick={() => void editor.reload()}>
            {t('conflict.reload')}
          </Button>
          {onTop && <Button onClick={() => void editor.saveOnTop()}>{t('conflict.on_top')}</Button>}
          <Button variant="primary" onClick={close}>
            {t('conflict.keep')}
          </Button>
        </>
      }
    >
      <p>
        {deleted
          ? t('conflict.deleted_body')
          : who === null
            ? t('conflict.body_anon', { time })
            : t('conflict.body', { name: who, time })}
      </p>
      <p class="muted">{t('conflict.kept')}</p>
      {items.length > 0 && (
        <>
          <h3 class="rail-title conflict__head">{t('conflict.yours')}</h3>
          <ul class="conflict__list">
            {items.map((item) => (
              <li key={item.key}>
                {item.text}
                {item.theirs && (
                  <span class="warn">
                    {' — '}
                    {who === null ? t('conflict.also_anon') : t('conflict.also', { name: who })}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {onTop && <p class="hint">{t('conflict.on_top_hint')}</p>}
        </>
      )}
    </Dialog>
  )
}

function UnpublishDialog(props: { editor: EditorModel }): VNode {
  const { editor } = props
  const live = (l: string) => {
    const s = editor.doc?.status[l]
    return s === 'published' || s === 'changed'
  }
  const choose = editor.tabs && live(editor.tab)
  const [scope, setScope] = useState<'tab' | 'all'>(choose ? 'tab' : 'all')
  const close = () => editor.setDialog(null)
  return (
    <Dialog
      title={t('unpublish.title')}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>{t('action.cancel')}</Button>
          <Button variant="danger" onClick={() => void editor.unpublish(scope)}>
            {t('unpublish.confirm')}
          </Button>
        </>
      }
    >
      <p>{t('unpublish.body')}</p>
      {choose && (
        <fieldset class="choices">
          <legend class="sr">{t('unpublish.which')}</legend>
          <label class="check">
            <input
              type="radio"
              name="unpublish-scope"
              checked={scope === 'tab'}
              onChange={() => setScope('tab')}
            />
            {t('unpublish.only', { language: languageName(editor.tab) })}
          </label>
          <label class="check">
            <input
              type="radio"
              name="unpublish-scope"
              checked={scope === 'all'}
              onChange={() => setScope('all')}
            />
            {t('unpublish.all')}
          </label>
        </fieldset>
      )}
    </Dialog>
  )
}

function ConfirmDialog(props: {
  editor: EditorModel
  title: string
  body: string
  confirm: string
  run: () => void
}): VNode {
  const close = () => props.editor.setDialog(null)
  return (
    <Dialog
      title={props.title}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>{t('action.cancel')}</Button>
          <Button variant="danger" onClick={props.run}>
            {props.confirm}
          </Button>
        </>
      }
    >
      <p>{props.body}</p>
    </Dialog>
  )
}

/** The editor's open dialog, if any. */
export function EditorDialogs(props: { editor: EditorModel }): VNode | null {
  const { editor } = props
  const d = editor.dialog
  if (d === null) return null
  switch (d.kind) {
    case 'conflict':
      return <ConflictDialog editor={editor} d={d} />
    case 'unpublish':
      return <UnpublishDialog editor={editor} />
    case 'discard':
      return (
        <ConfirmDialog
          editor={editor}
          title={t('discard.title')}
          body={t('discard.body')}
          confirm={t('discard.confirm')}
          run={() => void editor.discard()}
        />
      )
    case 'delete':
      return (
        <ConfirmDialog
          editor={editor}
          title={t('delete.title')}
          body={t('delete.body')}
          confirm={t('delete.confirm')}
          run={() => void editor.remove()}
        />
      )
    case 'slug': {
      const answer = (go: boolean) => {
        editor.setDialog(null)
        d.resolve(go)
      }
      return (
        <Dialog
          title={t('slugnotice.title')}
          onClose={() => answer(false)}
          footer={
            <>
              <Button onClick={() => answer(false)}>{t('action.cancel')}</Button>
              <Button variant="primary" onClick={() => answer(true)}>
                {t('slugnotice.publish')}
              </Button>
            </>
          }
        >
          <p>{t('slugnotice.body')}</p>
          <ul class="conflict__list">
            {d.notices.map((n) => (
              <li key={n.locale}>
                {editor.tabs && <>{languageName(n.locale)}: </>}
                <span class="mono">{n.from}</span>
                {' → '}
                <span class="mono">{n.to}</span>
              </li>
            ))}
          </ul>
        </Dialog>
      )
    }
  }
}
