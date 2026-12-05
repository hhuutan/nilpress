/** Normalizes text to NFC, the form every stored value uses. */
export function nfc(s: string): string {
  return s.normalize('NFC')
}

/** True while an IME composition is active: widgets must not rewrite their value then. */
export function isComposing(e: Event): boolean {
  return (e as InputEvent).isComposing === true || (e as KeyboardEvent).keyCode === 229
}

/** Up to two capital letters naming a site or a person ("Riverside Renovations" -> "RR"). */
export function initials(text: string): string {
  const words = text.trim().split(/\s+/).filter(Boolean)
  const letters =
    words.length > 1
      ? words.slice(0, 2).map((w) => [...w][0] ?? '')
      : [...(words[0] ?? '')].slice(0, 2)
  return letters.join('').toLocaleUpperCase()
}
