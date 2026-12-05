import type {
  AdminField,
  CollectionCounts,
  EntryDocument,
  EntrySummary,
} from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { get } from '../lib/api'
import { label, t } from '../lib/i18n'
import { languageName } from '../lib/language'
import { can } from '../lib/perms'
import { Link, navigate, type Params, useRoute } from '../lib/router'
import { bootstrap } from '../lib/session'
import { nfc } from '../lib/text'
import { canEditContent } from '../shell/Nav'
import { EmptyState, Icon, PageLoading, Pagination } from '../ui'
import { EntryTable } from './EntryTable'
import { collectionByName, inSentence, perLanguage, summaryFrom } from './entries'
import { SELECTED, useListSelection, withQuery } from './listSelection'
import { CollectionSummary, type ListFilter, QuickEntry, QuickView } from './QuickView'

const PAGE = 20
const SHORTLIST = 5
const DEFAULT_SORT = '-updated_at'

/**
 * The list's filters live in the URL (`?q=&status=&locale=&missing=&sort=`), so the quick
 * view's counts can link to them and reload or Back keeps them. `status=review` keeps the
 * entries waiting for review; `missing=<code>` those without that language.
 */
type Filters = { q: string; status: string; locale: string; missing: string; sort: string }

function filtersOf(search: string): Filters {
  const p = new URLSearchParams(search)
  return {
    q: p.get('q') ?? '',
    status: p.get('status') ?? '',
    locale: p.get('locale') ?? '',
    missing: p.get('missing') ?? '',
    sort: p.get('sort') ?? DEFAULT_SORT,
  }
}

/** The Language select's value: a language, `missing:<code>` or ''. */
const languageValue = (f: Filters) => (f.missing !== '' ? `missing:${f.missing}` : f.locale)

/** Plain list entries, as far as the title lookup needs them. */
type TitleItems = { items: { id: string; fields: Record<string, unknown> }[] }

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms)
    return () => clearTimeout(id)
  }, [value, ms])
  return v
}

export function CollectionList(props: { params: Params }): VNode | null {
  const col = collectionByName(props.params.collection ?? '')
  const name = col?.name ?? ''
  const base = `content/${name}`
  const route = useRoute()
  const filters = filtersOf(route.search)
  const filterKey = JSON.stringify(filters)
  const [query, setQuery] = useState(filters.q)
  const [at, setAt] = useState({ key: '', offset: 0 })
  const offset = at.key === `${name}|${filterKey}` ? at.offset : 0
  const [page, setPage] = useState<{ items: EntrySummary[]; total: number } | null>(null)
  const [titles, setTitles] = useState<Record<string, string>>({})
  const [failed, setFailed] = useState(false)
  const typed = useDebounced(query, 300)
  const selection = useListSelection({ path: base, rows: page?.items ?? [], keyOf: (e) => e.id })
  const [counts, setCounts] = useState<CollectionCounts | null>(null)
  const [notLive, setNotLive] = useState<EntrySummary[] | null>(null)
  const [written, setWritten] = useState(0)

  /** Changes the URL's filters; the page goes back to the first. */
  const change = (patch: Partial<Filters>) => {
    const next: Record<string, string | null> = {}
    for (const [key, value] of Object.entries(patch)) {
      next[key] = key === 'sort' && value === DEFAULT_SORT ? null : (value ?? null)
    }
    navigate(withQuery(base, next), { replace: true })
  }

  // The search box writes to the URL once typing stops, and follows the URL when something else
  // changes it (a count link clears it). Its own write is not copied back: a character typed
  // since would be lost.
  const sentQ = useRef(filters.q)
  useEffect(() => {
    if (filters.q === sentQ.current) return
    sentQ.current = filters.q
    setQuery(filters.q)
  }, [filters.q])
  useEffect(() => {
    if (typed === filters.q) return
    sentQ.current = typed
    change({ q: typed })
  }, [typed])

  const filtered =
    filters.q !== '' || filters.status !== '' || filters.locale !== '' || filters.missing !== ''
  // After a write from the quick view a filtered list may no longer hold the entry: reload it.
  const reload = filtered ? written : 0

  // New collection: start over.
  useEffect(() => {
    setPage(null)
    setCounts(null)
    setNotLive(null)
  }, [name])

  useEffect(() => {
    if (col === undefined) return
    let live = true
    setFailed(false)
    get<{ items: EntrySummary[]; total: number }>(`/collections/${encodeURIComponent(name)}`, {
      version: 'draft',
      locale: '*',
      hasLocale: filters.locale === '' ? undefined : filters.locale,
      missingLocale: filters.missing === '' ? undefined : filters.missing,
      status: filters.status === '' || filters.status === 'review' ? undefined : filters.status,
      review: filters.status === 'review' ? 'requested' : undefined,
      q: filters.q === '' ? undefined : filters.q,
      sort: filters.sort,
      limit: PAGE,
      offset,
    }).then(
      (result) => live && setPage(result),
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [name, filterKey, offset, reload])

  // The quick view's summary (from 1600px): the counts and the first entries not live yet.
  useEffect(() => {
    if (col === undefined || !selection.docked) return
    let live = true
    const path = `/collections/${encodeURIComponent(name)}`
    get<CollectionCounts>(`${path}/counts`).then(
      (c) => live && setCounts(c),
      () => undefined, // The summary shows "…" instead.
    )
    if (col.drafts) {
      get<{ items: EntrySummary[] }>(path, {
        version: 'draft',
        locale: '*',
        status: 'unpublished',
        limit: SHORTLIST,
        count: false,
      }).then(
        (r) => live && setNotLive(r.items),
        () => undefined,
      )
    }
    return () => {
      live = false
    }
  }, [name, selection.docked, written])

  const relation: AdminField | undefined = col?.fields.find(
    (f) => f.kind === 'relation' && f.many !== true && !f.localized && f.to !== undefined,
  )

  // One request per page for the titles of the first single-relation field.
  useEffect(() => {
    if (page === null || relation === undefined || relation.to === undefined) return
    const target = collectionByName(relation.to)
    const ids = [
      ...new Set(
        page.items
          .map((e) => e.shared[relation.name])
          .filter((id): id is string => typeof id === 'string' && id !== ''),
      ),
    ]
    if (target === undefined || target.titleField === null || ids.length === 0) return
    const titleField = target.titleField
    let live = true
    get<TitleItems>(`/collections/${encodeURIComponent(target.name)}`, {
      ids,
      version: canEditContent(target) ? 'draft' : undefined,
    }).then(
      (result) => {
        if (!live) return
        const next: Record<string, string> = {}
        for (const item of result.items) {
          const title = item.fields[titleField]
          if (typeof title === 'string') next[item.id] = title
        }
        setTitles((prev) => ({ ...prev, ...next }))
      },
      () => undefined, // Titles are decoration.
    )
    return () => {
      live = false
    }
  }, [page, relation])

  const locales = bootstrap.value?.locales.available ?? []
  const multi = col !== undefined && perLanguage(col)
  if (col === undefined) return null

  const plural = label(col.label)
  const creatable = can(col.access.create)
  const newLink = (
    <Link class="btn btn--primary" to={`content/${name}/new`}>
      <Icon name="plus" />
      {t('action.new')}
    </Link>
  )
  const active = [filters.status, languageValue(filters)].filter((v) => v !== '').length
  const empty = page !== null && page.total === 0 && !filtered
  const setOffset = (n: number) => setAt({ key: `${name}|${filterKey}`, offset: n })

  /** A count's link: the list with only that filter (and nothing selected). */
  const hrefOf = (filter: ListFilter): string => {
    const p = new URLSearchParams()
    for (const [key, value] of Object.entries(filter)) if (value !== undefined) p.set(key, value)
    return `${base}?${p.toString()}`
  }
  const onChanged = (doc: EntryDocument) => {
    setPage((prev) =>
      prev === null
        ? prev
        : { ...prev, items: prev.items.map((e) => (e.id === doc.id ? summaryFrom(e, doc) : e)) },
    )
    setWritten((n) => n + 1)
  }
  const relationTitles = relation === undefined ? undefined : titles

  const listBody = (
    <div class="content">
      {failed && <p role="alert">{t('error.generic')}</p>}
      {page === null && !failed && <PageLoading />}
      {empty && (
        <EmptyState
          icon="folder"
          title={t('list.empty_title', { name: inSentence(plural) })}
          action={creatable ? newLink : undefined}
        >
          {t('list.empty_body')}
        </EmptyState>
      )}
      {page !== null && !empty && (
        <>
          <form class="toolbar" onSubmit={(e) => e.preventDefault()}>
            {col.searchable && (
              <div class="search">
                <Icon name="search" />
                <label class="sr" for="list-q">
                  {t('list.search_label', { name: inSentence(plural) })}
                </label>
                <input
                  class="input"
                  id="list-q"
                  type="search"
                  placeholder={t('list.search_placeholder')}
                  value={query}
                  onInput={(e) => setQuery(nfc((e.target as HTMLInputElement).value))}
                />
              </div>
            )}
            <details class="filters-toggle">
              <summary class="btn btn--block">
                <Icon name="filter" />
                {t('list.filters')}
                <span class="muted">· {active}</span>
              </summary>
            </details>
            <div class="filters actions">
              <label class="sr" for="f-status">
                {t('list.status')}
              </label>
              <select
                class="select"
                id="f-status"
                value={filters.status}
                onChange={(e) => change({ status: (e.target as HTMLSelectElement).value })}
              >
                <option value="">{t('list.status_all')}</option>
                <option value="unpublished">{t('list.status_unpublished')}</option>
                <option value="published">{t('list.status_published')}</option>
                {col.drafts && <option value="review">{t('list.status_review')}</option>}
              </select>
              {multi && (
                <>
                  <label class="sr" for="f-locale">
                    {t('list.language')}
                  </label>
                  <select
                    class="select"
                    id="f-locale"
                    value={languageValue(filters)}
                    onChange={(e) => {
                      const value = (e.target as HTMLSelectElement).value
                      const missing = value.startsWith('missing:') ? value.slice(8) : ''
                      change({ locale: missing === '' ? value : '', missing })
                    }}
                  >
                    <option value="">{t('list.language_all')}</option>
                    {locales.map((code) => (
                      <option key={code} value={code}>
                        {languageName(code)}
                      </option>
                    ))}
                    {locales.map((code) => (
                      <option key={`missing:${code}`} value={`missing:${code}`}>
                        {t('qv.missing', { language: languageName(code) })}
                      </option>
                    ))}
                  </select>
                </>
              )}
              <label class="sr" for="f-sort">
                {t('list.sort')}
              </label>
              <select
                class="select"
                id="f-sort"
                value={filters.sort}
                onChange={(e) => change({ sort: (e.target as HTMLSelectElement).value })}
              >
                <option value="-updated_at">{t('list.sort_updated')}</option>
                <option value="-created_at">{t('list.sort_created')}</option>
              </select>
            </div>
            <span class="toolbar__count">
              {t('list.count', { n: page.total, name: inSentence(plural) })}
            </span>
          </form>
          {page.items.length === 0 ? (
            <EmptyState icon="search" title={t('list.no_match')} />
          ) : (
            <EntryTable
              rows={page.items}
              {...(relation === undefined ? {} : { relation: { field: relation, titles } })}
              {...(selection.docked
                ? {
                    selection: {
                      isSelected: (e: EntrySummary) => e.id === selection.selected,
                      rowAttrs: selection.rowAttrs,
                    },
                  }
                : {})}
            />
          )}
          <Pagination
            from={page.items.length === 0 ? 0 : offset + 1}
            to={offset + page.items.length}
            total={page.total}
            hasPrev={offset > 0}
            hasNext={offset + PAGE < page.total}
            onPrev={() => setOffset(Math.max(0, offset - PAGE))}
            onNext={() => setOffset(offset + PAGE)}
          />
        </>
      )}
    </div>
  )

  return (
    <main id="main" class={selection.docked ? 'page--master' : undefined}>
      <header class="page-head">
        <div>
          <nav class="crumbs" aria-label={t('list.breadcrumb')}>
            <Link to="">{t('nav.content')}</Link>
            <span aria-hidden="true">/</span>
          </nav>
          <h1 class="page-title">{plural}</h1>
        </div>
        {creatable && <div class="actions">{newLink}</div>}
      </header>
      {selection.docked ? (
        <div class="master">
          {listBody}
          <QuickView
            {...(selection.selected === null ? {} : { onClose: () => selection.select(null) })}
          >
            {selection.selected === null ? (
              <CollectionSummary
                col={col}
                counts={counts}
                notLive={notLive}
                hrefOf={hrefOf}
                selectHref={(id) => withQuery(base, { [SELECTED]: id })}
              />
            ) : (
              <QuickEntry
                key={selection.selected}
                collection={name}
                id={selection.selected}
                {...(relationTitles === undefined ? {} : { titles: relationTitles })}
                onClose={() => selection.select(null)}
                onChanged={onChanged}
              />
            )}
          </QuickView>
        </div>
      ) : (
        listBody
      )}
    </main>
  )
}
