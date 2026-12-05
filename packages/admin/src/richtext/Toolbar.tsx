import type { JSX, VNode } from 'preact'
import { redo, redoDepth, undo, undoDepth } from 'prosemirror-history'
import type { Command, EditorState } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import { t } from '../lib/i18n'
import { Icon, type IconName } from '../ui'
import {
  type BlockValue,
  blockValue,
  canLink,
  inList,
  inQuote,
  insertRule,
  linkAt,
  markActive,
  setBlock,
  toggleBold,
  toggleCode,
  toggleItalic,
  toggleList,
  toggleQuote,
} from './commands'
import { schema } from './schema'

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

/** A shortcut as the platform writes it: `Ctrl+B`, or `⌘B` on Apple devices. */
export function shortcut(key: string, shift = false): string {
  if (isMac) return `${shift ? '⇧' : ''}⌘${key}`
  return `Ctrl+${shift ? 'Shift+' : ''}${key}`
}

type ToolbarProps = {
  view: EditorView
  state: EditorState
  disabled: boolean
  onLink: () => void
  onImage: () => void
}

/** The formatting toolbar of screen 6. Buttons keep the editor's focus and selection. */
export function Toolbar(props: ToolbarProps): VNode {
  const { view, state, disabled } = props
  const run = (cmd: Command) => {
    cmd(view.state, view.dispatch, view)
    view.focus()
  }
  const keep = (e: Event) => e.preventDefault()

  const btn = (p: {
    label: string
    icon: IconName
    onClick: () => void
    pressed?: boolean
    enabled?: boolean
  }): VNode => (
    <button
      class="btn"
      type="button"
      aria-label={p.label}
      title={p.label}
      aria-pressed={p.pressed === undefined ? undefined : p.pressed ? 'true' : 'false'}
      disabled={disabled || p.enabled === false}
      onMouseDown={keep}
      onClick={p.onClick}
    >
      <Icon name={p.icon} />
    </button>
  )
  const sep = <span class="sep" />

  const block = blockValue(state)
  const onBlock = (e: JSX.TargetedEvent<HTMLSelectElement>) => {
    run(setBlock(e.currentTarget.value as BlockValue))
  }
  const linkActive = linkAt(state.doc, state.selection.from) !== null

  return (
    <div class="rt__bar" role="toolbar" aria-label={t('rt.toolbar')}>
      <select
        class="select"
        aria-label={t('rt.block_type')}
        value={block ?? 'p'}
        disabled={disabled || block === null}
        onChange={onBlock}
      >
        <option value="p">{t('rt.paragraph')}</option>
        <option value="h2">{t('rt.heading')}</option>
        <option value="h3">{t('rt.subheading')}</option>
        <option value="h4">{t('rt.small_heading')}</option>
      </select>
      {sep}
      {btn({
        label: t('rt.bold', { keys: shortcut('B') }),
        icon: 'bold',
        pressed: markActive(state, schema.marks.strong),
        onClick: () => run(toggleBold),
      })}
      {btn({
        label: t('rt.italic', { keys: shortcut('I') }),
        icon: 'italic',
        pressed: markActive(state, schema.marks.em),
        onClick: () => run(toggleItalic),
      })}
      {btn({
        label: t('rt.code'),
        icon: 'code',
        pressed: markActive(state, schema.marks.code),
        onClick: () => run(toggleCode),
      })}
      {btn({
        label: t('rt.link', { keys: shortcut('K') }),
        icon: 'link',
        pressed: linkActive,
        // A selected image or rule cannot hold a link.
        enabled: canLink(state),
        onClick: props.onLink,
      })}
      {sep}
      {btn({
        label: t('rt.bullet_list'),
        icon: 'list',
        pressed: inList(state, schema.nodes.bullet_list),
        onClick: () => run(toggleList(schema.nodes.bullet_list)),
      })}
      {btn({
        label: t('rt.ordered_list'),
        icon: 'list-ol',
        pressed: inList(state, schema.nodes.ordered_list),
        onClick: () => run(toggleList(schema.nodes.ordered_list)),
      })}
      {btn({
        label: t('rt.quote'),
        icon: 'quote',
        pressed: inQuote(state),
        onClick: () => run(toggleQuote),
      })}
      {btn({ label: t('rt.rule'), icon: 'minus', onClick: () => run(insertRule) })}
      {btn({ label: t('rt.insert_image'), icon: 'image', onClick: props.onImage })}
      {sep}
      {btn({
        label: t('rt.undo', { keys: shortcut('Z') }),
        icon: 'undo',
        enabled: undoDepth(state) > 0,
        onClick: () => run(undo),
      })}
      {btn({
        label: t('rt.redo', { keys: shortcut('Z', true) }),
        icon: 'redo',
        enabled: redoDepth(state) > 0,
        onClick: () => run(redo),
      })}
    </div>
  )
}
