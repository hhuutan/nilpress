import { escapeAttr } from '../richtext/render'
import type { MediaRef } from '../site/theme'

/**
 * `srcset` and `sizes` of an image: the smaller variants by width, then the original. Both are
 * `undefined` when the image has no smaller variant.
 */
export function sources(
  media: MediaRef,
  sizes: string | undefined,
): { srcset: string | undefined; sizes: string | undefined } {
  const variants = (media.variants ?? [])
    .filter((v) => v.width < media.width)
    .sort((a, b) => a.width - b.width)
  if (variants.length === 0) return { srcset: undefined, sizes: undefined }
  const all = [...variants, { width: media.width, url: media.url }]
  return { srcset: all.map((v) => `${v.url} ${v.width}w`).join(', '), sizes }
}

/** The rich-text image placeholder `richTextToHtml` writes; its alt is already escaped. */
const PLACEHOLDER = /<img data-np-media="([0-9a-z]{12})" alt="([^"]*)">/g

/** The media id of each placeholder in stored rich-text HTML. */
const PLACEHOLDER_ID = /<img data-np-media="([0-9a-z]{12})"/g

/**
 * Add to `out` the media ids of the image placeholders in stored rich-text HTML: the same ids
 * as the image nodes of the document it was generated from, without parsing that document.
 */
export function placeholderMediaIds(html: string, out: Set<string>): void {
  for (const m of html.matchAll(PLACEHOLDER_ID)) out.add(m[1] as string)
}

/** Rich-text images span the content column unless told otherwise. */
const DEFAULT_SIZES = '100vw'

/**
 * Expand the image placeholders of stored rich-text HTML into sized, lazy `<img>` tags with
 * the URLs of `refs` (so a new media domain needs no re-save). The placeholder's own alt
 * (already escaped) wins when non-empty, else the media's alt. Placeholders of unknown ids
 * are removed; any other tag is left as it is.
 */
export function expandMediaInHtml(
  html: string,
  refs: ReadonlyMap<string, MediaRef>,
  opts: { sizes?: string } = {},
): string {
  return html.replace(PLACEHOLDER, (_, id: string, alt: string) => {
    const ref = refs.get(id)
    if (ref === undefined) return ''
    const { srcset, sizes } = sources(ref, opts.sizes ?? DEFAULT_SIZES)
    const attrs = [`src="${escapeAttr(ref.url)}"`]
    if (srcset !== undefined) attrs.push(`srcset="${escapeAttr(srcset)}"`)
    if (sizes !== undefined) attrs.push(`sizes="${escapeAttr(sizes)}"`)
    attrs.push(
      `width="${ref.width}"`,
      `height="${ref.height}"`,
      `alt="${alt !== '' ? alt : escapeAttr(ref.alt ?? '')}"`,
      'loading="lazy"',
    )
    return `<img ${attrs.join(' ')}>`
  })
}
