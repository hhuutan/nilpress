import { bootstrap } from '../lib/session'

/** "340 KB", "4.1 MB": file sizes for people. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** A language's name in that language ("English", "Tiếng Việt"); the code when unknown. */
export function languageName(code: string): string {
  try {
    const name = new Intl.DisplayNames([code], { type: 'language' }).of(code)
    if (name !== undefined && name !== code) {
      return name.charAt(0).toLocaleUpperCase(code) + name.slice(1)
    }
  } catch {
    // An unknown language tag: show the code.
  }
  return code
}

/** The content languages of the site. */
export function contentLocales(): string[] {
  return bootstrap.value?.locales.available ?? ['en']
}
