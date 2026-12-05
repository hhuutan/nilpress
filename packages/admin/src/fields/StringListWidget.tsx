import { useId, useRef, useState } from 'preact/hooks'
import { t } from '../lib/i18n'
import { nfc } from '../lib/text'
import { Button, Icon } from '../ui'
import { hintOf, labelOf, useComposing } from './common'
import { RowActions } from './RowActions'
import type { WidgetProps } from './registry'

type Row = { key: number; text: string }

function fromValue(value: unknown, next: () => number): Row[] {
  const list = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
  return list.map((text) => ({ key: next(), text }))
}

function RowInput(props: {
  text: string
  label: string
  disabled: boolean
  onText: (text: string) => void
}) {
  const { shown, handlers } = useComposing(props.text, (raw) => props.onText(nfc(raw)))
  return (
    <input
      class="input"
      value={shown}
      aria-label={props.label}
      disabled={props.disabled}
      {...handlers}
    />
  )
}

/** An ordered list of strings: add, remove and reorder rows. Emits `string[]` without blanks. */
export function StringListWidget(props: WidgetProps) {
  const { field, value, onChange, error, disabled } = props
  const base = useId()
  const counter = useRef(0)
  const next = () => counter.current++
  const [rows, setRows] = useState<Row[]>(() => fromValue(value, next))
  const emitted = useRef(JSON.stringify(Array.isArray(value) ? value : []))
  const now = JSON.stringify(Array.isArray(value) ? value : [])
  let current = rows
  if (now !== emitted.current) {
    emitted.current = now
    current = fromValue(value, next)
    setRows(current)
  }
  const apply = (updated: Row[]) => {
    setRows(updated)
    const list = updated.map((r) => r.text).filter((s) => s.trim() !== '')
    emitted.current = JSON.stringify(list)
    onChange(list)
  }
  const move = (i: number, by: number) => {
    const copy = [...current]
    const [row] = copy.splice(i, 1)
    if (row !== undefined) copy.splice(i + by, 0, row)
    apply(copy)
  }
  const hint = hintOf(field)
  const describedBy =
    [hint === undefined ? '' : `${base}-hint`, error === null ? '' : `${base}-err`]
      .filter(Boolean)
      .join(' ') || undefined
  return (
    <fieldset class="field" aria-describedby={describedBy}>
      <legend class="label">
        {labelOf(field)}
        {field.required && (
          <span class="req" aria-hidden="true">
            *
          </span>
        )}
      </legend>
      <ul class="list-edit">
        {current.map((row, i) => (
          <li key={row.key}>
            <RowInput
              text={row.text}
              label={`${labelOf(field)} ${i + 1}`}
              disabled={disabled}
              onText={(text) => apply(current.map((r) => (r.key === row.key ? { ...r, text } : r)))}
            />
            <RowActions
              name={`${labelOf(field)} ${i + 1}`}
              index={i}
              count={current.length}
              disabled={disabled}
              onMove={(by) => move(i, by)}
              onRemove={() => apply(current.filter((r) => r.key !== row.key))}
            />
          </li>
        ))}
      </ul>
      <div>
        <Button
          disabled={disabled}
          onClick={() => setRows([...current, { key: next(), text: '' }])}
        >
          <Icon name="plus" />
          {t('list.add')}
        </Button>
      </div>
      {hint !== undefined && (
        <p class="hint" id={`${base}-hint`}>
          {hint}
        </p>
      )}
      {error !== null && (
        <p class="err" id={`${base}-err`}>
          <Icon name="alert" small />
          <span>{error}</span>
        </p>
      )}
    </fieldset>
  )
}
