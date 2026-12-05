import type { AdminCollection, EntryDocument, LocaleStatus } from '@nilpress/core/shared'
import type { ComponentChildren, VNode } from 'preact'
import { findField } from '../fields/errors'
import { dayTime, shortDate } from '../lib/format'
import { label, t } from '../lib/i18n'
import { Icon, StatusMarker } from '../ui'
import { ActionItem, type EditorAction } from './ActionBar'
import { actorName, perLanguage } from './entries'

function Who(props: { id: string | null }): string | null {
  if (props.id === null) return null
  const name = actorName(props.id)
  return name === null || name === '' ? null : t('editor.by', { name })
}

function LocaleLine(props: {
  locale: string
  status: LocaleStatus | 'empty'
  doc: EntryDocument
  /** Without localized fields: the one "ALL" marker replaces the language code. */
  all?: { shared: boolean; fields: string }
  /** Name who saved the draft when the entry's last save was this language's draft. */
  author?: boolean
}) {
  const { locale, status, doc } = props
  const dates = doc.localeDates[locale]
  const live = dates?.publishedAt ?? null
  const edited = dates?.draftUpdatedAt ?? null
  let first: string
  let second: string | null = null
  switch (status) {
    case 'published':
      first = live === null ? t('rail.live') : t('rail.live_since', { date: shortDate(live) })
      second = t('rail.no_changes')
      break
    case 'changed':
      first = live === null ? t('rail.live') : t('rail.live_since', { date: shortDate(live) })
      second = edited === null ? null : t('rail.draft_edited', { when: dayTime(edited) })
      break
    case 'draft':
      first = t('rail.not_live')
      second = edited === null ? null : t('rail.draft_edited', { when: dayTime(edited) })
      break
    default:
      first = t('rail.no_content')
  }
  if (second !== null && props.author === true && edited !== null && edited === doc.updatedAt) {
    const by = Who({ id: doc.updatedBy })
    if (by !== null) second = `${second} ${by}`
  }
  if (props.all?.shared === true && props.all.fields !== '') {
    second = t('rail.shared_changed', { fields: props.all.fields })
  }
  return (
    <li>
      {props.all?.shared === true ? (
        <span class="st st--changed">
          <b>{t('status.all')}</b>
          {t('status.shared')}
        </span>
      ) : (
        <StatusMarker locale={props.all === undefined ? locale : 'all'} status={status} />
      )}
      <span>{first}</span>
      {second !== null && <span class="muted">{second}</span>}
    </li>
  )
}

/**
 * Each language's marker with its dates, and "ALL Shared" naming the shared fields changed since
 * the last publish (the status rail and the list quick view).
 */
export function StatusList(props: {
  col: AdminCollection
  doc: EntryDocument | null
  locales: string[]
  /** Name who saved a draft (the quick view, where the editor's header is not on screen). */
  author?: boolean
}): VNode {
  const { col, doc, locales } = props
  const author = props.author === true
  const shared = (doc?.sharedChangedFields ?? []).map((name) => {
    const field = findField(col.fields, name)
    return field === undefined ? name : label(field.label)
  })
  // Without localized fields there is one state, shown as one "ALL" marker and no language code.
  const single = !perLanguage(col)
  return (
    <ul class="loc-status">
      {locales.map((l) =>
        single && doc !== null ? (
          <LocaleLine
            key={l}
            locale={l}
            status={doc.status[l] ?? 'empty'}
            doc={doc}
            all={{
              shared: shared.length > 0 || doc.status[l] === 'changed',
              fields: shared.join(', '),
            }}
            author={author}
          />
        ) : doc === null ? (
          <li key={l}>
            {single ? (
              <StatusMarker locale="all" status="empty" />
            ) : (
              <StatusMarker locale={l} status="empty" />
            )}
            <span>{t('rail.no_content')}</span>
          </li>
        ) : (
          <LocaleLine
            key={l}
            locale={l}
            status={doc.status[l] ?? 'empty'}
            doc={doc}
            author={author}
          />
        ),
      )}
      {shared.length > 0 && !single && (
        <li>
          <span class="st st--changed">
            <b>{t('status.all')}</b>
            {t('status.shared')}
          </span>
          <span>{t('rail.shared_changed', { fields: shared.join(', ') })}</span>
          <span class="muted">{t('rail.shared_next')}</span>
        </li>
      )}
    </ul>
  )
}

export type StatusRailProps = {
  col: AdminCollection
  /** null for a new entry. */
  doc: EntryDocument | null
  /** The languages to list (one without language tabs). */
  locales: string[]
  canPublish: boolean
  /** Shown first (the theme sample). */
  sample?: ComponentChildren
  /** The theme's note that publishing refreshes every page. */
  themeNote: boolean
  actions: EditorAction[]
}

/**
 * The status rail: each language's marker with its dates, the shared fields changed since the
 * last publish, the secondary actions and the entry's details.
 */
export function StatusRail(props: StatusRailProps): VNode {
  const { col, doc, locales } = props
  const ariaLabel = props.sample === undefined ? t('rail.label') : t('rail.label_sample')
  return (
    <aside class="editor__rail" aria-label={ariaLabel}>
      {props.sample}
      <div class="rail-block">
        <h2 class="rail-title">{t('rail.status')}</h2>
        <StatusList col={col} doc={doc} locales={locales} />
        {doc?.reviewRequestedAt != null && (
          <p class="hint">
            {t('rail.in_review', { when: dayTime(doc.reviewRequestedAt) })}{' '}
            <Who id={doc.reviewRequestedBy} />
          </p>
        )}
        {col.drafts && !props.canPublish && <p class="hint">{t('rail.editor_hint')}</p>}
      </div>
      {props.actions.length > 0 && (
        <div class="rail-block rail-links">
          {props.actions.map((a) => (
            <ActionItem key={a.key} action={a} />
          ))}
        </div>
      )}
      {props.themeNote && (
        <div class="rail-block">
          <div class="callout">
            <Icon name="info" />
            <p>{t('theme.publish_note')}</p>
          </div>
        </div>
      )}
      {doc !== null && doc.createdAt !== '' && (
        <div class="rail-block">
          <h2 class="rail-title">{t('rail.details')}</h2>
          <dl class="dl">
            {!col.singleton && (
              <>
                <dt>{t('rail.id')}</dt>
                <dd class="mono">{doc.id}</dd>
              </>
            )}
            <dt>{t('rail.created')}</dt>
            <dd>
              {dayTime(doc.createdAt)} <Who id={doc.createdBy} />
            </dd>
            <dt>{t('rail.updated')}</dt>
            <dd>
              {dayTime(doc.updatedAt)} <Who id={doc.updatedBy} />
            </dd>
          </dl>
        </div>
      )}
    </aside>
  )
}
