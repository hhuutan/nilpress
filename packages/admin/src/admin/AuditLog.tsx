import type { VNode } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { get } from '../lib/api'
import { dateTime } from '../lib/format'
import { label, t } from '../lib/i18n'
import { nameOf } from '../lib/people'
import type { Params } from '../lib/router'
import { schema } from '../lib/session'
import { EmptyState, PageLoading, Pagination, Table } from '../ui'

type Entry = {
  id: string
  at: string
  actor: string | null
  action: string
  targetType: string
  targetId: string | null
  summary: Record<string, unknown>
}
type Page = { items: Entry[]; next: string | null }

const LIMIT = 25

// The actions core writes (`audit/audit.ts`). `entry.afterSave` also covers a discarded draft:
// core cannot tell the two apart.
const ACTIONS = new Set([
  'entry.afterSave',
  'entry.reviewRequested',
  'entry.afterPublish',
  'entry.afterUnpublish',
  'entry.afterDelete',
  'media.uploaded',
  'media.updated',
  'media.deleted',
  'form.submitted',
  'form.updated',
  'form.deleted',
  'auth.login',
  'auth.logout',
])
const CHANGED: Record<string, string[]> = {
  'user.changed': ['create', 'update', 'delete', 'password', 'passkey.create', 'passkey.delete'],
  'role.changed': ['create', 'update', 'delete'],
  'token.changed': ['create', 'revoke'],
  'redirect.changed': ['put', 'delete'],
}

/** The readable label of an audit action; an unknown action shows as written. */
export function actionLabel(entry: Pick<Entry, 'action' | 'summary'>): string {
  const { action } = entry
  if (ACTIONS.has(action)) return t(`audit.action.${action}`)
  const subs = CHANGED[action]
  if (subs !== undefined) {
    const sub = entry.summary.action
    return typeof sub === 'string' && subs.includes(sub)
      ? t(`audit.action.${action}.${sub}`)
      : t(`audit.action.${action}`)
  }
  return action
}

const STATIC_TARGETS = ['media', 'auth', 'user', 'role', 'token', 'redirect']

function targetLabel(type: string): string {
  const [kind, name] = [type.split(':')[0] ?? type, type.slice(type.indexOf(':') + 1)]
  if (type.includes(':') && kind === 'entry') {
    const col = schema.value?.collections.find((c) => c.name === name)
    return col === undefined ? type : label(col.label)
  }
  if (type.includes(':') && kind === 'form') {
    const form = schema.value?.forms.find((f) => f.name === name)
    return form === undefined ? type : label(form.label)
  }
  return STATIC_TARGETS.includes(type) ? t(`audit.target.${type}`) : type
}

/** A singleton has one row, whose id is the literal `_`: showing it says nothing. */
function showsId(e: { targetType: string; targetId: string | null }): boolean {
  if (e.targetId === null || e.targetId === '_') return false
  if (!e.targetType.startsWith('entry:')) return true
  const name = e.targetType.slice('entry:'.length)
  return schema.value?.collections.find((c) => c.name === name)?.singleton !== true
}

function Actor(props: { id: string | null }): VNode {
  if (props.id === null) return <span class="muted">{t('audit.system')}</span>
  const name = nameOf(props.id).value
  return <span>{name ?? t('audit.unknown_user')}</span>
}

/** The audit log (`/audit`), newest first, with keyset paging. */
export function AuditLog(_props: { params: Params }): VNode {
  const [targetType, setTargetType] = useState('')
  // Cursors of the pages visited: stack[i] is the `before` that loads page i (the first is null).
  const [stack, setStack] = useState<(string | null)[]>([null])
  const [page, setPage] = useState<Page | null>(null)
  const [failed, setFailed] = useState(false)
  const cursor = stack[stack.length - 1] ?? null

  useEffect(() => {
    let live = true
    setPage(null)
    setFailed(false)
    get<Page>('/audit', {
      target_type: targetType === '' ? undefined : targetType,
      before: cursor ?? undefined,
      limit: LIMIT,
    }).then(
      (p) => live && setPage(p),
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [targetType, cursor])

  const types = [
    ...(schema.value?.collections ?? []).map((c) => `entry:${c.name}`),
    ...(schema.value?.forms ?? []).map((f) => `form:${f.name}`),
    ...STATIC_TARGETS,
  ]
  const index = stack.length - 1
  const from = index * LIMIT + 1

  return (
    <main id="main">
      <header class="page-head">
        <div>
          <nav class="crumbs" aria-label={t('nav.admin')}>
            <span>{t('nav.admin')}</span>
            <span aria-hidden="true">/</span>
          </nav>
          <h1 class="page-title">{t('nav.audit')}</h1>
          <p class="page-sub">{t('audit.sub')}</p>
        </div>
      </header>
      <div class="content">
        <form class="toolbar" onSubmit={(e) => e.preventDefault()}>
          <label class="sr" for="audit-target">
            {t('audit.target')}
          </label>
          <select
            class="select"
            id="audit-target"
            value={targetType}
            onChange={(e) => {
              setTargetType((e.target as HTMLSelectElement).value)
              setStack([null])
            }}
          >
            <option value="">{t('audit.target_all')}</option>
            {types.map((type) => (
              <option key={type} value={type}>
                {targetLabel(type)}
              </option>
            ))}
          </select>
        </form>
        {failed && <p role="alert">{t('error.generic')}</p>}
        {page === null && !failed && <PageLoading />}
        {page !== null &&
          (page.items.length === 0 ? (
            <EmptyState icon="clock" title={t('audit.empty')} />
          ) : (
            <>
              <Table
                caption={t('nav.audit')}
                rows={page.items}
                rowKey={(e) => e.id}
                columns={[
                  {
                    key: 'at',
                    main: false,
                    header: t('audit.time'),
                    class: 't-meta',
                    render: (e) => <time dateTime={e.at}>{dateTime(e.at)}</time>,
                  },
                  {
                    key: 'actor',
                    main: false,
                    header: t('audit.actor'),
                    render: (e) => <Actor id={e.actor} />,
                  },
                  {
                    key: 'action',
                    main: false,
                    header: t('audit.action'),
                    render: (e) => actionLabel(e),
                  },
                  {
                    key: 'target',
                    main: true,
                    header: t('audit.target'),
                    render: (e) => (
                      <>
                        {targetLabel(e.targetType)}
                        {showsId(e) && (
                          <>
                            {' '}
                            <code class="muted">{e.targetId}</code>
                          </>
                        )}
                      </>
                    ),
                  },
                ]}
              />
              <Pagination
                from={from}
                to={from + page.items.length - 1}
                hasPrev={index > 0}
                hasNext={page.next !== null}
                onPrev={() => setStack(stack.slice(0, -1))}
                onNext={() => page.next !== null && setStack([...stack, page.next])}
              />
            </>
          ))}
      </div>
    </main>
  )
}
