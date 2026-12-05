import type { AdminCollection, EntryDocument, EntrySummary } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { relativeDate } from '../lib/format'
import { label, locale, t } from '../lib/i18n'
import { nameOf } from '../lib/people'
import { bootstrap, me, schema } from '../lib/session'
import { StatusMarker } from '../ui'
import { localizedFields } from './editorModel'

export function collectionByName(name: string): AdminCollection | undefined {
  return schema.value?.collections.find((c) => c.name === name)
}

export function collectionLabel(name: string): string {
  const col = collectionByName(name)
  return col === undefined ? name : label(col.label)
}

/** Lowercases the first letter in English, where a label sits inside a sentence ("All projects"). */
export function inSentence(text: string): string {
  return locale.value === 'en' ? text.charAt(0).toLocaleLowerCase() + text.slice(1) : text
}

/** Where an entry is edited: settings for the built-ins, the collection for a singleton. */
export function entryHref(entry: Pick<EntrySummary, 'id' | 'collection'>): string {
  const col = collectionByName(entry.collection)
  if (col?.builtin === 'site') return 'settings/site'
  if (col?.builtin === 'theme') return 'settings/theme'
  if (col?.singleton === true) return `content/${entry.collection}`
  return `content/${entry.collection}/${entry.id}`
}

/**
 * Whether entries of this collection carry one state per language (tabs, language markers and
 * menus). False for content without localized fields and for a site with a single language, where
 * there is one state, shown as one "ALL" marker. Every such decision goes through here.
 */
export function perLanguage(col: AdminCollection | undefined): boolean {
  if ((bootstrap.value?.locales.available.length ?? 0) <= 1) return false
  return col === undefined || col.localized || localizedFields(col).length > 0
}

/** The languages an entry of this collection can have. */
export function localesOf(col: AdminCollection | undefined): string[] {
  const locales = bootstrap.value?.locales
  if (locales === undefined) return []
  return col?.localized === false ? [locales.default] : locales.available
}

/**
 * An entry's status. Localized collections get one marker per language (Empty when there is no
 * row), plus "ALL Shared" when shared fields changed. A collection without localized fields has
 * one state, so it gets one "ALL" marker: Shared when anything is unpublished, else Published or
 * Draft.
 */
export function Stamps(props: { entry: EntrySummary }): VNode {
  const { entry } = props
  const col = collectionByName(entry.collection)
  const shared = (
    <span class="st st--changed">
      <b>{t('status.all')}</b>
      {t('status.shared')}
    </span>
  )
  const locales = bootstrap.value?.locales
  if (!perLanguage(col) && locales !== undefined) {
    const status = entry.status[locales.default] ?? 'empty'
    if (entry.sharedChanged || status === 'changed') return <span class="stamps">{shared}</span>
    return (
      <span class="stamps">
        <StatusMarker locale="all" status={status} />
      </span>
    )
  }
  const codes = localesOf(col)
  if (Object.keys(entry.status).length === 0 && entry.sharedChanged) {
    return <span class="stamps">{shared}</span>
  }
  return (
    <span class="stamps">
      {codes.map((code) => (
        <StatusMarker key={code} locale={code} status={entry.status[code] ?? 'empty'} />
      ))}
      {entry.sharedChanged ? shared : null}
    </span>
  )
}

/** A user's name, empty until known. */
export function PersonName(props: { id: string | null }): VNode {
  const name = props.id === null ? null : nameOf(props.id).value
  return <>{name ?? ''}</>
}

/** "you" for the signed-in user, else their name. */
export function actorName(id: string | null): string | null {
  if (id === null) return null
  if (id === me.value?.user.id) return t('common.you')
  return nameOf(id).value
}

function sentAt(entry: Pick<EntrySummary, 'reviewRequestedAt'>): string {
  return entry.reviewRequestedAt === null ? '' : relativeDate(entry.reviewRequestedAt)
}

/** "sent by Sam 2 hours ago": who asked for a review, and when. */
export function sentNote(
  entry: Pick<EntrySummary, 'reviewRequestedAt' | 'reviewRequestedBy'>,
): string {
  const name = actorName(entry.reviewRequestedBy)
  return name === null || name === ''
    ? t('dashboard.sent', { when: sentAt(entry) })
    : t('dashboard.sent_by', { name, when: sentAt(entry) })
}

/** "edited by Linh 2 hours ago"; `own` adds "not sent for review" to the caller's own drafts. */
export function editedNote(entry: EntrySummary, own: boolean): string {
  const when = relativeDate(entry.updatedAt)
  const name = actorName(entry.updatedBy)
  const edited =
    entry.updatedBy !== null && entry.updatedBy === me.value?.user.id
      ? t('dashboard.edited_by_you', { when })
      : name === null || name === ''
        ? t('dashboard.edited', { when })
        : t('dashboard.edited_by', { name, when })
  return own && entry.reviewRequestedAt === null ? `${edited} · ${t('dashboard.not_sent')}` : edited
}

/** A list row brought up to date with the document a write returned. */
export function summaryFrom(row: EntrySummary, doc: EntryDocument): EntrySummary {
  return {
    ...row,
    status: doc.status,
    sharedChanged: doc.sharedChanged,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
    reviewRequestedAt: doc.reviewRequestedAt,
    reviewRequestedBy: doc.reviewRequestedBy,
  }
}
