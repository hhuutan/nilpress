import type { ComponentChildren, VNode } from 'preact'
import { Icon, type IconName } from './Icon'

/** Says plainly that there is nothing here and what to do next. */
export function EmptyState(props: {
  icon?: IconName
  title: string
  children?: ComponentChildren
  action?: ComponentChildren
}): VNode {
  return (
    <section class="empty">
      {props.icon !== undefined && <Icon name={props.icon} />}
      <h2>{props.title}</h2>
      {props.children !== undefined && <p>{props.children}</p>}
      {props.action}
    </section>
  )
}
