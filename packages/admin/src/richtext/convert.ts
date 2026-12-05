/**
 * Conversion between core's stored `RichTextDoc` and the editor's ProseMirror document.
 *
 * ## The canonical form
 *
 * `fromProseMirror(toProseMirror(doc))` returns the canonical form of `doc`. A canonical doc
 * round-trips identically; any valid doc keeps all its text, marks, links and images. The
 * canonical form is a valid `RichTextDoc` where:
 *
 * - empty text nodes are dropped, and adjacent text nodes with equal marks and `href` are
 *   merged into one;
 * - `marks: []` is the same as no marks (the key is left out), and marks are listed in schema
 *   order: `bold`, `italic`, `code`;
 * - `href` is kept only when `safeHref` accepts it (an unsafe one is dropped, its text kept);
 * - an empty list item or blockquote holds one empty paragraph; a list without items is
 *   dropped;
 * - a doc whose only block is an empty paragraph is the empty doc (`content: []`);
 * - an image keeps `alt` when it is a string (even `''`) and has no `alt` key otherwise;
 * - text is in Unicode NFC;
 * - object keys follow core's order (`type` first); the conversion never adds others.
 */
import {
  type Block,
  type Mark as CoreMark,
  type Inline,
  RICHTEXT_MAX_DEPTH,
  type RichTextDoc,
  safeHref,
} from '@nilpress/core/shared'
import type { Mark, Node as PMNode } from 'prosemirror-model'
import { schema } from './schema'

const { nodes: N, marks: M } = schema

/** Core's mark names in schema order, with their ProseMirror mark. */
const MARKS: readonly [CoreMark, 'strong' | 'em' | 'code'][] = [
  ['bold', 'strong'],
  ['italic', 'em'],
  ['code', 'code'],
]

// ---- RichTextDoc → ProseMirror ------------------------------------------------------------

function inlinesToPM(list: readonly Inline[]): PMNode[] {
  const out: PMNode[] = []
  for (const n of list) {
    if (n.type === 'break') {
      out.push(N.hard_break.create())
      continue
    }
    if (n.type !== 'text' || n.text === '') continue
    const marks: Mark[] = []
    const href = safeHref(n.href)
    if (href !== null) marks.push(M.link.create({ href }))
    for (const [core, pm] of MARKS) if (n.marks?.includes(core) === true) marks.push(M[pm].create())
    out.push(schema.text(n.text, marks))
  }
  return out
}

/** Blocks for a container that needs at least one (list item, blockquote). */
function blocksOrParagraph(list: readonly Block[]): PMNode[] {
  const out = blocksToPM(list)
  return out.length > 0 ? out : [N.paragraph.create()]
}

function blocksToPM(list: readonly Block[]): PMNode[] {
  const out: PMNode[] = []
  for (const b of list) {
    switch (b.type) {
      case 'paragraph':
        out.push(N.paragraph.create(null, inlinesToPM(b.content)))
        break
      case 'heading': {
        const level = b.level === 3 || b.level === 4 ? b.level : 2
        out.push(N.heading.create({ level }, inlinesToPM(b.content)))
        break
      }
      case 'blockquote':
        out.push(N.blockquote.create(null, blocksOrParagraph(b.content)))
        break
      case 'list': {
        if (b.items.length === 0) break
        const items = b.items.map((item) => N.list_item.create(null, blocksOrParagraph(item)))
        out.push((b.ordered ? N.ordered_list : N.bullet_list).create(null, items))
        break
      }
      case 'image':
        out.push(
          N.image.create({ mediaId: b.mediaId, alt: typeof b.alt === 'string' ? b.alt : null }),
        )
        break
      case 'hr':
        out.push(N.horizontal_rule.create())
        break
    }
  }
  return out
}

/** The editor document for a stored doc (`undefined`/`null`: an empty one). */
export function toProseMirror(doc: RichTextDoc | null | undefined): PMNode {
  const content = doc === null || doc === undefined ? [] : blocksToPM(doc.content)
  return N.doc.create(null, content.length > 0 ? content : [N.paragraph.create()])
}

// ---- ProseMirror → RichTextDoc ------------------------------------------------------------

type Text = Extract<Inline, { type: 'text' }>

function sameMarks(a: Text, b: Text): boolean {
  return a.href === b.href && (a.marks ?? []).join() === (b.marks ?? []).join()
}

function inlinesFromPM(node: PMNode): Inline[] {
  const out: Inline[] = []
  node.forEach((child) => {
    if (child.type === N.hard_break) {
      out.push({ type: 'break' })
      return
    }
    if (!child.isText || child.text === undefined || child.text === '') return
    const text: Text = { type: 'text', text: child.text.normalize('NFC') }
    const marks = MARKS.filter(([, pm]) => child.marks.some((m) => m.type.name === pm)).map(
      ([core]) => core,
    )
    if (marks.length > 0) text.marks = marks
    const link = child.marks.find((m) => m.type === M.link)
    const href = link === undefined ? null : safeHref(link.attrs.href as string)
    if (href !== null) text.href = href
    const last = out[out.length - 1]
    if (last?.type === 'text' && sameMarks(last, text)) last.text = `${last.text}${text.text}`
    else out.push(text)
  })
  return out
}

function blocksFromPM(node: PMNode): Block[] {
  const out: Block[] = []
  node.forEach((child) => {
    switch (child.type) {
      case N.paragraph:
        out.push({ type: 'paragraph', content: inlinesFromPM(child) })
        break
      case N.heading:
        out.push({
          type: 'heading',
          level: child.attrs.level as 2 | 3 | 4,
          content: inlinesFromPM(child),
        })
        break
      case N.blockquote:
        out.push({ type: 'blockquote', content: blocksFromPM(child) })
        break
      case N.bullet_list:
      case N.ordered_list: {
        const items: Block[][] = []
        child.forEach((item) => {
          items.push(blocksFromPM(item))
        })
        out.push({ type: 'list', ordered: child.type === N.ordered_list, items })
        break
      }
      case N.image: {
        const alt = child.attrs.alt as string | null
        out.push(
          alt === null
            ? { type: 'image', mediaId: child.attrs.mediaId as string }
            : { type: 'image', mediaId: child.attrs.mediaId as string, alt },
        )
        break
      }
      case N.horizontal_rule:
        out.push({ type: 'hr' })
        break
    }
  })
  return out
}

/** The stored doc for an editor document, in the canonical form above. */
export function fromProseMirror(node: PMNode): RichTextDoc {
  const content = blocksFromPM(node)
  const only = content[0]
  if (content.length === 1 && only?.type === 'paragraph' && only.content.length === 0) {
    return { type: 'doc', content: [] }
  }
  return { type: 'doc', content }
}

// ---- Core's limits ------------------------------------------------------------------------

/**
 * Core's measures of a doc (`validateRichText`): `nodes` counts every block and inline node,
 * `text` the characters of the text nodes.
 */
export function measure(doc: RichTextDoc): { nodes: number; text: number } {
  let nodes = 0
  let text = 0
  const blocks = (list: readonly Block[]): void => {
    for (const b of list) {
      nodes++
      if (b.type === 'paragraph' || b.type === 'heading') {
        for (const n of b.content) {
          nodes++
          if (n.type === 'text') text += n.text.length
        }
      } else if (b.type === 'blockquote') blocks(b.content)
      else if (b.type === 'list') for (const item of b.items) blocks(item)
    }
  }
  blocks(doc.content)
  return { nodes, text }
}

/**
 * The deepest nesting of an editor document as core counts it: a block in the doc is at depth 1;
 * a quote's children, a list item's blocks and a text block's inline content are one deeper.
 * Core refuses a doc deeper than `RICHTEXT_MAX_DEPTH`.
 */
export function depthOf(node: PMNode): number {
  const walk = (container: PMNode, depth: number): number => {
    let max = depth
    container.forEach((child) => {
      if (child.isTextblock) max = Math.max(max, depth + 1)
      else if (child.type === N.blockquote) max = Math.max(max, walk(child, depth + 1))
      else if (child.type === N.bullet_list || child.type === N.ordered_list) {
        child.forEach((item) => {
          max = Math.max(max, walk(item, depth + 1))
        })
      }
    })
    return max
  }
  return walk(node, 1)
}

/** Whether core accepts the nesting of an editor document. */
export function depthAllowed(node: PMNode): boolean {
  return depthOf(node) <= RICHTEXT_MAX_DEPTH
}
