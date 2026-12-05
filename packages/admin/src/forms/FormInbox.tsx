import type { VNode } from 'preact'
import { useCallback, useEffect, useState } from 'preact/hooks'
import { get } from '../lib/api'
import { clock } from '../lib/format'
import { label, t } from '../lib/i18n'
import { Link, navigate, type Params } from '../lib/router'
import { schema } from '../lib/session'
import { refreshFormCounts } from '../shell/store'
import { EmptyState, Icon, PageLoading } from '../ui'
import { exportCsv } from './export'
import { SubmissionDetail } from './SubmissionDetail'
import { type Page, type Submission, summarize } from './util'

const PAGE = 20
/** How long the export button keeps showing 100 % after the download starts. */
const EXPORT_DONE_MS = 600

/** The inbox of one form: status chips, keyset paging and the detail drawer (`/forms/:form[/:id]`). */
export function FormInbox(props: { params: Params }): VNode | null {
  const form = schema.value?.forms.find((f) => f.name === props.params.form)
  const name = form?.name ?? ''
  const openId = props.params.id
  const [status, setStatus] = useState('')
  const [rows, setRows] = useState<Submission[] | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [counts, setCounts] = useState<Record<string, number> | null>(null)
  const [failed, setFailed] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [fetched, setFetched] = useState<Submission | null>(null)
  const [exported, setExported] = useState<number | null>(null)
  const base = `/forms/${encodeURIComponent(name)}`

  const loadCounts = useCallback(() => {
    get<Record<string, number>>(`${base}/counts`).then(setCounts, () => undefined)
  }, [base])

  useEffect(() => {
    setStatus('')
  }, [name])

  useEffect(() => {
    if (form === undefined) return
    let live = true
    setFailed(false)
    setRows(null)
    get<Page>(`${base}/submissions`, {
      status: status === '' ? undefined : status,
      limit: PAGE,
    }).then(
      (page) => {
        if (!live) return
        setRows(page.items)
        setNext(page.next)
      },
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [base, status])

  useEffect(loadCounts, [loadCounts])

  const current = rows?.find((r) => r.id === openId) ?? (fetched?.id === openId ? fetched : null)
  useEffect(() => {
    if (openId === undefined || rows === null || rows.some((r) => r.id === openId)) return
    if (fetched?.id === openId) return
    let live = true
    get<Submission>(`${base}/submissions/${encodeURIComponent(openId)}`).then(
      (s) => live && setFetched(s),
      () => live && navigate(`forms/${name}`, { replace: true }),
    )
    return () => {
      live = false
    }
  }, [openId, rows, base])

  if (form === undefined) return null
  const initial = form.initialStatus
  const statusLabel = (key: string) => {
    const s = form.statuses.find((x) => x.key === key)
    return s === undefined ? key : label(s.label)
  }
  const total = Object.values(counts ?? {}).reduce((a, b) => a + b, 0)

  const loadMore = async () => {
    if (next === null) return
    setLoadingMore(true)
    try {
      const page = await get<Page>(`${base}/submissions`, {
        status: status === '' ? undefined : status,
        before: next,
        limit: PAGE,
      })
      setRows((r) => [...(r ?? []), ...page.items])
      setNext(page.next)
    } catch {
      setFailed(true)
    } finally {
      setLoadingMore(false)
    }
  }

  const changed = (s: Submission) => {
    setRows((r) => r?.map((x) => (x.id === s.id ? s : x)) ?? r)
    setFetched((f) => (f?.id === s.id ? s : f))
    loadCounts()
    void refreshFormCounts()
  }
  const deleted = (id: string) => {
    setRows((r) => r?.filter((x) => x.id !== id) ?? r)
    loadCounts()
    void refreshFormCounts()
    navigate(`forms/${name}`)
  }

  const inScope = status === '' ? total : (counts?.[status] ?? 0)
  const runExport = async () => {
    setExported(0)
    try {
      await exportCsv(name, status, setExported)
      // Let the finished count show before the button resets.
      await new Promise((resolve) => setTimeout(resolve, EXPORT_DONE_MS))
    } catch {
      setFailed(true)
    } finally {
      setExported(null)
    }
  }
  const fresh = counts?.[initial] ?? 0

  return (
    <main id="main">
      <header class="page-head">
        <div>
          <nav class="crumbs" aria-label={t('list.breadcrumb')}>
            <Link to="">{t('nav.forms')}</Link>
            <span aria-hidden="true">/</span>
          </nav>
          <h1 class="page-title">{label(form.label)}</h1>
          {counts !== null && fresh > 0 && (
            <p class="page-sub">{t('forms.new_count', { n: fresh })}</p>
          )}
        </div>
        <div class="actions">
          <button
            type="button"
            class="btn"
            disabled={exported !== null}
            onClick={() => void runExport()}
          >
            <Icon name="download" />
            {exported === null
              ? t('forms.export')
              : t('forms.exporting', {
                  pct: inScope === 0 ? 100 : Math.min(100, Math.round((exported / inScope) * 100)),
                })}
          </button>
        </div>
      </header>
      <div class="content">
        <div class="toolbar">
          {/* biome-ignore lint/a11y/useSemanticElements: the chip row is a flex container; a fieldset would need resets */}
          <div class="chips chips--scroll" role="group" aria-label={t('forms.status')}>
            <button
              type="button"
              class="chip"
              aria-pressed={status === ''}
              onClick={() => setStatus('')}
            >
              {t('forms.all')} <b>{total}</b>
            </button>
            {form.statuses.map((s) => (
              <button
                key={s.key}
                type="button"
                class="chip"
                aria-pressed={status === s.key}
                onClick={() => setStatus(s.key)}
              >
                {label(s.label)} <b>{counts?.[s.key] ?? 0}</b>
              </button>
            ))}
          </div>
        </div>
        {failed && <p role="alert">{t('error.generic')}</p>}
        {rows === null && !failed && <PageLoading />}
        {rows !== null && rows.length === 0 && (
          <EmptyState icon="inbox" title={t('forms.empty')}>
            {t('forms.empty_body')}
          </EmptyState>
        )}
        {rows !== null && rows.length > 0 && (
          <ul class="inbox">
            {rows.map((r) => {
              const sum = summarize(form, r)
              return (
                <li key={r.id} class={`inbox-row${r.id === openId ? ' is-open' : ''}`}>
                  {r.status === initial ? (
                    <span class="dot" title={statusLabel(r.status)} />
                  ) : (
                    <span />
                  )}
                  <span>
                    <Link class="inbox-row__link" to={`forms/${name}/${r.id}`}>
                      {sum.title === '' ? t('forms.request') : sum.title}
                    </Link>
                    <span class="inbox-row__sub">{sum.sub.join(' · ')}</span>
                  </span>
                  <span class="inbox-row__msg">
                    {sum.photos && (
                      <>
                        <Icon name="image" />
                        <span class="sr">{t('forms.has_photos')}</span>
                      </>
                    )}{' '}
                    {sum.message}
                  </span>
                  <span class={`status-word${r.status === initial ? ' status-word--new' : ''}`}>
                    {statusLabel(r.status)}
                  </span>
                  <span class="inbox-row__date">{clock(r.createdAt)}</span>
                </li>
              )
            })}
          </ul>
        )}
        {next !== null && (
          <div class="load-more">
            <button
              type="button"
              class="btn"
              disabled={loadingMore}
              onClick={() => void loadMore()}
            >
              {t('forms.load_more')}
            </button>
          </div>
        )}
      </div>
      {current !== null && openId !== undefined && (
        <SubmissionDetail
          key={current.id}
          form={form}
          submission={current}
          onChange={changed}
          onDeleted={deleted}
          onClose={() => navigate(`forms/${name}`)}
        />
      )}
    </main>
  )
}
