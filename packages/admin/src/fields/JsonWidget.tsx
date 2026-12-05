import { useRef, useState } from 'preact/hooks'
import { t } from '../lib/i18n'
import { Field } from '../ui'
import { hintOf, labelOf } from './common'
import type { WidgetProps } from './registry'

function pretty(value: unknown): string {
  return value === undefined || value === null ? '' : JSON.stringify(value, null, 2)
}

/** A JSON editor: parses on blur; invalid text shows an error and emits nothing. */
export function JsonWidget(props: WidgetProps) {
  const { field, value, onChange, error, disabled } = props
  const [draft, setDraft] = useState(() => pretty(value))
  const [local, setLocal] = useState<string | null>(null)
  // The last value this widget emitted or showed, to tell an outside change from our own.
  const seen = useRef(JSON.stringify(value ?? null))
  const now = JSON.stringify(value ?? null)
  if (now !== seen.current) {
    seen.current = now
    setDraft(pretty(value))
    setLocal(null)
  }
  const commit = () => {
    if (draft.trim() === '') {
      setLocal(null)
      seen.current = 'null'
      onChange(null)
      return
    }
    try {
      const parsed: unknown = JSON.parse(draft)
      setLocal(null)
      seen.current = JSON.stringify(parsed)
      onChange(parsed)
    } catch {
      setLocal(t('error.json'))
    }
  }
  return (
    <Field
      label={labelOf(field)}
      required={field.required}
      hint={hintOf(field)}
      error={error ?? local}
    >
      {({ id, describedBy, invalid }) => (
        <textarea
          class="textarea input--mono"
          id={id}
          rows={6}
          spellcheck={false}
          value={draft}
          disabled={disabled}
          aria-invalid={invalid ? 'true' : undefined}
          aria-describedby={describedBy}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onBlur={commit}
        />
      )}
    </Field>
  )
}
