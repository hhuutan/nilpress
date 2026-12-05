import type { AdminCollection } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { label, t } from '../lib/i18n'
import { Link } from '../lib/router'
import { Icon } from '../ui'

/** The "New" dropdown: one link per collection the caller can create in. */
export function NewMenu(props: { collections: AdminCollection[] }): VNode {
  const details = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const close = () => details.current?.removeAttribute('open')
    const onDown = (e: Event) => {
      if (!details.current?.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [])
  return (
    <details class="dropdown" ref={details}>
      <summary class="btn btn--primary">
        <Icon name="plus" />
        {t('action.new')}
        <Icon name="chevron-down" />
      </summary>
      <div class="menu" role="menu">
        {props.collections.map((col) => (
          <Link key={col.name} to={`content/${col.name}/new`} role="menuitem">
            <Icon name="folder" />
            {label(col.label)}
          </Link>
        ))}
      </div>
    </details>
  )
}
