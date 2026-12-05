import type {
  AdminCollection,
  AdminField,
  CollectionCounts,
  EntryDocument,
  EntrySummary,
} from '@nilpress/core/shared'
import { type ComponentChildren, Fragment, type VNode } from 'preact'
import { useEffect, useId, useState } from 'preact/hooks'
import { ApiFailure, get, post } from '../lib/api'
import { dateTime, dayTime, fullDate } from '../lib/format'
import { label, t } from '../lib/i18n'
import { languageName } from '../lib/language'
import { can } from '../lib/perms'
import { Link } from '../lib/router'
import { bootstrap } from '../lib/session'
import { sharedMediaIndex } from '../media/mediaIndex'
import { canEditContent } from '../shell/Nav'
import { refreshReviewCount } from '../shell/store'
import { Button, Icon, modalOpen, Spinner, showToast } from '../ui'
import { ActionItem, Dropdown, type EditorAction } from './ActionBar'
import {
  actorName,
  collectionByName,
  collectionLabel,
  editedNote,
  entryHref,
  localesOf,
  perLanguage,
  Stamps,
  sentNote,
} from './entries'
import { focusSelectedRow, requestRowFocus, takeRowFocus } from './listSelection'
import { StatusList } from './StatusRail'
import { type Links, listOf, pathOf, stale } from './useEditor'

const enc = encodeURIComponent

/** "Edited by Linh 2 hours ago": a note that starts a line. */
function sentence(text: string): string {
  return text.charAt(0).toLocaleUpperCase() + text.slice(1)
}

/** The page's address without the preview flag. */
function shownPath(links: Links | undefined): string | null {
  if (links === undefined) return null
  return links.livePath ?? links.path?.replace(/[?&]preview=1$/, '') ?? null
}

/** The docked quick view of a list (List B, from 1600px): a labelled complementary region. */
export function QuickView(props: {
  children?: ComponentChildren
  /** Escape from inside the panel closes the selection (not while a dialog is open). */
  onClose?: () => void
}): VNode {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || props.onClose === undefined) return
    if (modalOpen()) return
    e.preventDefault()
    focusSelectedRow()
    props.onClose()
  }
  return (
    <aside class="qv" aria-label={t('qv.label')} onKeyDown={onKeyDown}>
      <div class="qv__in">{props.children}</div>
    </aside>
  )
}

/** The tip under the summary: click selects, Enter or a double-click opens. */
function Tip(): VNode {
  const [before, after] = t('qv.tip_open').split('{key}')
  return (
    <div class="rail-block">
      <p class="qv-tip">
        <Icon name="info" />
        <span>
          {t('qv.tip_select')} {before}
          <kbd>Enter</kbd>
          {after}
        </span>
      </p>
    </div>
  )
}

/** The filters the summary's counts link to (the list reads them from the URL). */
export type ListFilter = { status?: string; locale?: string; missing?: string }

/** A collection with nothing selected: what in it needs someone, as links to filtered lists. */
export function CollectionSummary(props: {
  col: AdminCollection
  counts: CollectionCounts | null
  /** Up to 5 entries with changes that are not live (`status=unpublished`). */
  notLive: EntrySummary[] | null
  /** The list's address with `filter` applied. */
  hrefOf: (filter: ListFilter) => string
  /** The list's address with `id` selected. */
  selectHref: (id: string) => string
}): VNode {
  const { col, counts } = props
  const headId = useId()
  const site = bootstrap.value?.locales
  const n = (value: number | undefined) => (counts === null ? '…' : String(value ?? 0))
  const missing = Object.entries(counts?.missing ?? {}).filter(
    ([code, count]) => code !== site?.default || count > 0,
  )
  const item = (key: string, to: string, text: string, value: string) => (
    <li key={key}>
      <Link to={to}>
        {text}
        <b>{value}</b>
      </Link>
    </li>
  )
  return (
    <section class="qv-sum" aria-labelledby={headId}>
      <h2 class="rail-title" id={headId}>
        {t('qv.glance', { name: label(col.label) })}
      </h2>
      <ul class="qv-counts">
        {col.drafts &&
          item(
            'not-live',
            props.hrefOf({ status: 'unpublished' }),
            t('qv.not_live'),
            n(counts?.notLive),
          )}
        {col.drafts &&
          item(
            'review',
            props.hrefOf({ status: 'review' }),
            t('qv.in_review'),
            n(counts?.inReview),
          )}
        {missing.map(([code, count]) =>
          item(
            `missing-${code}`,
            props.hrefOf({ missing: code }),
            t('qv.missing', { language: languageName(code) }),
            String(count),
          ),
        )}
        {item(
          'published',
          props.hrefOf({ status: 'published' }),
          col.drafts ? t('qv.published') : t('list.status_published'),
          n(counts?.published),
        )}
      </ul>
      {col.drafts && props.notLive !== null && (
        <div class="rail-block">
          <h3 class="rail-title">{t('qv.not_live')}</h3>
          {props.notLive.length === 0 ? (
            <p class="muted">{t('qv.all_live')}</p>
          ) : (
            <ul class="qv-list" onClickCapture={requestRowFocus}>
              {props.notLive.map((e) => (
                <li key={e.id}>
                  <Link to={props.selectHref(e.id)} replace>
                    {e.title ?? t('list.untitled')}
                  </Link>
                  <small>
                    {sentence(e.reviewRequestedAt === null ? editedNote(e, false) : sentNote(e))}
                  </small>
                  <Stamps entry={e} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <Tip />
    </section>
  )
}

/** The review queue with nothing selected. */
export function QueueSummary(props: { total: number }): VNode {
  const headId = useId()
  return (
    <section class="qv-sum" aria-labelledby={headId}>
      <h2 class="rail-title" id={headId}>
        {t('qv.in_review')}
      </h2>
      <p class="qv-sum__lead">{t('qv.queue_n', { n: props.total })}</p>
      <Tip />
    </section>
  )
}

/** The first image of the entry's first shared `image`/`images` field that has one. */
function coverId(col: AdminCollection, doc: EntryDocument, locale: string): string | null {
  for (const field of col.fields) {
    if (field.kind !== 'image' && field.kind !== 'images') continue
    const value = (field.localized ? doc.locales[locale] : doc.data)?.[field.name]
    const first = field.kind === 'images' && Array.isArray(value) ? value[0] : value
    if (typeof first === 'string' && first !== '') return first
  }
  return null
}

/** The first single relation among the shared fields (the list's relation column). */
function relationOf(col: AdminCollection): AdminField | undefined {
  return col.fields.find(
    (f) => f.kind === 'relation' && f.many !== true && !f.localized && f.to !== undefined,
  )
}

const SHORT_KINDS = new Set(['text', 'number', 'boolean', 'select', 'date', 'datetime'])
const MAX_DETAILS = 4

/** A short shared value for people; null when it is not set. */
function shortValue(field: AdminField, value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  switch (field.kind) {
    case 'boolean':
      return value === true ? t('qv.yes') : t('qv.no')
    case 'date':
      return typeof value === 'string' ? fullDate(value) : null
    case 'datetime':
      return typeof value === 'string' ? dateTime(value) : null
    case 'select': {
      const option = field.options?.find((o) => o.value === value)
      return option === undefined ? String(value) : label(option.label)
    }
    default:
      return String(value)
  }
}

/**
 * The languages a publish from the panel sends: every language with changes (default first), or,
 * when only shared fields changed, every published language.
 */
function publishTargets(doc: EntryDocument, codes: string[]): { pending: string[]; all: string[] } {
  const pending = codes.filter((c) => doc.status[c] === 'changed' || doc.status[c] === 'draft')
  if (pending.length > 0) return { pending, all: pending }
  if (!doc.sharedChanged) return { pending, all: [] }
  return { pending, all: codes.filter((c) => doc.status[c] === 'published') }
}

/** The title in the default language, else the first language with one (as the list shows it). */
function titleOf(col: AdminCollection, doc: EntryDocument, codes: string[]): string | null {
  const field = col.titleField
  if (field === null) return null
  for (const code of codes) {
    const value = doc.locales[code]?.[field]
    if (typeof value === 'string' && value !== '') return value
  }
  const shared = doc.data[field]
  return typeof shared === 'string' && shared !== '' ? shared : null
}

/** The default locale first, then the others in configured order. */
function ordered(codes: string[]): string[] {
  const main = bootstrap.value?.locales.default
  return main !== undefined && codes.includes(main)
    ? [main, ...codes.filter((c) => c !== main)]
    : codes
}

/**
 * The selected entry: cover, title, address, Open and Publish (or Submit for review), each
 * language's status with dates, preview links and details. One document read per selection.
 */
export function QuickEntry(props: {
  collection: string
  id: string
  /** Titles the list already has for its relation column. */
  titles?: Record<string, string>
  onClose: () => void
  /**
   * The entry changed: after a publish or a review request (the document the API returned), or
   * after a conflict, with the document read again.
   */
  onChanged: (doc: EntryDocument) => void
}): VNode | null {
  const col = collectionByName(props.collection)
  const headId = useId()
  const [rev, setRev] = useState(0)
  const [doc, setDoc] = useState<EntryDocument | null>(null)
  const [failed, setFailed] = useState(false)
  const [links, setLinks] = useState<Record<string, Links>>({})
  const [related, setRelated] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const main = bootstrap.value?.locales.default ?? 'en'
  const codes = ordered(localesOf(col))
  const relation = col === undefined ? undefined : relationOf(col)
  const relatedId = relation === undefined ? undefined : doc?.data[relation.name]

  useEffect(() => {
    if (col === undefined) return
    let live = true
    setFailed(false)
    get<EntryDocument>(pathOf(col, props.id), { version: 'draft' }).then(
      (d) => {
        if (!live) return
        setDoc(d)
        // A reload after a conflict: the list shows the entry as it is now, too.
        if (rev > 0) props.onChanged(d)
        const cover = coverId(col, d, main)
        if (cover !== null) sharedMediaIndex.ensure([cover])
      },
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [props.collection, props.id, rev])

  // The addresses of each language with a row; again after a write (a publish makes it live).
  useEffect(() => {
    if (col === undefined || doc === null) return
    let live = true
    const withRow = codes.filter((c) => doc.status[c] !== undefined)
    Promise.all(
      withRow.map((code) =>
        get<Links>(`${pathOf(col, doc.id)}/preview-url`, { locale: code }).then(
          (l) => [code, l] as const,
          () => null, // Decoration: the panel works without addresses.
        ),
      ),
    ).then((pairs) => {
      if (!live) return
      const next: Record<string, Links> = {}
      for (const pair of pairs) if (pair !== null) next[pair[0]] = pair[1]
      setLinks(next)
    })
    return () => {
      live = false
    }
  }, [doc?.id, doc?.updatedAt])

  // The relation's title: from the list when it has it, else one request.
  useEffect(() => {
    setRelated(null)
    if (relation?.to === undefined || typeof relatedId !== 'string' || relatedId === '') return
    const known = props.titles?.[relatedId]
    if (known !== undefined) {
      setRelated(known)
      return
    }
    const target = collectionByName(relation.to)
    const titleField = target?.titleField ?? null
    if (target === undefined || titleField === null) return
    let live = true
    get<{ items: { id: string; fields: Record<string, unknown> }[] }>(
      `/collections/${enc(target.name)}`,
      { ids: [relatedId], version: canEditContent(target) ? 'draft' : undefined },
    ).then(
      (r) => {
        const title = r.items[0]?.fields[titleField]
        if (live && typeof title === 'string') setRelated(title)
      },
      () => undefined, // Decoration.
    )
    return () => {
      live = false
    }
  }, [relatedId, props.titles])

  // Picked from the shortlist: the link that was clicked is gone, so focus moves to the new row.
  useEffect(() => {
    if (takeRowFocus()) focusSelectedRow()
  }, [])

  if (col === undefined) return null

  const head = (
    <div class="qv__head">
      <span class="rail-title">{collectionLabel(col.name)}</span>
      <Button
        variant="ghost"
        icon
        aria-label={t('qv.close')}
        onClick={() => {
          focusSelectedRow()
          props.onClose()
        }}
      >
        <Icon name="x" />
      </Button>
    </div>
  )
  if (doc === null) {
    return (
      <section class="qv__item" aria-busy={!failed}>
        {head}
        {failed ? <p role="alert">{t('editor.load_failed')}</p> : <Spinner />}
      </section>
    )
  }

  const tabs = perLanguage(col)
  const canPublish = col.drafts && can(col.access.publish)
  const canSubmit = col.drafts && !canPublish && can(col.access.update)
  const { pending, all: targets } = publishTargets(doc, codes)
  const target = targets[0] ?? null
  const coverItem = (() => {
    const id = coverId(col, doc, main)
    return id === null ? undefined : sharedMediaIndex.items.value[id]
  })()
  const coverSrc =
    coverItem === undefined
      ? null
      : ((coverItem.variants.find((v) => v.width >= 480) ?? coverItem.variants.at(-1))?.url ??
        coverItem.url)
  const path = shownPath(links[main]) ?? shownPath(links[codes.find((c) => links[c]) ?? ''])

  const write = async (send: () => Promise<EntryDocument>, done: (next: EntryDocument) => void) => {
    if (busy) return
    setBusy(true)
    setMessage(null)
    try {
      const next = await send()
      setDoc(next)
      props.onChanged(next)
      void refreshReviewCount()
      done(next)
    } catch (e) {
      if (stale(e)) {
        setMessage(t('qv.stale'))
        setRev((r) => r + 1)
      } else if (e instanceof ApiFailure && e.status === 422) {
        setMessage(t('qv.invalid'))
      } else {
        setMessage(t('editor.action_failed'))
      }
    } finally {
      setBusy(false)
    }
  }
  const publish = (codes: string[]) =>
    write(
      () =>
        post<EntryDocument>(`${pathOf(col, doc.id)}/publish`, {
          locales: codes,
          expectedUpdatedAt: doc.updatedAt,
        }),
      () =>
        showToast({
          kind: 'success',
          message: tabs
            ? t('editor.published_in', { languages: listOf(codes.map(languageName)) })
            : t('editor.published'),
        }),
    )
  const submit = () =>
    write(
      () => post<EntryDocument>(`${pathOf(col, doc.id)}/review`),
      () => showToast({ kind: 'success', message: t('editor.review_sent') }),
    )

  const origin = window.location.origin
  const rail: EditorAction[] = []
  const previewCode = target ?? main
  const preview = links[previewCode]?.path
  if (target !== null && preview != null) {
    rail.push({
      key: 'preview',
      label: tabs
        ? t('qv.preview_in', { code: previewCode.toUpperCase() })
        : t('editor.preview_draft'),
      icon: 'eye',
      href: `${origin}${preview}`,
    })
  }
  const livePath = links[main]?.livePath ?? codes.map((c) => links[c]?.livePath).find(Boolean)
  if (livePath != null) {
    rail.push({
      key: 'live',
      label: t('editor.view_live'),
      icon: 'external',
      href: `${origin}${livePath}`,
    })
  }

  const details: { key: string; term: string; value: string | null; mono?: boolean }[] = []
  if (relation !== undefined) {
    const set = typeof relatedId === 'string' && relatedId !== ''
    details.push({
      key: relation.name,
      term: label(relation.label),
      value: set ? (related ?? '…') : null,
    })
  }
  let short = 0
  for (const field of col.fields) {
    if (short === MAX_DETAILS) break
    if (field.localized || !SHORT_KINDS.has(field.kind) || field.widget === 'hidden') continue
    if (field.name === col.titleField || field.name === col.slugField) continue
    short++
    details.push({
      key: field.name,
      term: label(field.label),
      value: shortValue(field, doc.data[field.name]),
    })
  }
  for (const code of codes) {
    if (code === main) continue
    const address = shownPath(links[code])
    if (address !== null) {
      details.push({
        key: `addr-${code}`,
        term: t('qv.address', { code: code.toUpperCase() }),
        value: address,
        mono: true,
      })
    }
  }
  const who = (id: string | null) => {
    const name = actorName(id)
    return name === null || name === '' ? '' : ` ${t('editor.by', { name })}`
  }
  const reviewer = actorName(doc.reviewRequestedBy)

  return (
    <section class="qv__item" aria-labelledby={headId}>
      {head}
      {coverSrc !== null && <img class="qv__photo" src={coverSrc} alt="" decoding="async" />}
      <h2 class="qv__title" id={headId}>
        {titleOf(col, doc, codes) ?? t('list.untitled')}
      </h2>
      {path !== null && <p class="qv__path">{path}</p>}
      {doc.reviewRequestedAt !== null && (
        <p class="qv__review">
          <span class="tag">{t('list.in_review')}</span>{' '}
          <span class="muted">
            {reviewer === null || reviewer === ''
              ? t('qv.sent', { when: dayTime(doc.reviewRequestedAt) })
              : t('qv.sent_by', { name: reviewer, when: dayTime(doc.reviewRequestedAt) })}
          </span>
        </p>
      )}
      <div class="qv__actions">
        <Link class="btn btn--primary" to={entryHref(doc)}>
          <Icon name="pencil" />
          {t('qv.open')}
        </Link>
        {canPublish && target !== null && (
          <span class="split">
            <Button disabled={busy} onClick={() => void publish(targets)}>
              {!tabs || pending.length === 0
                ? t('qv.publish')
                : t('qv.publish_in', { code: pending.map((c) => c.toUpperCase()).join(' + ') })}
            </Button>
            {tabs && pending.length > 1 && (
              <Dropdown
                summaryClass="btn"
                label={t('editor.publish_options')}
                summary={<Icon name="chevron-down" />}
              >
                {(close) => (
                  <>
                    <div class="menu__head">{t('editor.publish_which')}</div>
                    {pending.map((c) => (
                      <button
                        key={c}
                        type="button"
                        role="menuitem"
                        disabled={busy}
                        onClick={() => {
                          close()
                          void publish([c])
                        }}
                      >
                        <span class="lines">
                          {t('qv.publish_only', { code: c.toUpperCase() })}
                          <small>{languageName(c)}</small>
                        </span>
                      </button>
                    ))}
                  </>
                )}
              </Dropdown>
            )}
          </span>
        )}
        {canSubmit && target !== null && doc.reviewRequestedAt === null && (
          <Button disabled={busy} onClick={() => void submit()}>
            {t('editor.submit_review')}
          </Button>
        )}
      </div>
      {message !== null && (
        <p class="qv__msg" role="alert">
          {message}
        </p>
      )}
      <div class="rail-block">
        <h3 class="rail-title">{t('rail.status')}</h3>
        <StatusList col={col} doc={doc} locales={tabs ? codes : [main]} author />
      </div>
      {rail.length > 0 && (
        <div class="rail-block rail-links">
          {rail.map((a) => (
            <ActionItem key={a.key} action={a} />
          ))}
        </div>
      )}
      <div class="rail-block">
        <h3 class="rail-title">{t('rail.details')}</h3>
        <dl class="dl">
          {details.map((d) => (
            <Fragment key={d.key}>
              <dt>{d.term}</dt>
              <dd class={d.value === null ? 'muted' : d.mono === true ? 'mono' : undefined}>
                {d.value ?? t('qv.not_set')}
              </dd>
            </Fragment>
          ))}
          <dt>{t('rail.created')}</dt>
          <dd>
            {sentence(dayTime(doc.createdAt))}
            {who(doc.createdBy)}
          </dd>
          <dt>{t('rail.updated')}</dt>
          <dd>
            {sentence(dayTime(doc.updatedAt))}
            {who(doc.updatedBy)}
          </dd>
        </dl>
      </div>
    </section>
  )
}
