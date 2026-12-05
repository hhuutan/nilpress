import type { ComponentChildren, JSX, VNode } from 'preact'

export type ButtonProps = {
  variant?: 'default' | 'primary' | 'ghost' | 'danger'
  icon?: boolean
  block?: boolean
  class?: string
  children?: ComponentChildren
} & Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, 'class' | 'children'>

/** A 44px (38px with a mouse) button. Icon-only buttons need an `aria-label`. */
export function Button(props: ButtonProps): VNode {
  const {
    variant = 'default',
    icon,
    block,
    class: extra,
    children,
    type = 'button',
    ...rest
  } = props
  const cls = [
    'btn',
    variant === 'default' ? '' : `btn--${variant}`,
    icon === true ? 'btn--icon' : '',
    block === true ? 'btn--block' : '',
    extra ?? '',
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <button {...rest} type={type} class={cls}>
      {children}
    </button>
  )
}
