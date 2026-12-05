import { safeHref } from '@nilpress/core/shared'
import { type Mark, type MarkSpec, type NodeSpec, Schema } from 'prosemirror-model'

/** A media id as core stores it in an `image` node. */
export const MEDIA_ID_RE = /^[0-9a-z]{12}$/

/** Heading levels the editor offers (core allows 2–4; `h1` is the page title). */
export type HeadingLevel = 2 | 3 | 4

type NodeName =
  | 'doc'
  | 'paragraph'
  | 'heading'
  | 'blockquote'
  | 'bullet_list'
  | 'ordered_list'
  | 'list_item'
  | 'image'
  | 'horizontal_rule'
  | 'text'
  | 'hard_break'
type MarkName = 'link' | 'strong' | 'em' | 'code'

const nodes: Record<NodeName, NodeSpec> = {
  doc: { content: 'block+' },
  paragraph: {
    group: 'block',
    content: 'inline*',
    parseDOM: [{ tag: 'p' }],
    toDOM: () => ['p', 0],
  },
  heading: {
    group: 'block',
    content: 'inline*',
    attrs: { level: { default: 2 } },
    defining: true,
    // `h1` is the page's own title, so a pasted one becomes a heading; `h5`/`h6` become the
    // smallest heading.
    parseDOM: [
      { tag: 'h1', attrs: { level: 2 } },
      { tag: 'h2', attrs: { level: 2 } },
      { tag: 'h3', attrs: { level: 3 } },
      { tag: 'h4', attrs: { level: 4 } },
      { tag: 'h5', attrs: { level: 4 } },
      { tag: 'h6', attrs: { level: 4 } },
    ],
    toDOM: (node) => [`h${node.attrs.level as number}`, 0],
  },
  blockquote: {
    group: 'block',
    content: 'block+',
    defining: true,
    parseDOM: [{ tag: 'blockquote' }],
    toDOM: () => ['blockquote', 0],
  },
  bullet_list: {
    group: 'block',
    content: 'list_item+',
    parseDOM: [{ tag: 'ul' }],
    toDOM: () => ['ul', 0],
  },
  ordered_list: {
    group: 'block',
    content: 'list_item+',
    parseDOM: [{ tag: 'ol' }],
    toDOM: () => ['ol', 0],
  },
  list_item: {
    content: 'block+',
    defining: true,
    parseDOM: [{ tag: 'li' }],
    toDOM: () => ['li', 0],
  },
  image: {
    group: 'block',
    atom: true,
    draggable: true,
    attrs: { mediaId: {}, alt: { default: null } },
    // Only images from this site's media library: an `<img>` from elsewhere has no media id,
    // so it matches no rule and is dropped.
    parseDOM: [
      {
        tag: 'img[data-np-media]',
        getAttrs: (dom) => {
          const id = (dom as HTMLElement).getAttribute('data-np-media') ?? ''
          if (!MEDIA_ID_RE.test(id)) return false
          return { mediaId: id, alt: (dom as HTMLElement).getAttribute('alt') }
        },
      },
    ],
    // Core's placeholder form: copy and paste inside the admin keeps the image.
    toDOM: (node) => ['img', { 'data-np-media': node.attrs.mediaId, alt: node.attrs.alt }],
  },
  horizontal_rule: {
    group: 'block',
    parseDOM: [{ tag: 'hr' }],
    toDOM: () => ['hr'],
  },
  text: { group: 'inline' },
  hard_break: {
    inline: true,
    group: 'inline',
    selectable: false,
    parseDOM: [{ tag: 'br' }],
    toDOM: () => ['br'],
  },
}

const isStrong = (m: Mark) => m.type.name === 'strong'
const isEm = (m: Mark) => m.type.name === 'em'

// The order of the marks is the schema order: a link wraps bold, which wraps italic, which
// wraps code (the nesting core's renderer uses).
const marks: Record<MarkName, MarkSpec> = {
  link: {
    attrs: { href: {} },
    inclusive: false,
    parseDOM: [
      {
        tag: 'a[href]',
        // An unsafe address matches no rule: the mark is dropped and the text kept.
        getAttrs: (dom) => {
          const href = safeHref((dom as HTMLElement).getAttribute('href') ?? undefined)
          return href === null ? false : { href }
        },
      },
    ],
    // Never a navigable unsafe `href`: a null attribute is not written.
    toDOM: (mark) => [
      'a',
      { href: safeHref(mark.attrs.href as string), rel: 'noopener noreferrer' },
      0,
    ],
  },
  strong: {
    parseDOM: [
      { tag: 'strong' },
      // Google Docs wraps a whole paste in `<b style="font-weight:normal">`: no bold.
      {
        tag: 'b',
        getAttrs: (dom) => ((dom as HTMLElement).style.fontWeight === 'normal' ? false : null),
      },
      { style: 'font-weight=400', clearMark: isStrong },
      { style: 'font-weight=normal', clearMark: isStrong },
      {
        style: 'font-weight',
        getAttrs: (value) => (/^(bold(er)?|[5-9]\d{2,})$/.test(value) ? null : false),
      },
    ],
    toDOM: () => ['strong', 0],
  },
  em: {
    parseDOM: [
      { tag: 'i' },
      { tag: 'em' },
      { style: 'font-style=normal', clearMark: isEm },
      { style: 'font-style=italic' },
    ],
    toDOM: () => ['em', 0],
  },
  code: {
    parseDOM: [{ tag: 'code' }],
    toDOM: () => ['code', 0],
  },
}

/** The ProseMirror schema of core's `RichTextDoc`. */
export const schema = new Schema<NodeName, MarkName>({ nodes, marks })
