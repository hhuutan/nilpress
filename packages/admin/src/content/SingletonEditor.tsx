import type { VNode } from 'preact'
import { label, t } from '../lib/i18n'
import { Link, type Params } from '../lib/router'
import { schema } from '../lib/session'
import { Editor } from './Editor'

/**
 * A singleton's editor: `content/:collection` for a singleton collection, `settings/site` and
 * `settings/theme` for the built-ins (`builtin`).
 */
export function SingletonEditor(props: {
  params: Params
  builtin?: 'site' | 'theme'
}): VNode | null {
  const col = schema.value?.collections.find((c) =>
    props.builtin === undefined ? c.name === props.params.collection : c.builtin === props.builtin,
  )
  if (col === undefined || !col.singleton) return null
  const settings = col.builtin !== null
  return (
    <Editor
      key={col.name}
      col={col}
      id="_"
      title={label(col.label)}
      crumbs={
        <>
          <Link to="">{settings ? t('nav.settings') : t('nav.content')}</Link>
          <span aria-hidden="true">/</span>
        </>
      }
    />
  )
}
