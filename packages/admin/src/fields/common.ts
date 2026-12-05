import type { AdminField } from '@nilpress/core/shared'
import { useRef, useState } from 'preact/hooks'
import { label } from '../lib/i18n'
import { isComposing } from '../lib/text'

export function labelOf(field: AdminField): string {
  return label(field.label)
}

export function hintOf(field: AdminField): string | undefined {
  if (field.help === null) return undefined
  const text = label(field.help)
  return text === '' ? undefined : text
}

/**
 * Preact binds a prop to the event named by its lowercase form only when the element has that
 * `on…` property. Chrome has no `oncompositionstart`/`oncompositionend`, so `onCompositionEnd`
 * would listen for an event named "CompositionEnd" that never fires: these two props are
 * lowercase. `oninput` is one every element has.
 */
type Handlers = {
  oninput: (e: Event) => void
  oncompositionstart: () => void
  oncompositionend: (e: Event) => void
}

/**
 * A text input that never rewrites its value, nor reports one, while an IME composition is
 * active. `onInput` gets the raw value of every input outside a composition, `onEnd` the value
 * when a composition ends (default: the same as `onInput`).
 */
export function useComposing(
  value: string,
  onInput: (raw: string) => void,
  onEnd: (raw: string) => void = onInput,
): { shown: string; handlers: Handlers } {
  const [draft, setDraft] = useState<string | null>(null)
  const composing = useRef(false)
  return {
    shown: draft ?? value,
    handlers: {
      oninput(e) {
        const el = e.currentTarget as HTMLInputElement | HTMLTextAreaElement
        if (composing.current || isComposing(e)) {
          setDraft(el.value)
          return
        }
        setDraft(null)
        onInput(el.value)
      },
      oncompositionstart() {
        composing.current = true
      },
      oncompositionend(e) {
        composing.current = false
        setDraft(null)
        onEnd((e.currentTarget as HTMLInputElement | HTMLTextAreaElement).value)
      },
    },
  }
}
