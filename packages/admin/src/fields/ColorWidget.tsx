import { useState } from 'preact/hooks'
import { locale, t } from '../lib/i18n'
import { Field, Icon } from '../ui'
import { hintOf, labelOf } from './common'
import { contrastWithWhite, HEX } from './contrast'
import { fieldErrorMessage } from './errors'
import type { WidgetProps } from './registry'

/**
 * A swatch plus a hex text box. An unset field shows its default and emits nothing until the
 * user picks or types; text is lower-cased on blur.
 */
export function ColorWidget(props: WidgetProps) {
  const { field, value, onChange, error, disabled } = props
  const [draft, setDraft] = useState<string | null>(null)
  const [local, setLocal] = useState<string | null>(null)
  const stored = typeof value === 'string' ? value : ''
  const fallback = typeof field.default === 'string' ? field.default : ''
  const unset = stored === ''
  const effective = HEX.test(stored) ? stored : unset && HEX.test(fallback) ? fallback : null
  const ratio = effective === null ? null : contrastWithWhite(effective)
  const shown = draft ?? stored
  const labelText = labelOf(field)
  const shownError = error ?? local
  const invalid = shownError !== null

  const commit = () => {
    const text = (draft ?? stored).trim()
    setDraft(null)
    if (text === '') {
      setLocal(null)
      if (stored !== '') onChange(null)
      return
    }
    const lower = text.toLowerCase()
    setLocal(HEX.test(lower) ? null : fieldErrorMessage('pattern', field))
    if (lower !== stored) onChange(lower)
  }

  return (
    <Field label={labelText} required={field.required} hint={hintOf(field)} error={shownError}>
      {({ id, describedBy }) => (
        <>
          <div class="color-field">
            {effective === null && invalid ? (
              <span class="color-field__none" aria-hidden="true" />
            ) : (
              <input
                type="color"
                value={effective ?? '#ffffff'}
                disabled={disabled}
                aria-label={t('color.pick', { label: labelText.toLocaleLowerCase(locale.value) })}
                onInput={(e) => {
                  setDraft(null)
                  setLocal(null)
                  onChange(e.currentTarget.value.toLowerCase())
                }}
              />
            )}
            <input
              class="input"
              id={id}
              value={shown}
              placeholder={unset ? fallback : undefined}
              spellcheck={false}
              autocomplete="off"
              disabled={disabled}
              aria-invalid={invalid ? 'true' : undefined}
              aria-describedby={describedBy}
              onInput={(e) => {
                setDraft(e.currentTarget.value)
                setLocal(null)
              }}
              onBlur={commit}
            />
          </div>
          {unset && fallback !== '' && (
            <p class="hint">{t('color.unset', { default: fallback })}</p>
          )}
          {ratio !== null && (
            <p class="contrast">
              <Icon name={ratio >= 4.5 ? 'check' : 'alert'} small />
              <span>
                {t(ratio >= 4.5 ? 'color.contrast_ok' : 'color.contrast_low', {
                  ratio: new Intl.NumberFormat(locale.value, {
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 1,
                  }).format(ratio),
                })}
              </span>
            </p>
          )}
        </>
      )}
    </Field>
  )
}
