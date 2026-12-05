const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
}

/**
 * Code points XML 1.0 does not allow anywhere in a document, even escaped: C0 controls other
 * than tab, line feed and carriage return, U+FFFE, U+FFFF, and lone surrogates.
 */
const XML_INVALID = new RegExp(
  '[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\uFFFE\\uFFFF]|' +
    '[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]',
  'g',
)

/** Any character `xmlEscape` changes: markup, or a candidate for `XML_INVALID`. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is the point
const XML_SPECIAL = /[&<>"'\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF\uD800-\uDFFF]/

/**
 * `s` safe in XML text and in a double- or single-quoted attribute value: markup characters
 * escaped, and characters XML cannot carry (such as a pasted U+000B line break) removed.
 */
export function xmlEscape(s: string): string {
  // Most values (paths, dates, locales) hold none of these: one scan, no copy.
  if (!XML_SPECIAL.test(s)) return s
  return s.replace(XML_INVALID, '').replace(/[&<>"']/g, (c) => XML_ESCAPES[c] as string)
}
