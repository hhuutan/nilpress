import { setBlockType, toggleMark, wrapIn } from 'prosemirror-commands'
import type { MarkType, NodeType, Node as PMNode } from 'prosemirror-model'
import { liftListItem, wrapInList } from 'prosemirror-schema-list'
import { type Command, type EditorState, NodeSelection } from 'prosemirror-state'
import { liftTarget } from 'prosemirror-transform'
import { schema } from './schema'

const { nodes: N, marks: M } = schema

/** The block types of the toolbar's select: `p` or a heading `h2`–`h4`. */
export type BlockValue = 'p' | 'h2' | 'h3' | 'h4'

/** Whether `type` applies at the caret (or anywhere in the selection). */
export function markActive(state: EditorState, type: MarkType): boolean {
  const { from, to, empty, $from } = state.selection
  if (empty) return type.isInSet(state.storedMarks ?? $from.marks()) !== undefined
  return state.doc.rangeHasMark(from, to, type)
}

/** The block type at the caret, or `null` when it is not a paragraph or heading. */
export function blockValue(state: EditorState): BlockValue | null {
  const parent = state.selection.$from.parent
  if (parent.type === N.paragraph) return 'p'
  if (parent.type === N.heading) return `h${parent.attrs.level as 2 | 3 | 4}`
  return null
}

export function setBlock(value: BlockValue): Command {
  if (value === 'p') return setBlockType(N.paragraph)
  return setBlockType(N.heading, { level: Number(value.slice(1)) })
}

/** The nearest list around the caret: its position and node. */
function listAround(state: EditorState): { pos: number; node: PMNode } | null {
  const { $from } = state.selection
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d)
    if (node.type === N.bullet_list || node.type === N.ordered_list) {
      return { pos: $from.before(d), node }
    }
  }
  return null
}

/** Whether the caret is in a list of `type` (the nearest list). */
export function inList(state: EditorState, type: NodeType): boolean {
  return listAround(state)?.node.type === type
}

/** Out of a list of this type, into another type, or into a new list. */
export function toggleList(type: NodeType): Command {
  return (state, dispatch) => {
    const around = listAround(state)
    if (around === null) return wrapInList(type)(state, dispatch)
    if (around.node.type === type) return liftListItem(N.list_item)(state, dispatch)
    dispatch?.(state.tr.setNodeMarkup(around.pos, type))
    return true
  }
}

/** Whether the caret is inside a quote. */
export function inQuote(state: EditorState): boolean {
  const { $from } = state.selection
  for (let d = $from.depth; d > 0; d--) if ($from.node(d).type === N.blockquote) return true
  return false
}

/** Out of the nearest quote, or into a new one. */
export const toggleQuote: Command = (state, dispatch) => {
  if (!inQuote(state)) return wrapIn(N.blockquote)(state, dispatch)
  const { $from, $to } = state.selection
  const range = $from.blockRange($to, (node) => node.type === N.blockquote)
  const target = range === null ? null : liftTarget(range)
  if (range === null || target === null || target === undefined) return false
  dispatch?.(state.tr.lift(range, target).scrollIntoView())
  return true
}

export const insertRule: Command = (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(N.horizontal_rule.create()).scrollIntoView())
  return true
}

export const insertBreak: Command = (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(N.hard_break.create()).scrollIntoView())
  return true
}

export function insertImage(mediaId: string, alt: string | null): Command {
  return (state, dispatch) => {
    dispatch?.(state.tr.replaceSelectionWith(N.image.create({ mediaId, alt })).scrollIntoView())
    return true
  }
}

export const toggleBold = toggleMark(M.strong)
export const toggleItalic = toggleMark(M.em)
export const toggleCode = toggleMark(M.code)

// ---- Links ----------------------------------------------------------------------------------

export type LinkRange = { from: number; to: number; href: string | null }

/** The extent of the link at `pos` (the text right after it, else right before it). */
export function linkAt(doc: PMNode, pos: number): LinkRange | null {
  const $pos = doc.resolve(pos)
  const parent = $pos.parent
  if (!parent.isTextblock) return null
  const start = $pos.start()
  const find = (index: number) => {
    const child = index >= 0 && index < parent.childCount ? parent.child(index) : null
    return child?.marks.find((m) => m.type === M.link) ?? null
  }
  let index = $pos.index()
  let mark = find(index)
  if (mark === null && $pos.textOffset === 0) {
    index -= 1
    mark = find(index)
  }
  if (mark === null) return null
  let first = index
  let last = index
  while (first > 0 && mark.isInSet(parent.child(first - 1).marks)) first--
  while (last < parent.childCount - 1 && mark.isInSet(parent.child(last + 1).marks)) last++
  let from = start
  for (let i = 0; i < first; i++) from += parent.child(i).nodeSize
  let to = from
  for (let i = first; i <= last; i++) to += parent.child(i).nodeSize
  return { from, to, href: mark.attrs.href as string }
}

/** What the link dialog edits; `textEditable` when its text may be rewritten too. */
export type LinkTarget = LinkRange & { text: string; textEditable: boolean }

/**
 * Whether a link can be added at the selection: never on a selected image or rule (a node
 * selection), which a link cannot hold.
 */
export function canLink(state: EditorState): boolean {
  return !(state.selection instanceof NodeSelection)
}

/**
 * Whether the text of `from..to` can be replaced as one run: plain text inside one textblock.
 * A range across blocks, or one holding a line break, only gets the mark.
 */
function plainRun(doc: PMNode, from: number, to: number): boolean {
  const $from = doc.resolve(from)
  if (!$from.parent.isTextblock || !$from.sameParent(doc.resolve(to))) return false
  let plain = true
  doc.nodesBetween(from, to, (node) => {
    if (node.isInline && !node.isText) plain = false
    return plain
  })
  return plain
}

/** What the link dialog edits: the link under the caret, or the selection. */
export function linkTarget(state: EditorState): LinkTarget {
  const { from, to, empty } = state.selection
  const at = linkAt(state.doc, from)
  const range =
    at !== null && (empty || (from >= at.from && to <= at.to)) ? at : { from, to, href: null }
  return {
    ...range,
    text: state.doc.textBetween(range.from, range.to, ' '),
    textEditable: plainRun(state.doc, range.from, range.to),
  }
}

/**
 * Puts `href` on the target. Its text is replaced with `text` only when that changed and the
 * target is one plain run of text; otherwise only the mark changes, so blocks, line breaks and
 * images in the range are kept.
 */
export function applyLink(target: LinkTarget, text: string, href: string): Command {
  return (state, dispatch) => {
    if (!canLink(state)) return false
    const tr = state.tr
    let { from, to } = target
    if (target.textEditable) {
      const label = text === '' ? (target.text === '' ? href : target.text) : text
      if (label !== target.text) {
        const marks = state.doc
          .resolve(from)
          .marks()
          .filter((m) => m.type !== M.link)
        tr.replaceWith(from, to, schema.text(label, marks))
        to = from + label.length
      }
    }
    if (from === to) return false
    tr.removeMark(from, to, M.link).addMark(from, to, M.link.create({ href }))
    dispatch?.(tr.scrollIntoView())
    return true
  }
}

export function removeLink(range: LinkRange): Command {
  return (state, dispatch) => {
    dispatch?.(state.tr.removeMark(range.from, range.to, M.link))
    return true
  }
}
