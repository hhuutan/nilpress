import { safeHref } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useState } from 'preact/hooks'
import { useComposing } from '../fields/common'
import { t } from '../lib/i18n'
import { nfc } from '../lib/text'
import { Button, Dialog, Field } from '../ui'

/** A text input that leaves IME compositions alone and reports NFC text. */
function TextInput(props: {
  id: string
  describedBy: string | undefined
  invalid?: boolean
  mono?: boolean
  value: string
  onValue: (value: string) => void
}): VNode {
  const { shown, handlers } = useComposing(props.value, (raw) => props.onValue(nfc(raw)))
  return (
    <input
      class={props.mono === true ? 'input input--mono' : 'input'}
      id={props.id}
      aria-describedby={props.describedBy}
      aria-invalid={props.invalid === true ? 'true' : undefined}
      value={shown}
      {...handlers}
    />
  )
}

/**
 * Add or edit a link (screen 6): its text and address. Only a site path, `https:`/`http:`,
 * `mailto:` or `tel:` is accepted; anything else is refused with a message.
 */
export function LinkDialog(props: {
  editing: boolean
  text: string
  /** Whether the text can be rewritten (one plain run); otherwise only the address is edited. */
  textEditable: boolean
  href: string
  onSave: (text: string, href: string) => void
  onRemove: () => void
  onClose: () => void
}): VNode {
  const [text, setText] = useState(props.text)
  const [href, setHref] = useState(props.href)
  const [error, setError] = useState<string | null>(null)
  const save = (e?: Event) => {
    e?.preventDefault()
    const address = href.trim()
    if (address === '') return setError(t('rt.link_required'))
    const safe = safeHref(address)
    if (safe === null) return setError(t('rt.link_refused'))
    props.onSave(text, safe)
  }
  const action = t(props.editing ? 'rt.link_save' : 'rt.link_add')
  return (
    <Dialog
      title={t(props.editing ? 'rt.link_edit_title' : 'rt.link_add_title')}
      onClose={props.onClose}
      footer={
        <>
          {props.editing && (
            <Button variant="ghost" class="btn--danger dialog__foot-start" onClick={props.onRemove}>
              {t('rt.link_remove')}
            </Button>
          )}
          <Button onClick={props.onClose}>{t('action.cancel')}</Button>
          <Button variant="primary" onClick={() => save()}>
            {action}
          </Button>
        </>
      }
    >
      <form class="rt-form" onSubmit={save}>
        {props.textEditable && (
          <Field label={t('rt.link_text')}>
            {({ id, describedBy }) => (
              <TextInput id={id} describedBy={describedBy} value={text} onValue={setText} />
            )}
          </Field>
        )}
        <Field
          label={t('rt.link_address')}
          hint={error === null ? t('rt.link_hint') : undefined}
          error={error}
        >
          {({ id, describedBy, invalid }) => (
            <TextInput
              id={id}
              describedBy={describedBy}
              invalid={invalid}
              mono
              value={href}
              onValue={(v) => {
                setHref(v)
                setError(null)
              }}
            />
          )}
        </Field>
        {/* Enter in a field saves. */}
        <button type="submit" hidden />
      </form>
    </Dialog>
  )
}

/** The alt text of one image in the text (this language's copy of the text). */
export function AltDialog(props: {
  alt: string
  onSave: (alt: string) => void
  onClose: () => void
}): VNode {
  const [alt, setAlt] = useState(props.alt)
  const save = (e?: Event) => {
    e?.preventDefault()
    props.onSave(alt.trim())
  }
  return (
    <Dialog
      title={t('rt.alt_text')}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>{t('action.cancel')}</Button>
          <Button variant="primary" onClick={() => save()}>
            {t('rt.alt_save')}
          </Button>
        </>
      }
    >
      <form class="rt-form" onSubmit={save}>
        <Field label={t('rt.alt_text')} hint={t('rt.alt_hint')}>
          {({ id, describedBy }) => (
            <TextInput id={id} describedBy={describedBy} value={alt} onValue={setAlt} />
          )}
        </Field>
        <button type="submit" hidden />
      </form>
    </Dialog>
  )
}
