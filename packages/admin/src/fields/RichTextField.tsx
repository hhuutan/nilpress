import type { VNode } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { t } from '../lib/i18n'
import { Button, Icon, Spinner } from '../ui'
import { hintOf, labelOf } from './common'
import { registerWidget, type WidgetProps } from './registry'

type EditorModule = typeof import('../richtext/Editor')

let loaded: EditorModule | null = null
let loading: Promise<EditorModule> | null = null

/** The editor chunk (`richtext-*`), loaded once; a failed load can be tried again. */
function loadEditor(): Promise<EditorModule> {
  loading ??= import('../richtext/Editor').then(
    (mod) => {
      loaded = mod
      return mod
    },
    (err: unknown) => {
      loading = null
      throw err
    },
  )
  return loading
}

/**
 * `richText`: the ProseMirror editor from the lazy `richtext-*` chunk. A skeleton of the editor
 * stands in while it loads; the value is `{ doc }` (core's `RichTextDoc`).
 */
export function RichTextField(props: WidgetProps): VNode {
  const [mod, setMod] = useState<EditorModule | null>(loaded)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (mod !== null) return
    let live = true
    loadEditor().then(
      (m) => {
        if (live) setMod(m)
      },
      () => {
        if (live) setFailed(true)
      },
    )
    return () => {
      live = false
    }
  }, [attempt])

  if (mod !== null) return <mod.RichTextEditor {...props} />

  const hint = hintOf(props.field)
  return (
    <div class="field">
      <span class="label">{labelOf(props.field)}</span>
      <div class="rt rt--loading" aria-busy={failed ? undefined : 'true'}>
        <div class="rt__bar" />
        <div class="rt__doc">
          {failed ? (
            <div class="rt__fail" role="alert">
              <span>{t('rt.load_failed')}</span>
              <Button
                onClick={() => {
                  setFailed(false)
                  setAttempt((n) => n + 1)
                }}
              >
                {t('rt.retry')}
              </Button>
            </div>
          ) : (
            <>
              <span class="rt__skel" />
              <span class="rt__skel" />
              <span class="rt__skel" />
              <Spinner label={t('rt.loading')} />
            </>
          )}
        </div>
      </div>
      {hint !== undefined && <p class="hint">{hint}</p>}
      {props.error !== null && props.error !== '' && (
        <p class="err">
          <Icon name="alert" small />
          <span>{props.error}</span>
        </p>
      )}
    </div>
  )
}

registerWidget('richText', RichTextField)
