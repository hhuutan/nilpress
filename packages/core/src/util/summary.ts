/** The length of a description: what search engines show of one. */
const DESCRIPTION_MAX = 160

/**
 * Plain text, whitespace collapsed, cut to at most `max` characters at a word boundary with
 * `…` appended only when cut.
 */
export function summarize(text: string, max = DESCRIPTION_MAX): string {
  const s = text.replace(/\s+/g, ' ').trim()
  if (s.length <= max) return s
  const room = s.slice(0, max)
  const space = room.lastIndexOf(' ')
  const cut = space > 0 ? room.slice(0, space) : room.slice(0, max - 1)
  return `${cut.replace(/[\s,;:]+$/, '')}…`
}
