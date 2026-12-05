/** A language's own name ("English", "Tiếng Việt"), capitalized; the code when unknown. */
export function languageName(code: string): string {
  try {
    const name = new Intl.DisplayNames([code], { type: 'language' }).of(code)
    if (name !== undefined && name !== code)
      return name.charAt(0).toLocaleUpperCase(code) + name.slice(1)
  } catch {
    // An unknown tag: show the code.
  }
  return code.toUpperCase()
}
