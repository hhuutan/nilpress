import type { ComponentChildren, VNode } from 'preact'
import { useRef } from 'preact/hooks'

export type TabItem = { id: string; label: ComponentChildren }

/** An accessible tab list (arrow keys move, Home and End jump). The panels are the caller's. */
export function Tabs(props: {
  items: TabItem[]
  value: string
  onChange: (id: string) => void
  label: string
  /** The id prefix of the panels: panel ids are `<idPrefix>-panel-<id>`. */
  idPrefix?: string
}): VNode {
  const list = useRef<HTMLDivElement>(null)
  const prefix = props.idPrefix ?? 'tabs'
  const move = (e: KeyboardEvent) => {
    const index = props.items.findIndex((i) => i.id === props.value)
    let next = index
    if (e.key === 'ArrowRight') next = (index + 1) % props.items.length
    else if (e.key === 'ArrowLeft') next = (index - 1 + props.items.length) % props.items.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = props.items.length - 1
    else return
    e.preventDefault()
    const item = props.items[next]
    if (item === undefined) return
    props.onChange(item.id)
    list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
  }
  return (
    <div class="tabs" role="tablist" aria-label={props.label} ref={list} onKeyDown={move}>
      {props.items.map((item) => {
        const selected = item.id === props.value
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            class="tab"
            id={`${prefix}-tab-${item.id}`}
            aria-selected={selected}
            aria-controls={`${prefix}-panel-${item.id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => props.onChange(item.id)}
          >
            {item.label}
          </button>
        )
      })}
    </div>
  )
}
