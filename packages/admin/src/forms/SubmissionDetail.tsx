import type { AdminField, AdminForm } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useState } from 'preact/hooks'
import { ApiFailure, del, patch } from '../lib/api'
import { dayTime } from '../lib/format'
import { label, t } from '../lib/i18n'
import { can } from '../lib/perms'
import { nfc } from '../lib/text'
import { formatBytes } from '../media/util'
import { Button, Dialog, Drawer, Icon, showToast } from '../ui'
import {
  type Attachment,
  attachmentsOf,
  attachmentUrl,
  dialable,
  isHeic,
  type Submission,
  summarize,
  text,
} from './util'

const countryName = (code: string): string => {
  try {
    return (
      new Intl.DisplayNames([document.documentElement.lang || 'en'], { type: 'region' }).of(code) ??
      code
    )
  } catch {
    return code
  }
}

function Phone(props: { value: string }): VNode {
  const number = dialable(props.value)
  const copy = () => {
    navigator.clipboard.writeText(props.value).then(
      () => showToast({ kind: 'success', message: t('forms.copied') }),
      () => showToast({ kind: 'error', message: t('error.generic') }),
    )
  }
  return (
    <>
      <span class="mono">{props.value}</span>
      <div class="phone-actions">
        {number !== '' && (
          <a class="btn btn--primary" href={`tel:${number}`}>
            <Icon name="phone" />
            {t('forms.call')}
          </a>
        )}
        <Button onClick={copy}>
          <Icon name="copy" />
          {t('forms.copy')}
        </Button>
      </div>
    </>
  )
}

function AttachmentItem(props: { url: string; file: Attachment }): VNode {
  const { url, file } = props
  const [broken, setBroken] = useState(false)
  if (file.mime.startsWith('image/') && !isHeic(file.mime) && !broken) {
    return (
      <a href={url} target="_blank" rel="noopener">
        <img
          class="attach__img"
          src={url}
          alt={file.filename}
          width="160"
          height="120"
          loading="lazy"
          onError={() => setBroken(true)}
        />
        {file.filename}
      </a>
    )
  }
  return (
    <a class="attach__file" href={url} download={file.filename}>
      <Icon name="download" />
      <span>
        {file.filename}
        <small>{formatBytes(file.size)}</small>
      </span>
    </a>
  )
}

/** The detail drawer of one submission: status, note, answers, photos, origin and delete. */
export function SubmissionDetail(props: {
  form: AdminForm
  submission: Submission
  onChange: (s: Submission) => void
  onDeleted: (id: string) => void
  onClose: () => void
}): VNode {
  const { form, submission: s } = props
  const base = `/forms/${encodeURIComponent(form.name)}/submissions/${encodeURIComponent(s.id)}`
  const [note, setNote] = useState(s.note ?? '')
  const [saved, setSaved] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const canUpdate = can(form.access.update)
  const summary = summarize(form, s)

  const fail = (e: unknown) =>
    showToast({
      kind: 'error',
      message:
        e instanceof ApiFailure && e.status === 403 ? t('forms.forbidden') : t('error.generic'),
    })

  const setStatus = async (status: string) => {
    try {
      props.onChange(await patch<Submission>(base, { status }))
    } catch (e) {
      fail(e)
    }
  }
  const saveNote = async () => {
    if (note === (s.note ?? '')) return
    try {
      const next = await patch<Submission>(base, { note: note === '' ? null : note })
      props.onChange(next)
      setSaved(true)
    } catch (e) {
      fail(e)
    }
  }
  const remove = async () => {
    try {
      await del(base)
      props.onDeleted(s.id)
    } catch (e) {
      setConfirming(false)
      fail(e)
    }
  }

  const answer = (f: AdminField) => {
    const value = s.data[f.name]
    if (f.kind === 'attachments') return null
    const str = text(value)
    return (
      <>
        <dt>{label(f.label)}</dt>
        <dd>{f.format === 'phone' && str !== '' ? <Phone value={str} /> : str}</dd>
      </>
    )
  }

  const title = summary.title === '' ? t('forms.request') : summary.title
  return (
    <>
      <Drawer
        dock
        title={title}
        onClose={props.onClose}
        footer={
          can(form.access.delete) && (
            <Button variant="danger" onClick={() => setConfirming(true)}>
              <Icon name="trash" />
              {t('forms.delete')}
            </Button>
          )
        }
      >
        <p class="inbox-row__sub">{t('forms.sub', { when: dayTime(s.createdAt) })}</p>
        <section>
          <div class="row">
            <div class="field">
              <label class="label" for="sub-status">
                {t('forms.status')}
              </label>
              <select
                class="select"
                id="sub-status"
                value={s.status}
                disabled={!canUpdate}
                onChange={(e) => void setStatus((e.target as HTMLSelectElement).value)}
              >
                {form.statuses.map((st) => (
                  <option key={st.key} value={st.key}>
                    {label(st.label)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div class="field">
            <label class="label" for="sub-note">
              {t('forms.note')}{' '}
              {saved && (
                <span class="saved-ind">
                  <Icon name="check" />
                  {t('forms.saved')}
                </span>
              )}
            </label>
            <textarea
              class="textarea"
              id="sub-note"
              rows={3}
              value={note}
              disabled={!canUpdate}
              onInput={(e) => {
                setNote(nfc((e.target as HTMLTextAreaElement).value))
                setSaved(false)
              }}
              onBlur={() => void saveNote()}
            />
            <p class="hint">{t('forms.note_hint')}</p>
          </div>
        </section>
        <section>
          <h3 class="block-title">{t('forms.answers')}</h3>
          <dl class="answers">{form.fields.map((f) => answer(f))}</dl>
        </section>
        {form.fields
          .filter((f) => f.kind === 'attachments' && attachmentsOf(s.data[f.name]).length > 0)
          .map((f) => {
            const files = attachmentsOf(s.data[f.name])
            return (
              <section key={f.name}>
                <h3 class="block-title">
                  {label(f.label)} ({files.length})
                </h3>
                <div class="attach">
                  {files.map((file) => (
                    <AttachmentItem
                      key={file.n}
                      file={file}
                      url={attachmentUrl(form.name, s.id, f.name, file.n)}
                    />
                  ))}
                </div>
              </section>
            )
          })}
        {(s.page !== null || s.country !== null) && (
          <section>
            <h3 class="block-title">{t('forms.sent_from')}</h3>
            <dl class="dl">
              {s.page !== null && (
                <>
                  <dt>{t('forms.page')}</dt>
                  <dd class="mono">{s.page}</dd>
                </>
              )}
              {s.country !== null && (
                <>
                  <dt>{t('forms.country')}</dt>
                  <dd>{countryName(s.country)}</dd>
                </>
              )}
            </dl>
          </section>
        )}
      </Drawer>
      {confirming && (
        <Dialog
          title={t('forms.delete_title')}
          onClose={() => setConfirming(false)}
          footer={
            <>
              <Button onClick={() => setConfirming(false)}>{t('action.cancel')}</Button>
              <Button variant="danger" onClick={() => void remove()}>
                {t('forms.delete_confirm')}
              </Button>
            </>
          }
        >
          <p>{t('forms.delete_body')}</p>
        </Dialog>
      )}
    </>
  )
}
