import type { ComponentChildren, VNode } from 'preact'
import { useId } from 'preact/hooks'
import { t } from '../lib/i18n'
import { Icon } from './Icon'

export type FieldProps = {
  label: string
  /** Renders the control; receives the ids to wire to it. */
  children: (ids: {
    id: string
    describedBy: string | undefined
    invalid: boolean
  }) => ComponentChildren
  required?: boolean
  optional?: boolean
  hint?: string | undefined
  error?: string | null | undefined
  /** Shown at the right of the label, e.g. "12 / 60". */
  counter?: ComponentChildren
  /** The counter turns amber (over the limit). */
  counterWarn?: boolean
  /** A short note beside the label, e.g. "Web address". */
  note?: string
}

/** A label, a control, a hint and an error, wired together for assistive technology. */
export function Field(props: FieldProps): VNode {
  const base = useId()
  const id = `${base}-control`
  const hintId = `${base}-hint`
  const errId = `${base}-err`
  const hasError = props.error !== undefined && props.error !== null && props.error !== ''
  const describedBy =
    [props.hint !== undefined ? hintId : '', hasError ? errId : ''].filter(Boolean).join(' ') ||
    undefined
  return (
    <div class="field">
      <label class="label" for={id}>
        {props.label}
        {props.required === true && (
          <span class="req" aria-hidden="true">
            *
          </span>
        )}
        {props.optional === true && <span class="opt">{t('field.optional')}</span>}
        {props.note !== undefined && <span class="opt">{props.note}</span>}
        {props.counter !== undefined && (
          <span class={props.counterWarn === true ? 'count count--warn' : 'count'}>
            {props.counter}
          </span>
        )}
      </label>
      {props.children({ id, describedBy, invalid: hasError })}
      {props.hint !== undefined && (
        <p class="hint" id={hintId}>
          {props.hint}
        </p>
      )}
      {hasError && (
        <p class="err" id={errId}>
          <Icon name="alert" small />
          <span>{props.error}</span>
        </p>
      )}
    </div>
  )
}
