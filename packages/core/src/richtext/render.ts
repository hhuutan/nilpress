import { safeHref } from './href'
import type { Block, Inline, RichTextDoc } from './types'

/** `s` as HTML text: `&`, `<`, `>` and `"` escaped. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** `s` as a double-quoted HTML attribute value: `escapeHtml` plus `'`. */
export function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/'/g, '&#39;')
}

function inlineToHtml(n: Inline): string {
  if (n.type === 'break') return '<br>'
  let out = escapeHtml(n.text)
  const marks = n.marks ?? []
  if (marks.includes('code')) out = `<code>${out}</code>`
  if (marks.includes('italic')) out = `<em>${out}</em>`
  if (marks.includes('bold')) out = `<strong>${out}</strong>`
  const href = safeHref(n.href)
  if (href !== null) out = `<a href="${escapeAttr(href)}">${out}</a>`
  return out
}

function blockToHtml(b: Block): string {
  const many = (list: Block[]) => list.map(blockToHtml).join('')
  switch (b.type) {
    case 'paragraph':
      return `<p>${b.content.map(inlineToHtml).join('')}</p>`
    case 'heading':
      return `<h${b.level}>${b.content.map(inlineToHtml).join('')}</h${b.level}>`
    case 'blockquote':
      return `<blockquote>${many(b.content)}</blockquote>`
    case 'list': {
      const tag = b.ordered ? 'ol' : 'ul'
      return `<${tag}>${b.items.map((item) => `<li>${many(item)}</li>`).join('')}</${tag}>`
    }
    case 'image':
      // A placeholder, expanded at render time from the media table (`expandMediaInHtml`).
      return `<img data-np-media="${escapeAttr(b.mediaId)}" alt="${escapeAttr(b.alt ?? '')}">`
    case 'hr':
      return '<hr>'
  }
}

/**
 * Render a validated document to HTML. Text and attributes are escaped; unsafe hrefs are
 * dropped. Images become `<img data-np-media="<id>" alt="…">` placeholders, so the stored HTML
 * never holds a media URL.
 */
export function richTextToHtml(doc: RichTextDoc): string {
  return doc.content.map(blockToHtml).join('')
}

function inlineToText(n: Inline): string {
  return n.type === 'break' ? '\n' : n.text
}

function blockToText(b: Block): string | null {
  switch (b.type) {
    case 'paragraph':
    case 'heading':
      return b.content.map(inlineToText).join('')
    case 'blockquote':
      return blocksToText(b.content)
    case 'list':
      return b.items.map(blocksToText).join('\n')
    case 'image':
    case 'hr':
      return null
  }
}

function blocksToText(blocks: Block[]): string {
  return blocks
    .map(blockToText)
    .filter((s): s is string => s !== null)
    .join('\n')
}

/** Plain-text projection of a validated document (for search indexing). Images are omitted. */
export function richTextToPlainText(doc: RichTextDoc): string {
  return blocksToText(doc.content)
}
