import type { AdminDashboard, EntrySummary } from '@nilpress/core/shared'
import type { ComponentChildren, VNode } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { ApiFailure, get } from '../lib/api'
import { relativeDate } from '../lib/format'
import { label, locale, t } from '../lib/i18n'
import { languageName } from '../lib/language'
import { can } from '../lib/perms'
import { Link } from '../lib/router'
import { bootstrap, schema } from '../lib/session'
import { canEditContent } from '../shell/Nav'
import { Icon, PageLoading } from '../ui'
import {
  actorName,
  collectionByName,
  collectionLabel,
  editedNote,
  entryHref,
  inSentence,
  Stamps,
  sentNote,
} from './entries'
import { NewMenu } from './NewMenu'

type Load = { state: 'loading' } | { state: 'error' } | { state: 'ready'; data: AdminDashboard }

function Panel(props: {
  id: string
  className?: string
  title: string
  count?: number
  quiet?: boolean
  link?: { to: string; text: string } | undefined
  children: ComponentChildren
}): VNode {
  return (
    <section
      class={`panel${props.className === undefined ? '' : ` ${props.className}`}`}
      aria-labelledby={props.id}
    >
      <div class="panel__head">
        <h2 id={props.id}>
          {props.title}
          {props.count !== undefined && props.count > 0 && (
            <span class={`count-pill${props.quiet === true ? ' count-pill--quiet' : ''}`}>
              {props.count}
            </span>
          )}
        </h2>
        {props.link !== undefined && (
          <Link to={props.link.to}>
            {props.link.text}
            <Icon name="chevron-right" small />
          </Link>
        )}
      </div>
      {props.children}
    </section>
  )
}

function Clear(props: { text: string; partial?: boolean }): VNode {
  // A clear line is only true when every collection was checked.
  if (props.partial === true) {
    return <p class="empty-line">{t('dashboard.partial')}</p>
  }
  return (
    <p class="empty-line">
      <Icon name="check" small />
      {props.text}
    </p>
  )
}

function EntryRows(props: {
  entries: EntrySummary[]
  note: (entry: EntrySummary) => string
}): VNode {
  return (
    <ul class="rows">
      {props.entries.map((entry) => (
        <li key={`${entry.collection}:${entry.id}`}>
          <span class="rows__main">
            <Link to={entryHref(entry)}>
              <b>{entry.title ?? t('list.untitled')}</b>
            </Link>
            <small>
              {collectionLabel(entry.collection)} · {props.note(entry)}
            </small>
          </span>
          <Stamps entry={entry} />
        </li>
      ))}
    </ul>
  )
}

function Submissions(props: { blocks: NonNullable<AdminDashboard['submissions']> }): VNode {
  return (
    <>
      {props.blocks.map((block) => {
        const form = schema.value?.forms.find((f) => f.name === block.form)
        const name = form === undefined ? block.form : label(form.label)
        return (
          <Panel
            key={block.form}
            id={`d-form-${block.form}`}
            title={t('dashboard.new_in', { form: inSentence(name) })}
            count={block.total}
            link={{ to: `forms/${block.form}`, text: t('dashboard.open_inbox') }}
          >
            {block.items.length === 0 ? (
              <Clear text={t('dashboard.no_submissions')} />
            ) : (
              <ul class="rows rows--call">
                {block.items.map((item) => (
                  <li key={item.id}>
                    <span class="rows__main">
                      <Link to={`forms/${block.form}/${item.id}`}>
                        <b>{item.preview === '' ? t('dashboard.submission') : item.preview}</b>
                      </Link>
                      <small>
                        {relativeDate(item.createdAt)}
                        {item.attachments > 0 &&
                          ` · ${t('dashboard.photos', { n: item.attachments })}`}
                      </small>
                    </span>
                    {item.phone !== null && (
                      <a class="btn" href={`tel:${item.phone.replace(/[^+\d]/g, '')}`}>
                        <Icon name="phone" />
                        {t('dashboard.call')}
                      </a>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        )
      })}
    </>
  )
}

function Site(): VNode | null {
  const info = bootstrap.value
  if (info === null) return null
  const base = info.site.url
  const { default: main, available, homePaths } = info.locales
  const links = available.flatMap((code) => {
    const path = homePaths[code]
    if (path === undefined) return []
    // Opens the site being administered, not the configured production domain.
    const href = `${location.origin}${path}`
    const host = (() => {
      try {
        return new URL(base).host
      } catch {
        return base
      }
    })()
    const text =
      code === main ? host : t('dashboard.site_version', { language: languageName(code), path })
    return [{ code, href, text, icon: code === main ? ('external' as const) : ('globe' as const) }]
  })
  return (
    <Panel id="d-site" className="dash__site" title={t('dashboard.site')}>
      <ul class="rail-links">
        {links.map((l) => (
          <li key={l.code}>
            <a href={l.href} target="_blank" rel="noopener noreferrer">
              <Icon name={l.icon} />
              {l.text}
            </a>
          </li>
        ))}
      </ul>
    </Panel>
  )
}

/** The landing screen: only what needs the signed-in user today. No vanity numbers. */
export function Dashboard(): VNode {
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  useEffect(() => {
    let live = true
    get<AdminDashboard>('/admin/dashboard').then(
      (data) => live && setLoad({ state: 'ready', data }),
      (error: unknown) => {
        if (live && (error instanceof ApiFailure || error instanceof Error))
          setLoad({ state: 'error' })
      },
    )
    return () => {
      live = false
    }
  }, [])
  void locale.value

  const creatable = (schema.value?.collections ?? []).filter(
    (c) => c.builtin === null && !c.singleton && can(c.access.create),
  )
  const data = load.state === 'ready' ? load.data : null
  const editor = data?.reviews === null
  const editable = (name: string) => {
    const col = collectionByName(name)
    return col !== undefined && canEditContent(col)
  }

  return (
    <main id="main">
      <header class="page-head">
        <div>
          <h1 class="page-title">{t('nav.dashboard')}</h1>
          <p class="page-sub">{t('dashboard.sub')}</p>
        </div>
        <div class="actions">
          {can('media.upload') && (
            <Link class="btn" to="media">
              <Icon name="upload" />
              {t('dashboard.upload')}
            </Link>
          )}
          {creatable.length > 0 && <NewMenu collections={creatable} />}
        </div>
      </header>
      {load.state === 'loading' && <PageLoading />}
      {load.state === 'error' && (
        <p class="empty-line" role="alert">
          {t('error.generic')}
        </p>
      )}
      {data?.truncated === true && (
        <p class="banner" role="status">
          {t('dashboard.truncated')}
        </p>
      )}
      {data !== null && (
        <div class="dash">
          <div class="dash__col">
            {data.submissions !== null && <Submissions blocks={data.submissions} />}
            {data.reviews !== null && (
              <Panel
                id="d-review"
                title={t('dashboard.review')}
                count={data.reviews.total}
                quiet
                link={{ to: 'reviews', text: t('nav.review') }}
              >
                {data.reviews.items.length === 0 ? (
                  <Clear text={t('dashboard.review_clear')} partial={data.truncated} />
                ) : (
                  <EntryRows entries={data.reviews.items} note={sentNote} />
                )}
              </Panel>
            )}
            {(editor || (data.sentForReview?.items.length ?? 0) > 0) &&
              data.sentForReview !== null && (
                <Panel
                  id="d-sent"
                  title={t('dashboard.sent_title')}
                  count={data.sentForReview.items.length}
                  quiet
                >
                  {data.sentForReview.items.length === 0 ? (
                    <Clear text={t('dashboard.sent_clear')} partial={data.truncated} />
                  ) : (
                    <EntryRows
                      entries={data.sentForReview.items}
                      note={(e) => `${sentNote(e)} · ${t('dashboard.waiting')}`}
                    />
                  )}
                </Panel>
              )}
            {data.notLive !== null && (
              <Panel
                id="d-drafts"
                className="dash__wide"
                title={editor ? t('dashboard.not_live_own') : t('dashboard.not_live')}
                link={allIn(data.notLive.items, editable)}
              >
                {data.notLive.items.length === 0 ? (
                  <Clear text={t('dashboard.not_live_clear')} partial={data.truncated} />
                ) : (
                  <EntryRows entries={data.notLive.items} note={(e) => editedNote(e, editor)} />
                )}
              </Panel>
            )}
          </div>
          <div class="dash__col">
            {data.recent !== null && (
              <Panel id="d-recent" title={t('dashboard.recent')}>
                {data.recent.items.length === 0 ? (
                  <Clear text={t('dashboard.recent_clear')} partial={data.truncated} />
                ) : (
                  <ul class="recent">
                    {data.recent.items.map((entry) => {
                      const name = actorName(entry.updatedBy)
                      return (
                        <li key={`${entry.collection}:${entry.id}`}>
                          <Link to={entryHref(entry)}>{entry.title ?? t('list.untitled')}</Link>
                          <small>
                            {[
                              collectionLabel(entry.collection),
                              name,
                              relativeDate(entry.updatedAt),
                            ]
                              .filter((part) => part !== null && part !== '')
                              .join(' · ')}
                          </small>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </Panel>
            )}
            <Site />
          </div>
        </div>
      )}
    </main>
  )
}

/** "All projects": shown when every entry belongs to one editable list collection. */
function allIn(
  entries: EntrySummary[],
  editable: (name: string) => boolean,
): { to: string; text: string } | undefined {
  const names = new Set(entries.map((e) => e.collection))
  const only = [...names][0]
  if (names.size !== 1 || only === undefined) return undefined
  const col = collectionByName(only)
  if (col === undefined || col.builtin !== null || col.singleton || !editable(only))
    return undefined
  return {
    to: `content/${only}`,
    text: t('dashboard.all_in', { name: inSentence(label(col.label)) }),
  }
}
