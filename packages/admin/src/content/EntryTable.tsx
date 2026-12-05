import type { AdminField, EntrySummary } from '@nilpress/core/shared'
import type { JSX, VNode } from 'preact'
import { relativeDate } from '../lib/format'
import { label, t } from '../lib/i18n'
import { Link } from '../lib/router'
import { type Column, Table } from '../ui'
import { collectionByName, collectionLabel, entryHref, PersonName, Stamps } from './entries'

function Title(props: { entry: EntrySummary; current: boolean }): VNode {
  const { entry } = props
  return (
    <>
      <Link to={entryHref(entry)} aria-current={props.current ? 'true' : undefined}>
        {entry.title ?? t('list.untitled')}
      </Link>
      {entry.reviewRequestedAt !== null && <span class="tag t-review">{t('list.in_review')}</span>}
      {entry.slug !== null && <span class="t-sub">{entry.slug}</span>}
    </>
  )
}

function When(props: { at: string; by: string | null }): VNode {
  return (
    <>
      {relativeDate(props.at)}
      {props.by !== null && ' · '}
      <PersonName id={props.by} />
    </>
  )
}

/**
 * The list table shared by a collection and the review queue: Title (+ slug), an optional
 * relation column, Languages, and Updated (or Sent, in the queue).
 */
export function EntryTable(props: {
  rows: EntrySummary[]
  /** The first single-relation shared field and the titles of what it points at. */
  relation?: { field: AdminField; titles: Record<string, string> }
  /** Review queue: show the collection and when the review was requested. */
  queue?: boolean
  /** List B's selection (from 1600px): the selected row and the rows' handlers. */
  selection?: {
    isSelected: (row: EntrySummary) => boolean
    rowAttrs: (row: EntrySummary) => JSX.HTMLAttributes<HTMLTableRowElement>
  }
}): VNode {
  const { selection } = props
  const columns: Column<EntrySummary>[] = [
    {
      key: 'title',
      header: t('list.title'),
      render: (e) => <Title entry={e} current={selection?.isSelected(e) === true} />,
    },
  ]
  if (props.queue === true) {
    columns.push({
      key: 'collection',
      header: t('review.collection'),
      class: 't-cat',
      render: (e) => {
        const col = collectionByName(e.collection)
        return col === undefined ? e.collection : label(col.label)
      },
    })
  }
  const { relation } = props
  if (relation !== undefined) {
    columns.push({
      key: 'relation',
      header: label(relation.field.label),
      class: 't-cat',
      hideOnPhone: true,
      render: (e) => {
        const id = e.shared[relation.field.name]
        return typeof id === 'string' ? (relation.titles[id] ?? '') : ''
      },
    })
  }
  columns.push({
    key: 'languages',
    header: t('list.languages'),
    quietLabel: true,
    render: (e) => <Stamps entry={e} />,
  })
  columns.push(
    props.queue === true
      ? {
          key: 'sent',
          header: t('review.sent'),
          quietLabel: true,
          class: 't-meta',
          render: (e) => (
            <When at={e.reviewRequestedAt ?? e.updatedAt} by={e.reviewRequestedBy ?? e.updatedBy} />
          ),
        }
      : {
          key: 'updated',
          header: t('list.updated'),
          quietLabel: true,
          class: 't-meta',
          render: (e) => <When at={e.updatedAt} by={e.updatedBy} />,
        },
  )
  return (
    <Table
      columns={columns}
      rows={props.rows}
      rowKey={(e) => `${e.collection}:${e.id}`}
      {...(selection === undefined ? {} : { rowAttrs: selection.rowAttrs })}
      caption={
        props.queue === true ? t('nav.review') : collectionLabel(props.rows[0]?.collection ?? '')
      }
    />
  )
}
