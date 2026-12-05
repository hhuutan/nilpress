const COMBINING_MARKS = /\p{M}/gu
/**
 * The whitespace `foldText` rewrites: a run of two or more characters, or a lone one other than
 * a space. Leaving the lone spaces between words alone gives the same text as replacing every
 * run (`/\s+/g`) with a fraction of the matches: on a long body, several times faster.
 */
const LOOSE_WHITESPACE = /\s{2,}|[^\S ]/g
const MAX_SLUG_LENGTH = 200

/** Lowercase, strip diacritics (including `đ` → `d`), collapse whitespace, trim. */
export function foldText(input: string): string {
  return input
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .replace(LOOSE_WHITESPACE, ' ')
    .trim()
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: dropping control characters is the point
const CONTROL_CHARS = /[\u0000-\u0008\u000e-\u001f\u007f]/g

/**
 * A search query folded like `foldText`, without C0 control characters or U+007F: the
 * whitespace ones (tab, newline…) separate words like a space, the others are dropped.
 */
export function foldQuery(input: string): string {
  return foldText(input.replace(CONTROL_CHARS, ''))
}

/** URL-safe slug: folded text, non-alphanumeric runs become `-`, max 200 chars. */
export function slugify(input: string): string {
  return foldText(input)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, '')
}
