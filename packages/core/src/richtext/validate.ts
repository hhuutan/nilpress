export const RICHTEXT_MAX_DEPTH = 8
export const RICHTEXT_MAX_NODES = 2000
export const RICHTEXT_MAX_TEXT = 200000

const MEDIA_ID_RE = /^[0-9a-z]{12}$/
const MARKS = new Set(['bold', 'italic', 'code'])

type Obj = Record<string, unknown>

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Structural validation of a stored rich-text document. Depth counts block nesting
 * (a block directly in the doc is depth 1; list items and blockquote children add one;
 * inline nodes sit one level below their block).
 */
export function validateRichText(value: unknown): boolean {
  if (!isObj(value) || value.type !== 'doc' || !Array.isArray(value.content)) return false
  let nodes = 0
  let chars = 0

  const countNode = (): boolean => ++nodes <= RICHTEXT_MAX_NODES

  const inlines = (list: unknown, depth: number): boolean => {
    if (!Array.isArray(list) || depth > RICHTEXT_MAX_DEPTH) return false
    for (const n of list) {
      if (!isObj(n) || !countNode()) return false
      if (n.type === 'break') continue
      if (n.type !== 'text' || typeof n.text !== 'string') return false
      chars += n.text.length
      if (chars > RICHTEXT_MAX_TEXT) return false
      if (n.href !== undefined && typeof n.href !== 'string') return false
      if (n.marks !== undefined) {
        if (!Array.isArray(n.marks)) return false
        for (const m of n.marks) if (typeof m !== 'string' || !MARKS.has(m)) return false
      }
    }
    return true
  }

  const blocks = (list: unknown, depth: number): boolean => {
    if (!Array.isArray(list) || depth > RICHTEXT_MAX_DEPTH) return false
    for (const b of list) {
      if (!isObj(b) || !countNode()) return false
      switch (b.type) {
        case 'paragraph':
          if (!inlines(b.content, depth + 1)) return false
          break
        case 'heading':
          if (b.level !== 2 && b.level !== 3 && b.level !== 4) return false
          if (!inlines(b.content, depth + 1)) return false
          break
        case 'blockquote':
          if (!blocks(b.content, depth + 1)) return false
          break
        case 'list':
          if (typeof b.ordered !== 'boolean' || !Array.isArray(b.items)) return false
          for (const item of b.items) if (!blocks(item, depth + 1)) return false
          break
        case 'image':
          if (typeof b.mediaId !== 'string' || !MEDIA_ID_RE.test(b.mediaId)) return false
          if (b.alt !== undefined && typeof b.alt !== 'string') return false
          break
        case 'hr':
          break
        default:
          return false
      }
    }
    return true
  }

  return blocks(value.content, 1)
}
