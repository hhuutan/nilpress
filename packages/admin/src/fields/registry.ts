import type { AdminField, AdminFieldKind } from '@nilpress/core/shared'
import type { ComponentChildren, VNode } from 'preact'

/** What FieldRenderer gives a widget about its surroundings. */
export type WidgetContext = {
  /** The values of the sibling fields in this scope. */
  values: Record<string, unknown>
  /** The stored values of this scope (empty for a new entry). */
  stored: Record<string, unknown>
  /** The item path before the slug, e.g. `/projects/`. */
  slugPrefix: string | undefined
  /** A slug field was edited by hand: it stops following its source. */
  markManual: (name: string) => void
  /** Rebuilds a slug from its source field. */
  regenerate: (name: string) => void
}

/** The props of every field widget. A widget renders its own label, hint and error. */
export type WidgetProps = {
  field: AdminField
  /** The current value; `undefined` when the field has none. */
  value: unknown
  /** Emits a new value. Never called for an untouched field. */
  onChange: (value: unknown) => void
  /** The error to show (server or local), already translated. */
  error: string | null
  disabled: boolean
  /** The content language being edited. */
  locale: string
  ctx: WidgetContext
}

export type Widget = (props: WidgetProps) => VNode | ComponentChildren

const widgets = new Map<AdminFieldKind, Widget>()

/**
 * Registers the widget for a field kind, replacing the one there (media and rich text swap in
 * their widgets this way). `undefined` removes the registration.
 */
export function registerWidget(kind: AdminFieldKind, widget: Widget | undefined): void {
  if (widget === undefined) widgets.delete(kind)
  else widgets.set(kind, widget)
}

export function widgetFor(kind: AdminFieldKind): Widget | undefined {
  return widgets.get(kind)
}
