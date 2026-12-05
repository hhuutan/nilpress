import type { ResolvedConfig } from '../content/resolve'
import { slugify } from '../util/text'

/**
 * The public URL of the media object `media/<id>/<file>`: on the media domain when
 * `config.media.publicBaseUrl` is set, else root-relative (served by the Worker route).
 */
export function mediaPublicUrl(config: ResolvedConfig, id: string, file: string): string {
  return `${config.media.publicBaseUrl ?? ''}/media/${id}/${file}`
}

const MAX_FILENAME = 200
const MAX_SLUG = 100
const EXTENSION = /^[a-z0-9]{1,8}$/
// Control characters, bidi embeddings and overrides, and (in `u` mode, only lone) surrogates.
const UNSAFE_CHARS = /[\p{Cc}\u202a-\u202e\u2066-\u2069\ud800-\udfff]/gu

/**
 * A file name as stored and shown: the original without control characters (or bidi controls
 * and lone surrogates), at most 200 characters. A longer name loses the end of its stem, not
 * its extension (when it has one that matches `^[a-z0-9]{1,8}$`, any case), so the name still
 * says its type.
 */
export function cleanFilename(name: string): string {
  const chars = Array.from(name.replace(UNSAFE_CHARS, ''))
  if (chars.length <= MAX_FILENAME) return chars.join('').trim()
  const full = chars.join('')
  const dot = full.lastIndexOf('.')
  const suffix = dot > 0 && EXTENSION.test(full.slice(dot + 1).toLowerCase()) ? full.slice(dot) : ''
  const stem = Array.from(full.slice(0, full.length - suffix.length))
  return `${stem.slice(0, MAX_FILENAME - suffix.length).join('')}${suffix}`.trim()
}

/** The last path segment of a name a client sent. */
const basename = (name: string) =>
  name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1)

/** Extensions that run or render as markup or script when opened: never kept from a client name. */
const DANGEROUS_EXTENSIONS = new Set([
  'html',
  'htm',
  'xhtml',
  'xml',
  'svg',
  'js',
  'mjs',
  'hta',
  'bat',
  'cmd',
  'exe',
  'msi',
  'ps1',
  'sh',
  'vbs',
  'jar',
  'scr',
  'com',
  'dll',
  'lnk',
])

/** Extensions of common document types the sniffer does not recognise. */
const DECLARED_EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'application/zip': 'zip',
  'audio/mpeg': 'mp3',
  'video/mp4': 'mp4',
}

/** The extension for a declared (not sniffed) content type, when it is a known document type. */
export function declaredExtension(type: string): string | null {
  return DECLARED_EXTENSIONS[type] ?? null
}

/** A name split into its stem and its extension (lowercased), when it has one. */
function splitName(name: string): { stem: string; ext: string | null } {
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return EXTENSION.test(ext) ? { stem: name.slice(0, dot), ext } : { stem: name, ext: null }
}

/**
 * A name safe for R2 keys and URLs: the slug of the name without its directory and extension
 * (at most 100 characters, `file` when empty), then `.<ext>`. `ext` is the validated extension
 * (of the sniffed or declared type); without one, the original extension when it matches
 * `^[a-z0-9]{1,8}$` (lowercased) and is not one that runs or renders (`html`, `js`, `exe`, …),
 * else none.
 */
export function safeFilename(name: string, ext: string | null): string {
  const { stem, ext: original } = splitName(basename(name))
  const slug = slugify(stem).slice(0, MAX_SLUG).replace(/-+$/, '') || 'file'
  const finalExt =
    ext ?? (original !== null && !DANGEROUS_EXTENSIONS.has(original) ? original : null)
  return finalExt === null ? slug : `${slug}.${finalExt}`
}

/** RFC 5987 percent-encoding: `encodeURIComponent` plus `'`, `(`, `)` and `*`. */
const encodeRfc5987 = (s: string) =>
  encodeURIComponent(s).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )

/**
 * `Content-Disposition` of a download: always an attachment. `file` is the stored file name
 * (default `safeFilename(filename, null)`): it is the ASCII `filename`, and its extension
 * replaces the original one in `filename*`, the original name cleaned and without directories.
 * So the name a browser saves always carries the validated extension.
 */
export function contentDisposition(
  filename: string,
  file: string = safeFilename(filename, null),
): string {
  const stem = splitName(basename(cleanFilename(filename))).stem.trim() || 'file'
  const dot = file.lastIndexOf('.')
  const name = dot > 0 ? `${stem}${file.slice(dot)}` : stem
  return `attachment; filename="${file}"; filename*=UTF-8''${encodeRfc5987(name)}`
}
