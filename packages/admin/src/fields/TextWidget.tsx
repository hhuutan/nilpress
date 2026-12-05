import { nfc } from '../lib/text'
import { Field } from '../ui'
import { hintOf, labelOf, useComposing } from './common'
import type { WidgetProps } from './registry'

const DEFAULT_MAX = { text: 500, textarea: 20000 }

/** `text` and `textarea`, with a character counter. */
export function TextWidget(props: WidgetProps) {
  const { field, value, onChange, error, disabled } = props
  const multi = field.kind === 'textarea'
  const text = typeof value === 'string' ? value : ''
  const max = field.constraints.maxLength ?? DEFAULT_MAX[multi ? 'textarea' : 'text']
  const { shown, handlers } = useComposing(text, (raw) => onChange(nfc(raw)))
  const length = nfc(shown).length
  const phone = field.format === 'phone'
  return (
    <Field
      label={labelOf(field)}
      required={field.required}
      hint={hintOf(field)}
      error={error}
      counter={`${length} / ${max}`}
      counterWarn={length > max}
    >
      {({ id, describedBy, invalid }) =>
        multi ? (
          <textarea
            class="textarea"
            id={id}
            rows={3}
            value={shown}
            disabled={disabled}
            aria-invalid={invalid ? 'true' : undefined}
            aria-describedby={describedBy}
            {...handlers}
          />
        ) : (
          <input
            class="input"
            id={id}
            type={phone ? 'tel' : 'text'}
            inputMode={phone ? 'tel' : undefined}
            value={shown}
            disabled={disabled}
            aria-invalid={invalid ? 'true' : undefined}
            aria-describedby={describedBy}
            {...handlers}
          />
        )
      }
    </Field>
  )
}
