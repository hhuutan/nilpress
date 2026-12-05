import type { VNode } from 'preact'
import { label, t } from '../lib/i18n'
import { can } from '../lib/perms'
import { Link, type Params } from '../lib/router'
import { NotFound } from '../screens/NotFound'
import { Forbidden } from '../ui'
import { Editor } from './Editor'
import { collectionByName } from './entries'

/**
 * `content/:collection/:id` and `content/:collection/new`. Both routes render this component, so
 * a new entry keeps its editor (and what was typed meanwhile) when it takes its own address.
 */
export function EntryEditor(props: { params: Params }): VNode | null {
  const col = collectionByName(props.params.collection ?? '')
  if (col === undefined) return null
  if (col.singleton) return <NotFound />
  const id = props.params.id ?? null
  const name = label(col.label)
  if (id === null && !can(col.access.create)) {
    return <Forbidden area={name} />
  }
  return (
    <Editor
      key={col.name}
      col={col}
      id={id}
      crumbs={
        <>
          <Link to="">{t('nav.content')}</Link>
          <span aria-hidden="true">/</span>
          <Link to={`content/${col.name}`}>{name}</Link>
          <span aria-hidden="true">/</span>
        </>
      }
    />
  )
}
