import { useId, useState } from 'preact/hooks'
import { label, t } from '../lib/i18n'
import { Field, Icon } from '../ui'
import { hintOf, labelOf } from './common'
import type { WidgetProps } from './registry'

/** A number input: an integer step when the field is `integer`; empty emits null. */
export function NumberWidget(props: WidgetProps) {
  const { field, value, onChange, error, disabled } = props
  const [draft, setDraft] = useState<string | null>(null)
  const c = field.constraints
  const shown = draft ?? (typeof value === 'number' ? String(value) : '')
  return (
    <Field label={labelOf(field)} required={field.required} hint={hintOf(field)} error={error}>
      {({ id, describedBy, invalid }) => (
        <input
          class="input"
          id={id}
          type="number"
          inputMode={c.integer === true ? 'numeric' : 'decimal'}
          step={c.integer === true ? '1' : 'any'}
          min={c.min}
          max={c.max}
          value={shown}
          disabled={disabled}
          aria-invalid={invalid ? 'true' : undefined}
          aria-describedby={describedBy}
          onInput={(e) => {
            const raw = e.currentTarget.value
            setDraft(raw)
            const n = Number(raw)
            if (raw.trim() === '') onChange(null)
            else if (Number.isFinite(n)) onChange(n)
          }}
          onBlur={() => setDraft(null)}
        />
      )}
    </Field>
  )
}

/** A switch. */
export function BooleanWidget(props: WidgetProps) {
  const { field, value, onChange, error, disabled } = props
  const base = useId()
  const hint = hintOf(field)
  const describedBy =
    [hint === undefined ? '' : `${base}-hint`, error === null ? '' : `${base}-err`]
      .filter(Boolean)
      .join(' ') || undefined
  return (
    <div class="field">
      <label class="switch">
        <input
          type="checkbox"
          role="switch"
          checked={value === true}
          aria-checked={value === true}
          disabled={disabled}
          aria-invalid={error === null ? undefined : 'true'}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.currentTarget.checked)}
        />
        <span>{labelOf(field)}</span>
      </label>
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
    </div>
  )
}

const pad = (n: number) => String(n).padStart(2, '0')

/** `YYYY-MM-DDTHH:mm` in local time for an ISO instant, or '' when it does not parse. */
function toLocalInput(iso: unknown): string {
  if (typeof iso !== 'string') return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** A local `YYYY-MM-DDTHH:mm` as ISO 8601 with the local UTC offset, e.g. `…:00+07:00`. */
function toIsoWithOffset(local: string): string | null {
  const d = new Date(local)
  if (Number.isNaN(d.getTime())) return null
  const off = -d.getTimezoneOffset()
  const sign = off < 0 ? '-' : '+'
  const abs = Math.abs(off)
  const seconds = /T\d\d:\d\d:(\d\d)/.exec(local)?.[1] ?? '00'
  return `${local.slice(0, 16)}:${seconds}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** `date` (a `YYYY-MM-DD` string) and `datetime` (ISO with offset), empty → null. */
export function DateWidget(props: WidgetProps) {
  const { field, value, onChange, error, disabled } = props
  const dateTime = field.kind === 'datetime'
  const shown = dateTime ? toLocalInput(value) : typeof value === 'string' ? value : ''
  return (
    <Field label={labelOf(field)} required={field.required} hint={hintOf(field)} error={error}>
      {({ id, describedBy, invalid }) => (
        <input
          class="input"
          id={id}
          type={dateTime ? 'datetime-local' : 'date'}
          value={shown}
          disabled={disabled}
          aria-invalid={invalid ? 'true' : undefined}
          aria-describedby={describedBy}
          onInput={(e) => {
            const raw = e.currentTarget.value
            if (raw === '') onChange(null)
            else if (dateTime) {
              const iso = toIsoWithOffset(raw)
              if (iso !== null) onChange(iso)
            } else onChange(raw)
          }}
        />
      )}
    </Field>
  )
}

/** A select; options are labeled by `options`. An empty choice emits null. */
export function SelectWidget(props: WidgetProps) {
  const { field, value, onChange, error, disabled } = props
  const current = typeof value === 'string' ? value : ''
  return (
    <Field label={labelOf(field)} required={field.required} hint={hintOf(field)} error={error}>
      {({ id, describedBy, invalid }) => (
        <select
          class="select"
          id={id}
          value={current}
          disabled={disabled}
          aria-invalid={invalid ? 'true' : undefined}
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.currentTarget.value === '' ? null : e.currentTarget.value)}
        >
          {(current === '' || !field.required) && (
            <option value="">{t('field.select_none')}</option>
          )}
          {(field.options ?? []).map((o) => (
            <option key={o.value} value={o.value}>
              {label(o.label)}
            </option>
          ))}
        </select>
      )}
    </Field>
  )
}
