/**
 * The rich-text editor (lazy chunk `richtext-*`): ProseMirror on core's `RichTextDoc`, the
 * toolbar of screen 6, the link and alt-text dialogs and the media picker for images.
 * `fields/RichTextField` loads this module with `import()`.
 */
import 'prosemirror-view/style/prosemirror.css'
import './richtext.css'
import { RICHTEXT_MAX_NODES, RICHTEXT_MAX_TEXT, type RichTextDoc } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { baseKeymap } from 'prosemirror-commands'
import { history, redo, undo } from 'prosemirror-history'
import {
  inputRules,
  textblockTypeInputRule,
  undoInputRule,
  wrappingInputRule,
} from 'prosemirror-inputrules'
import { keymap } from 'prosemirror-keymap'
import type { Node as PMNode } from 'prosemirror-model'
import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list'
import { EditorState, Plugin } from 'prosemirror-state'
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view'
import { hintOf, labelOf } from '../fields/common'
import type { WidgetProps } from '../fields/registry'
import { locale as adminLocale, t } from '../lib/i18n'
import { MediaPicker } from '../media/MediaPicker'
import { type MediaIndex, type MediaItem, useMediaIndex } from '../media/mediaIndex'
import { Icon } from '../ui'
import {
  applyLink,
  canLink,
  insertBreak,
  insertImage,
  type LinkTarget,
  linkAt,
  linkTarget,
  removeLink,
  toggleBold,
  toggleItalic,
} from './commands'
import { depthAllowed, depthOf, fromProseMirror, measure, toProseMirror } from './convert'
import { AltDialog, LinkDialog } from './dialogs'
import { ImageView } from './ImageView'
import { transformPastedHTML, transformPastedText } from './paste'
import { schema } from './schema'
import { Toolbar } from './Toolbar'

const { nodes: N } = schema

/** The doc held by a stored `richText` value (`{ doc }`), if any. */
export function docOf(value: unknown): RichTextDoc | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const doc = (value as { doc?: unknown }).doc
  if (typeof doc !== 'object' || doc === null) return undefined
  return Array.isArray((doc as RichTextDoc).content) ? (doc as RichTextDoc) : undefined
}

/** The message shown before save when a doc is over core's node or text limits. */
export function limitMessage(doc: RichTextDoc): string | null {
  const { nodes, text } = measure(doc)
  const format = new Intl.NumberFormat(adminLocale.value)
  const n = (x: number) => format.format(x)
  if (text > RICHTEXT_MAX_TEXT) {
    return t('rt.limit_text', { count: n(text), max: n(RICHTEXT_MAX_TEXT) })
  }
  if (nodes > RICHTEXT_MAX_NODES) {
    return t('rt.limit_nodes', { count: n(nodes), max: n(RICHTEXT_MAX_NODES) })
  }
  return null
}

/** What the editor's keys and node views call back into the component for. */
type Host = {
  openLink: () => void
  index: MediaIndex
  editable: () => boolean
  locale: () => string
  onAlt: (pos: number) => void
  onReplace: (pos: number) => void
  onRemove: (pos: number) => void
}

/** The link under the caret gets `is-caret`, which lights it up (screen 6). */
const caretLink = new Plugin({
  props: {
    decorations(state) {
      if (!state.selection.empty) return null
      const range = linkAt(state.doc, state.selection.from)
      if (range === null) return null
      return DecorationSet.create(state.doc, [
        Decoration.inline(range.from, range.to, { class: 'is-caret' }),
      ])
    },
  },
})

/** Refuses a change that nests lists and quotes deeper than core accepts. */
const depthCap = new Plugin({
  filterTransaction: (tr, state) =>
    !tr.docChanged || depthAllowed(tr.doc) || depthOf(tr.doc) <= depthOf(state.doc),
})

const rules = inputRules({
  rules: [
    textblockTypeInputRule(/^(#{2,4})\s$/, N.heading, (m) => ({ level: (m[1] ?? '##').length })),
    wrappingInputRule(/^\s*[-*]\s$/, N.bullet_list),
    wrappingInputRule(
      /^(\d+)\.\s$/,
      N.ordered_list,
      null,
      (m, node) => node.childCount + 1 === Number(m[1]),
    ),
    wrappingInputRule(/^\s*>\s$/, N.blockquote),
  ],
})

function createState(doc: PMNode, host: { current: Host }): EditorState {
  return EditorState.create({
    doc,
    plugins: [
      rules,
      keymap({
        'Mod-z': undo,
        'Mod-Shift-z': redo,
        'Mod-y': redo,
        'Mod-b': toggleBold,
        'Mod-i': toggleItalic,
        'Mod-k': () => {
          host.current.openLink()
          return true
        },
        'Shift-Enter': insertBreak,
        Enter: splitListItem(N.list_item),
        // Inside a list only; elsewhere Tab leaves the editor.
        Tab: sinkListItem(N.list_item),
        'Shift-Tab': liftListItem(N.list_item),
        Backspace: undoInputRule,
      }),
      keymap(baseKeymap),
      history(),
      caretLink,
      depthCap,
    ],
  })
}

/** The editor's own state, by reference: what it last emitted. */
type Emitted = { doc: RichTextDoc | null }

/** The props of the editor: a field widget's, plus a test hook for the view. */
export type RichTextEditorProps = WidgetProps & {
  viewRef?: { current: EditorView | null }
}

type Dialog =
  | { kind: 'link'; range: LinkTarget }
  | { kind: 'alt'; pos: number; alt: string }
  | { kind: 'image'; replace: number | null; exclude: string | null }
  | null

/**
 * A `richText` field: label, toolbar, document, hint and errors. Emits `{ doc }` only when the
 * document changed (`tr.docChanged`), and `null` when it becomes empty.
 */
export function RichTextEditor(props: RichTextEditorProps): VNode {
  const { field, value, onChange, error, disabled, locale } = props
  const index = useMediaIndex()
  const base = useId()
  const labelId = `${base}-label`
  const hintId = `${base}-hint`
  const limitId = `${base}-limit`
  const errId = `${base}-err`
  const mountRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const emitted = useRef<Emitted | null>(null)
  const [state, setState] = useState<EditorState | null>(null)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [limit, setLimit] = useState<string | null>(null)

  const latest = useRef({ onChange, disabled, locale })
  latest.current = { onChange, disabled, locale }

  const host = useRef<Host>(null as unknown as Host)
  host.current = {
    index,
    editable: () => !latest.current.disabled,
    locale: () => latest.current.locale,
    openLink: () => {
      const view = viewRef.current
      if (view === null || latest.current.disabled || !canLink(view.state)) return
      setDialog({ kind: 'link', range: linkTarget(view.state) })
    },
    onAlt: (pos) => {
      const node = viewRef.current?.state.doc.nodeAt(pos)
      if (node === null || node === undefined || node.type !== N.image) return
      setDialog({ kind: 'alt', pos, alt: (node.attrs.alt as string | null) ?? '' })
    },
    onReplace: (pos) => {
      const node = viewRef.current?.state.doc.nodeAt(pos)
      if (node === null || node === undefined || node.type !== N.image) return
      setDialog({ kind: 'image', replace: pos, exclude: node.attrs.mediaId as string })
    },
    onRemove: (pos) => {
      const view = viewRef.current
      const node = view?.state.doc.nodeAt(pos)
      if (view === null || node === null || node === undefined || node.type !== N.image) return
      view.dispatch(view.state.tr.delete(pos, pos + node.nodeSize))
      view.focus()
    },
  }

  const hint = hintOf(field)
  const hasError = error !== null && error !== ''
  const describedBy = [
    hint !== undefined ? hintId : '',
    `${hintId}-tip`,
    limit !== null ? limitId : '',
    hasError ? errId : '',
  ]
    .filter(Boolean)
    .join(' ')

  const attributes = (): Record<string, string> => ({
    class: 'rt__doc',
    role: 'textbox',
    'aria-multiline': 'true',
    'aria-labelledby': labelId,
    'aria-describedby': describedBy,
    ...(limit !== null || hasError ? { 'aria-invalid': 'true' } : {}),
    ...(disabled ? { 'aria-readonly': 'true' } : {}),
  })

  // The view lives as long as the field.
  useLayoutEffect(() => {
    const mount = mountRef.current
    if (mount === null) return
    const initial = docOf(value)
    emitted.current = { doc: initial ?? null }
    const view: EditorView = new EditorView(mount, {
      state: createState(toProseMirror(initial), host),
      editable: () => !latest.current.disabled,
      attributes: attributes(),
      transformPastedHTML,
      transformPastedText,
      nodeViews: {
        image: (node, _view, getPos) => new ImageView(node, getPos, host.current),
      },
      dispatchTransaction(tr) {
        const { state: next, transactions } = view.state.applyTransaction(tr)
        view.updateState(next)
        setState(next)
        if (!transactions.some((x) => x.docChanged)) return
        const doc = fromProseMirror(next.doc)
        emitted.current = { doc }
        setLimit(limitMessage(doc))
        latest.current.onChange(doc.content.length === 0 ? null : { doc })
      },
    })
    viewRef.current = view
    if (props.viewRef !== undefined) props.viewRef.current = view
    setState(view.state)
    return () => {
      view.destroy()
      viewRef.current = null
      if (props.viewRef !== undefined) props.viewRef.current = null
    }
    // Created once; later props flow in through the effects below.
  }, [])

  // Keep the view's attributes and editability in step with the props.
  useEffect(() => {
    viewRef.current?.setProps({ attributes: attributes() })
  })

  // A value from outside (a discard, a reload after a conflict) replaces the document.
  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    const doc = docOf(value) ?? null
    if (emitted.current !== null && emitted.current.doc === doc) return
    const current = fromProseMirror(view.state.doc)
    const incoming = fromProseMirror(toProseMirror(doc))
    emitted.current = { doc }
    if (JSON.stringify(current) === JSON.stringify(incoming)) return
    const next = createState(toProseMirror(doc), host)
    view.updateState(next)
    setState(next)
    setLimit(null)
  }, [value])

  const view = viewRef.current
  const close = () => {
    setDialog(null)
    viewRef.current?.focus()
  }
  const run = (cmd: (s: EditorState, d: EditorView['dispatch']) => boolean) => {
    const v = viewRef.current
    if (v !== null) cmd(v.state, v.dispatch)
  }
  const altOf = (item: MediaItem): string | null => {
    const alt = (item.alt[locale] ?? '').trim()
    return alt === '' ? null : alt
  }

  return (
    <div class="field">
      <span class="label" id={labelId}>
        {labelOf(field)}
        {field.required && (
          <span class="req" aria-hidden="true">
            *
          </span>
        )}
      </span>
      <div class={`rt${disabled ? ' rt--disabled' : ''}`}>
        {view !== null && state !== null && (
          <Toolbar
            view={view}
            state={state}
            disabled={disabled}
            onLink={() => host.current.openLink()}
            onImage={() => setDialog({ kind: 'image', replace: null, exclude: null })}
          />
        )}
        <div ref={mountRef} />
      </div>
      {hint !== undefined && (
        <p class="hint" id={hintId}>
          {hint}
        </p>
      )}
      <p class="hint" id={`${hintId}-tip`}>
        {t('rt.tip_before')}
        <span class="mono">## </span>
        {t('rt.tip_heading')}
        <span class="mono">- </span>
        {t('rt.tip_list')}
      </p>
      {limit !== null && (
        <p class="err" id={limitId} role="alert">
          <Icon name="alert" small />
          <span>{limit}</span>
        </p>
      )}
      {hasError && (
        <p class="err" id={errId}>
          <Icon name="alert" small />
          <span>{error}</span>
        </p>
      )}

      {dialog?.kind === 'link' && (
        <LinkDialog
          editing={dialog.range.href !== null}
          text={dialog.range.text}
          textEditable={dialog.range.textEditable}
          href={dialog.range.href ?? ''}
          onClose={close}
          onRemove={() => {
            run(removeLink(dialog.range))
            close()
          }}
          onSave={(text, href) => {
            run(applyLink(dialog.range, text, href))
            close()
          }}
        />
      )}
      {dialog?.kind === 'alt' && (
        <AltDialog
          alt={dialog.alt}
          onClose={close}
          onSave={(alt) => {
            const v = viewRef.current
            const node = v?.state.doc.nodeAt(dialog.pos)
            if (
              v !== null &&
              v !== undefined &&
              node !== null &&
              node !== undefined &&
              node.type === N.image
            ) {
              v.dispatch(
                v.state.tr.setNodeMarkup(dialog.pos, undefined, {
                  ...node.attrs,
                  alt: alt === '' ? null : alt,
                }),
              )
            }
            close()
          }}
        />
      )}
      {dialog?.kind === 'image' && (
        <MediaPicker
          kind="image"
          many={false}
          {...(dialog.exclude === null ? {} : { exclude: [dialog.exclude] })}
          onClose={close}
          onPick={(picked) => {
            const item = picked[0]
            const v = viewRef.current
            if (item !== undefined && v !== null) {
              index.add([item])
              const node = dialog.replace === null ? null : v.state.doc.nodeAt(dialog.replace)
              if (
                dialog.replace !== null &&
                node !== null &&
                node !== undefined &&
                node.type === N.image
              ) {
                v.dispatch(
                  v.state.tr.setNodeMarkup(dialog.replace, undefined, {
                    mediaId: item.id,
                    alt: altOf(item),
                  }),
                )
              } else run(insertImage(item.id, altOf(item)))
            }
            close()
          }}
        />
      )}
    </div>
  )
}
