import type { EntryDocument, EntrySummary } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { get } from '../lib/api'
import { t } from '../lib/i18n'
import { EmptyState, PageLoading } from '../ui'
import { EntryTable } from './EntryTable'
import { summaryFrom } from './entries'
import { useListSelection } from './listSelection'
import { QueueSummary, QuickEntry, QuickView } from './QuickView'

/** A queue row in the URL: entries of different collections can share an id. */
const keyOf = (e: Pick<EntrySummary, 'collection' | 'id'>) => `${e.collection}:${e.id}`

/** The review queue: entries waiting for a publisher, newest request first. */
export function ReviewQueue(): VNode {
  const [items, setItems] = useState<EntrySummary[] | null>(null)
  const [failed, setFailed] = useState(false)
  const selection = useListSelection({ path: 'reviews', rows: items ?? [], keyOf })
  useEffect(() => {
    let live = true
    get<{ items: EntrySummary[] }>('/reviews').then(
      (r) => live && setItems(r.items),
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [])

  // A row leaves the queue once its review request is gone (published, or request withdrawn).
  const onChanged = (doc: EntryDocument) =>
    setItems((prev) =>
      prev === null
        ? prev
        : prev.flatMap((e) =>
            keyOf(e) !== keyOf(doc)
              ? [e]
              : doc.reviewRequestedAt === null
                ? []
                : [summaryFrom(e, doc)],
          ),
    )
  const at = selection.selected?.indexOf(':') ?? -1
  const picked =
    selection.selected === null || at < 1
      ? null
      : { collection: selection.selected.slice(0, at), id: selection.selected.slice(at + 1) }

  const list = (
    <div class="content">
      {failed && <p role="alert">{t('error.generic')}</p>}
      {items === null && !failed && <PageLoading />}
      {items !== null &&
        (items.length === 0 ? (
          <EmptyState icon="review" title={t('review.empty')}>
            {t('review.empty_body')}
          </EmptyState>
        ) : (
          <EntryTable
            rows={items}
            queue
            {...(selection.docked
              ? {
                  selection: {
                    isSelected: (e: EntrySummary) => keyOf(e) === selection.selected,
                    rowAttrs: selection.rowAttrs,
                  },
                }
              : {})}
          />
        ))}
    </div>
  )
  return (
    <main id="main" class={selection.docked ? 'page--master' : undefined}>
      <header class="page-head">
        <div>
          <h1 class="page-title">{t('nav.review')}</h1>
          <p class="page-sub">{t('review.sub')}</p>
        </div>
      </header>
      {selection.docked ? (
        <div class="master">
          {list}
          <QuickView {...(picked === null ? {} : { onClose: () => selection.select(null) })}>
            {picked === null ? (
              <QueueSummary
                total={items?.filter((e) => e.reviewRequestedAt !== null).length ?? 0}
              />
            ) : (
              <QuickEntry
                key={selection.selected}
                collection={picked.collection}
                id={picked.id}
                onClose={() => selection.select(null)}
                onChanged={onChanged}
              />
            )}
          </QuickView>
        </div>
      ) : (
        list
      )}
    </main>
  )
}
