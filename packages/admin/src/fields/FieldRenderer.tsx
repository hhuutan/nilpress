import type { AdminField } from '@nilpress/core/shared'
import { slugify } from '@nilpress/core/shared'
import { useRef } from 'preact/hooks'
import { ColorWidget } from './ColorWidget'
import { labelOf } from './common'
import { JsonWidget } from './JsonWidget'
import { RelationWidget } from './RelationWidget'
import {
  registerWidget,
  type Widget,
  type WidgetContext,
  type WidgetProps,
  widgetFor,
} from './registry'
import { BooleanWidget, DateWidget, NumberWidget, SelectWidget } from './SimpleWidgets'
import { SlugWidget } from './SlugWidget'
import { StringListWidget } from './StringListWidget'
import { TextWidget } from './TextWidget'

registerWidget('text', TextWidget)
registerWidget('textarea', TextWidget)
registerWidget('number', NumberWidget)
registerWidget('boolean', BooleanWidget)
registerWidget('date', DateWidget)
registerWidget('datetime', DateWidget)
registerWidget('select', SelectWidget)
registerWidget('json', JsonWidget)
registerWidget('color', ColorWidget)
registerWidget('slug', SlugWidget)
registerWidget('relation', RelationWidget)

export type FieldRendererProps = {
  fields: AdminField[]
  values: Record<string, unknown>
  onChange: (name: string, value: unknown) => void
  /** Error messages by widget name (a group's fields use `group.field`). */
  errors: Record<string, string>
  /** The content language being edited. */
  locale: string
  disabled: boolean
  /** The values stored for this scope; a slug stored there never follows its source. */
  stored?: Record<string, unknown> | undefined
  /** The item path before the slug, e.g. `/projects/`. */
  slugPrefix?: string | undefined
}

const NONE: Record<string, unknown> = {}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === ''
}

function sourceText(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function GroupWidget(
  props: WidgetProps & {
    errors: Record<string, string>
    stored: Record<string, unknown>
  },
) {
  const { field, value, onChange, errors, disabled, locale, stored } = props
  const current =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : NONE
  // A change can emit twice in one tick (a field, then the slug following it): build each emit on
  // the previous one, not on the value of the last render.
  const latest = useRef(current)
  latest.current = current
  const prefix = `${field.name}.`
  const inner: Record<string, string> = {}
  for (const [key, message] of Object.entries(errors)) {
    if (key.startsWith(prefix)) inner[key.slice(prefix.length)] = message
  }
  return (
    <fieldset class="field group">
      <legend class="label">{labelOf(field)}</legend>
      <FieldRenderer
        fields={field.fields ?? []}
        values={current}
        stored={typeof stored[field.name] === 'object' ? (stored[field.name] as never) : NONE}
        errors={inner}
        locale={locale}
        disabled={disabled}
        onChange={(name, v) => {
          latest.current = { ...latest.current, [name]: v }
          onChange(latest.current)
        }}
      />
    </fieldset>
  )
}

/** Renders a list of fields as widgets, chosen by `kind` (and `widget`). */
export function FieldRenderer(props: FieldRendererProps) {
  const { fields, values, onChange, errors, locale, disabled } = props
  const stored = props.stored ?? NONE
  // Slugs edited by hand, per language: they stop following their source.
  const manual = useRef(new Set<string>())

  const follows = (slug: AdminField): boolean =>
    slug.from !== undefined &&
    isEmpty(stored[slug.name]) &&
    !manual.current.has(`${locale}:${slug.name}`)

  const change = (name: string, value: unknown) => {
    onChange(name, value)
    for (const f of fields) {
      if (f.kind === 'slug' && f.from === name && follows(f)) {
        onChange(f.name, slugify(sourceText(value)))
      }
    }
  }

  const ctx: WidgetContext = {
    values,
    stored,
    slugPrefix: props.slugPrefix,
    markManual: (name) => manual.current.add(`${locale}:${name}`),
    regenerate: (name) => {
      const slug = fields.find((f) => f.name === name)
      if (slug?.from === undefined) return
      manual.current.add(`${locale}:${name}`)
      onChange(name, slugify(sourceText(values[slug.from])))
    },
  }

  return (
    <>
      {fields.map((field) => {
        if (field.widget === 'hidden' || field.kind === 'attachments') return null
        const common = {
          field,
          value: values[field.name],
          onChange: (v: unknown) => change(field.name, v),
          error: errors[field.name] ?? null,
          disabled,
          locale,
          ctx,
        }
        if (field.kind === 'group') {
          return <GroupWidget key={field.name} {...common} errors={errors} stored={stored} />
        }
        const Widget: Widget | undefined =
          field.widget === 'string-list' ? StringListWidget : widgetFor(field.kind)
        return Widget === undefined ? null : <Widget key={field.name} {...common} />
      })}
    </>
  )
}
