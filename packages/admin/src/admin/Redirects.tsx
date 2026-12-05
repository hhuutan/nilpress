import type { VNode } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { ApiFailure, del, get, put } from '../lib/api'
import { t } from '../lib/i18n'
import type { Params } from '../lib/router'
import { nfc } from '../lib/text'
import {
  Button,
  Dialog,
  Drawer,
  EmptyState,
  Field,
  Icon,
  PageLoading,
  Pagination,
  Table,
} from '../ui'
import { showToast } from '../ui/Toast'

type Code = 301 | 302 | 410
type Redirect = {
  from: string
  to: string | null
  code: Code
  createdAt: string
  source: 'auto' | 'manual'
}

const PAGE = 20

// These mirror the core's redirect path validation (`site/redirects.ts`); the API still decides.
const PATH_RE = /^\/(?![/\\])[^\s\\]*$/
const HTTPS_RE = /^https:\/\/[^\s\\/]+(?:\/[^\s\\]*)?$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_RE = /[\u0000-\u001f\u007f]/
const BASE = 'https://x.invalid'

const isPath = (v: string) => PATH_RE.test(v)

/** The message for an invalid `from`, else null. */
export function fromError(from: string): string | null {
  if (!isPath(from) || CONTROL_RE.test(from)) return t('redirects.err.from')
  if (from.includes('?') || from.includes('#')) return t('redirects.err.from_query')
  return null
}

/** The message for an invalid `to`, else null. */
export function toError(from: string, to: string): string | null {
  if (!(isPath(to) || HTTPS_RE.test(to)) || CONTROL_RE.test(to)) return t('redirects.err.to')
  if (to.includes('#')) return t('redirects.err.to_fragment')
  if (isPath(to)) {
    let pathname: string
    try {
      pathname = new URL(to, BASE).pathname
    } catch {
      return t('redirects.err.to')
    }
    if (pathname.startsWith('//')) return t('redirects.err.to')
    if (to === from) return t('redirects.err.loop')
  }
  return null
}

function RedirectForm(props: {
  initial: Redirect | null
  /** Open a 410 row as a 301. */
  convert: boolean
  onClose: () => void
  onSaved: (r: Redirect) => void
}): VNode {
  const { initial } = props
  const [from, setFrom] = useState(initial?.from ?? '')
  const [code, setCode] = useState<Code>(props.convert ? 301 : (initial?.code ?? 301))
  const [to, setTo] = useState(props.convert ? '' : (initial?.to ?? ''))
  const [errors, setErrors] = useState<{ from?: string; to?: string }>({})
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const editing = initial !== null

  const save = async (e: Event) => {
    e.preventDefault()
    const found: typeof errors = {}
    const fromProblem = fromError(from)
    if (fromProblem !== null) found.from = fromProblem
    if (code !== 410) {
      const toProblem = toError(from, to)
      if (toProblem !== null) found.to = toProblem
    }
    setErrors(found)
    setProblem(null)
    if (Object.keys(found).length > 0) return
    setBusy(true)
    try {
      const saved = await put<Redirect>(
        `/redirects/${encodeURIComponent(from)}`,
        code === 410 ? { code } : { to, code },
      )
      props.onSaved(saved)
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 0) setProblem(t('error.network'))
      else if (error instanceof ApiFailure && error.status === 400) setProblem(error.message)
      else setProblem(error instanceof ApiFailure ? error.message : t('error.generic'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Drawer
      title={editing ? t('redirects.edit') : t('redirects.add')}
      onClose={props.onClose}
      footer={
        <>
          <Button variant="primary" type="submit" form="redirect-form" disabled={busy}>
            {t('redirects.save')}
          </Button>
          <Button onClick={props.onClose}>{t('action.cancel')}</Button>
        </>
      }
    >
      <form id="redirect-form" onSubmit={(e) => void save(e)} noValidate>
        {problem !== null && (
          <div class="callout callout--danger" role="alert">
            <Icon name="alert" />
            <p>{problem}</p>
          </div>
        )}
        <Field
          label={t('redirects.from')}
          hint={t('redirects.from_hint')}
          error={errors.from ?? null}
          required
        >
          {({ id, describedBy, invalid }) => (
            <input
              class="input input--mono"
              id={id}
              value={from}
              readOnly={editing}
              autocomplete="off"
              aria-invalid={invalid}
              aria-describedby={describedBy}
              onInput={(e) => setFrom(nfc((e.target as HTMLInputElement).value))}
            />
          )}
        </Field>
        <Field label={t('redirects.type')}>
          {({ id }) => (
            <select
              class="select"
              id={id}
              value={String(code)}
              onChange={(e) => setCode(Number((e.target as HTMLSelectElement).value) as Code)}
            >
              <option value="301">{t('redirects.code_301')}</option>
              <option value="302">{t('redirects.code_302')}</option>
              <option value="410">{t('redirects.code_410')}</option>
            </select>
          )}
        </Field>
        {code !== 410 && (
          <Field
            label={t('redirects.to')}
            hint={t('redirects.to_hint')}
            error={errors.to ?? null}
            required
          >
            {({ id, describedBy, invalid }) => (
              <input
                class="input input--mono"
                id={id}
                value={to}
                autocomplete="off"
                aria-invalid={invalid}
                aria-describedby={describedBy}
                onInput={(e) => setTo(nfc((e.target as HTMLInputElement).value))}
              />
            )}
          </Field>
        )}
      </form>
    </Drawer>
  )
}

/** Redirects and gone pages (`/settings/redirects`). */
export function Redirects(_props: { params: Params }): VNode {
  const [rows, setRows] = useState<Redirect[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [q, setQ] = useState('')
  const [page, setPage] = useState(0)
  const [form, setForm] = useState<{ row: Redirect | null; convert: boolean } | null>(null)
  const [deleting, setDeleting] = useState<Redirect | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    get<Redirect[]>('/redirects').then(
      (r) => live && setRows(r),
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [])

  const needle = q.trim().toLowerCase()
  const filtered = (rows ?? []).filter(
    (r) =>
      needle === '' ||
      r.from.toLowerCase().includes(needle) ||
      (r.to ?? '').toLowerCase().includes(needle),
  )
  const from = page * PAGE
  const shown = filtered.slice(from, from + PAGE)

  const remove = async () => {
    if (deleting === null) return
    setBusy(true)
    try {
      await del(`/redirects/${encodeURIComponent(deleting.from)}`)
      setRows((rows ?? []).filter((r) => r.from !== deleting.from))
      showToast({ kind: 'success', message: t('redirects.deleted') })
    } catch (error) {
      showToast({
        kind: 'error',
        message:
          error instanceof ApiFailure && error.status !== 0 ? error.message : t('error.generic'),
      })
    } finally {
      setBusy(false)
      setDeleting(null)
    }
  }

  const add = (
    <Button variant="primary" onClick={() => setForm({ row: null, convert: false })}>
      <Icon name="plus" />
      {t('redirects.add')}
    </Button>
  )

  return (
    <main id="main">
      <header class="page-head">
        <div>
          <nav class="crumbs" aria-label={t('nav.admin')}>
            <span>{t('nav.settings')}</span>
            <span aria-hidden="true">/</span>
          </nav>
          <h1 class="page-title">{t('nav.redirects')}</h1>
          <p class="page-sub">{t('redirects.sub')}</p>
        </div>
        <div class="actions">{add}</div>
      </header>
      <div class="content">
        {failed && <p role="alert">{t('error.generic')}</p>}
        {rows === null && !failed && <PageLoading />}
        {rows !== null && rows.length === 0 && (
          <EmptyState icon="link" title={t('redirects.empty')} action={add}>
            {t('redirects.empty_body')}
          </EmptyState>
        )}
        {rows !== null && rows.length > 0 && (
          <>
            <form class="toolbar" onSubmit={(e) => e.preventDefault()}>
              <div class="search">
                <Icon name="search" />
                <label class="sr" for="redirect-q">
                  {t('redirects.search')}
                </label>
                <input
                  class="input"
                  id="redirect-q"
                  type="search"
                  placeholder={t('redirects.search_placeholder')}
                  value={q}
                  onInput={(e) => {
                    setQ(nfc((e.target as HTMLInputElement).value))
                    setPage(0)
                  }}
                />
              </div>
              <span class="toolbar__count">{t('redirects.count', { n: filtered.length })}</span>
            </form>
            {filtered.length === 0 ? (
              <EmptyState icon="search" title={t('list.no_match')} />
            ) : (
              <Table
                caption={t('nav.redirects')}
                rows={shown}
                rowKey={(r) => r.from}
                columns={[
                  {
                    key: 'from',
                    header: t('redirects.from'),
                    render: (r) => <code>{r.from}</code>,
                  },
                  {
                    key: 'to',
                    main: true,
                    header: t('redirects.to'),
                    render: (r) =>
                      r.to === null ? (
                        <span class="muted">{t('redirects.gone')}</span>
                      ) : (
                        <code>{r.to}</code>
                      ),
                  },
                  {
                    key: 'code',
                    header: t('redirects.code'),
                    class: 't-meta',
                    render: (r) => String(r.code),
                  },
                  {
                    key: 'source',
                    header: t('redirects.source'),
                    class: 't-meta',
                    render: (r) =>
                      r.source === 'auto' ? t('redirects.auto') : t('redirects.manual'),
                  },
                  {
                    key: 'actions',
                    header: t('redirects.actions'),
                    render: (r) => (
                      <span class="actions">
                        <Button
                          aria-label={
                            r.code === 410
                              ? t('redirects.change_named', { from: r.from })
                              : t('redirects.edit_named', { from: r.from })
                          }
                          onClick={() => setForm({ row: r, convert: r.code === 410 })}
                        >
                          {r.code === 410 ? t('redirects.change') : t('redirects.edit_row')}
                        </Button>
                        <Button
                          variant="danger"
                          aria-label={t('redirects.delete_row', { from: r.from })}
                          onClick={() => setDeleting(r)}
                        >
                          <Icon name="trash" />
                          {t('redirects.delete')}
                        </Button>
                      </span>
                    ),
                  },
                ]}
              />
            )}
            {filtered.length > PAGE && (
              <Pagination
                from={from + 1}
                to={from + shown.length}
                total={filtered.length}
                hasPrev={page > 0}
                hasNext={from + PAGE < filtered.length}
                onPrev={() => setPage(page - 1)}
                onNext={() => setPage(page + 1)}
              />
            )}
          </>
        )}
      </div>
      {form !== null && (
        <RedirectForm
          initial={form.row}
          convert={form.convert}
          onClose={() => setForm(null)}
          onSaved={(saved) => {
            const others = (rows ?? []).filter((r) => r.from !== saved.from)
            const had = form.row !== null
            setRows(
              had
                ? (rows ?? []).map((r) => (r.from === form.row?.from ? saved : r))
                : [...others, saved].sort((a, b) => a.from.localeCompare(b.from)),
            )
            setForm(null)
            showToast({ kind: 'success', message: t('redirects.saved') })
          }}
        />
      )}
      {deleting !== null && (
        <Dialog
          title={t('redirects.delete_title')}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button onClick={() => setDeleting(null)}>{t('action.cancel')}</Button>
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                {t('redirects.delete_confirm')}
              </Button>
            </>
          }
        >
          <p>{t('redirects.delete_body', { from: deleting.from })}</p>
        </Dialog>
      )}
    </main>
  )
}
