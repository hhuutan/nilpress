import { type Child, jsx } from 'hono/jsx'
import type { ResolvedCollection } from '../content/resolve'
import type { EntryView } from '../content/types'
import type { FieldDef } from '../fields/types'
import { richTextToPlainText } from '../richtext/render'
import type { RichTextDoc } from '../richtext/types'
import { summarize } from '../util/summary'
import type { RouteDef } from './router'
import type { MediaRef, RenderContext } from './theme'

export { summarize }

/** SEO values a theme passes to `ctx.seo()`; each one wins over the values derived from content. */
export interface SeoInput {
  title?: string
  description?: string
  /** `null` means no share image, without falling back to the entry or site image. */
  image?: MediaRef | null
  type?: 'website' | 'article'
  noindex?: boolean
}

/** The values of a page's SEO head after resolution. `null` values are not emitted. */
export interface ResolvedSeo {
  /** The `<title>` text: the page title through the title template, or the site name. */
  title: string | null
  /** The page title before the template (or the site name); `og:title`. */
  pageTitle: string | null
  description: string | null
  image: MediaRef | null
  canonical: string | null
  type: 'website' | 'article'
  noindex: boolean
}

/** `v` as a trimmed non-empty string, else `null`. */
export function str(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s === '' ? null : s
}

/** A group value as an object; anything else is an empty group. */
export function groupOf(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {}
}

/** Whether `v` can be used as an image: a `MediaRef`-shaped object with a URL and a size. */
export function isMediaRef(v: unknown): v is MediaRef {
  if (typeof v !== 'object' || v === null) return false
  const m = v as Record<string, unknown>
  return (
    str(m.url) !== null &&
    typeof m.width === 'number' &&
    Number.isFinite(m.width) &&
    typeof m.height === 'number' &&
    Number.isFinite(m.height)
  )
}

/** An http(s) URL as is, a site path (`/…`) made absolute with the site origin, else `null`. */
export function absolute(ctx: RenderContext, url: string): string | null {
  if (/^https?:\/\//i.test(url)) return url
  if (url.startsWith('/') && !url.startsWith('//')) return ctx.config.site.origin + url
  return null
}

/** The site name: `name` of the site settings, else the configured site name. */
export function siteName(ctx: RenderContext): string | null {
  return str(ctx.site?.fields.name) ?? str(ctx.config.site.name)
}

/** The collection of the route being rendered, if it has one. */
export function routeCollection(ctx: RenderContext): ResolvedCollection | null {
  const name = ctx.route.collection
  return name === null ? null : (ctx.config.collections.get(name) ?? null)
}

/** Whether `route` is the home page in `locale`: the static route whose path is `/`. */
export function isHomeRoute(route: RouteDef, locale: string): boolean {
  const path = route.paths[locale]
  return route.kind === 'static' && path !== undefined && /^\/*$/.test(path)
}

/** The plain text of a text or textarea value, or of a richText value's document. */
export function fieldText(def: FieldDef | undefined, value: unknown): string | null {
  if (def?.kind === 'textarea' || def?.kind === 'text') return str(value)
  if (def?.kind !== 'richText') return null
  const doc = groupOf(value).doc as RichTextDoc | undefined
  if (typeof doc !== 'object' || doc === null || !Array.isArray(doc.content)) return null
  return str(richTextToPlainText(doc))
}

/**
 * The fallback description of an entry: the plain text of its first non-empty `textarea` or
 * `richText` field (in field definition order), summarized to 160 characters. `null` if none.
 */
export function entryDescription(
  collection: ResolvedCollection,
  fields: Record<string, unknown>,
): string | null {
  for (const [name, def] of Object.entries(collection.fields)) {
    if (def.kind !== 'textarea' && def.kind !== 'richText') continue
    const text = fieldText(def, fields[name])
    if (text !== null) return summarize(text)
  }
  return null
}

/** An entry's title: `seo.title`, else its title field. */
export function entryTitle(collection: ResolvedCollection, entry: EntryView): string | null {
  const field = collection.titleField
  return str(groupOf(entry.fields.seo).title) ?? (field === null ? null : str(entry.fields[field]))
}

/** An entry's share image: `seo.share_image`, else its first `image`/`images` field with one. */
export function entryImage(collection: ResolvedCollection, entry: EntryView): MediaRef | null {
  const shared = groupOf(entry.fields.seo).share_image
  if (isMediaRef(shared)) return shared
  for (const [name, def] of Object.entries(collection.fields)) {
    if (def.kind !== 'image' && def.kind !== 'images') continue
    const value = entry.fields[name]
    const first = def.kind === 'images' && Array.isArray(value) ? value[0] : value
    if (isMediaRef(first)) return first
  }
  return null
}

/**
 * The page's absolute canonical URL: the entry's `seo.canonical` (a path is made absolute),
 * else the route URL with `?page=N` kept for list pages after the first. `null` on status pages.
 */
export function canonicalUrl(ctx: RenderContext): string | null {
  const { route } = ctx
  if (ctx.status !== 200 || route.key === '') return null
  if (ctx.entry !== null) {
    const override = str(groupOf(ctx.entry.fields.seo).canonical)
    const url = override === null ? null : absolute(ctx, override)
    if (url !== null) return url
  }
  // A page shown through a locale fallback is canonical at the entry's own locale.
  if (ctx.entry !== null && ctx.entry.locale !== ctx.locale) {
    const own = ctx.alternates[ctx.entry.locale]
    return own === undefined ? null : ctx.config.site.origin + own
  }
  const path = ctx.url(route.key, ctx.params)
  const page = route.kind === 'list' && ctx.page > 1 ? `?page=${ctx.page}` : ''
  return `${ctx.config.site.origin}${path}${page}`
}

/** The page title through `site.title_template`, by default `%s · <site name>`. */
function withTemplate(ctx: RenderContext, title: string, name: string | null): string {
  const template = str(ctx.site?.fields.title_template)
  if (template?.includes('%s')) return template.replace('%s', () => title)
  return name === null ? title : `${title} · ${name}`
}

/**
 * Resolve each SEO value: `input`, then the entry's `seo` group, then the entry's fields, then
 * the site settings.
 */
export function resolveSeo(ctx: RenderContext, input: SeoInput = {}): ResolvedSeo {
  const collection = routeCollection(ctx)
  const { entry } = ctx
  const fromEntry = collection !== null && entry !== null
  const site = ctx.site?.fields ?? {}
  const seo = groupOf(entry?.fields.seo)
  const name = siteName(ctx)

  const pageTitle = str(input.title) ?? (fromEntry ? entryTitle(collection, entry) : null)
  let title: string | null
  if (isHomeRoute(ctx.route, ctx.locale)) title = name ?? pageTitle
  else title = pageTitle === null ? name : withTemplate(ctx, pageTitle, name)

  let image: MediaRef | null
  if (input.image !== undefined) image = isMediaRef(input.image) ? input.image : null
  else image = fromEntry ? entryImage(collection, entry) : null
  if (input.image === undefined && image === null && isMediaRef(site.share_image)) {
    image = site.share_image
  }

  return {
    title,
    pageTitle: pageTitle ?? name,
    description:
      str(input.description) ??
      str(seo.description) ??
      (fromEntry ? entryDescription(collection, entry.fields) : null) ??
      str(site.description),
    image,
    canonical: canonicalUrl(ctx),
    type: input.type ?? (ctx.route.kind === 'item' && entry !== null ? 'article' : 'website'),
    noindex: input.noindex ?? seo.noindex === true,
  }
}

const meta = (attr: 'name' | 'property', key: string, content: string | number | null) =>
  content === null || content === '' ? null : jsx('meta', { [attr]: key, content: String(content) })

const ogLocale = (locale: string) => locale.replace('-', '_')

/**
 * `[hreflang, path]` pairs for a page that exists at `paths` (locale → path): one per locale in
 * configured order, then `x-default` at the default locale's path when it has one. None below
 * 2 locales. Pages and sitemaps share this rule.
 */
export function hreflangPairs(
  locales: { default: string; available: string[] },
  paths: Record<string, string>,
): [string, string][] {
  const out: [string, string][] = []
  eachHreflang(
    locales,
    locales.available.map((l) => paths[l]),
    (i, path) => out.push([i < 0 ? 'x-default' : (locales.available[i] as string), path]),
  )
  return out
}

/**
 * The `hreflangPairs` rule over `values` in the order of `locales.available` (`undefined` where
 * the page has none): calls `fn` with each pair's locale index (`-1` for `x-default`) and value,
 * in order, building nothing. A sitemap writes thousands of URLs this way.
 */
export function eachHreflang<T>(
  locales: { default: string; available: string[] },
  values: readonly (T | undefined)[],
  fn: (index: number, value: T) => void,
): void {
  let present = 0
  for (const v of values) if (v !== undefined) present++
  if (present < 2) return
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    if (v !== undefined) fn(i, v)
  }
  const home = values[locales.available.indexOf(locales.default)]
  if (home !== undefined) fn(-1, home)
}

/**
 * `hreflang` links for the page's published, indexable locales and `x-default`; none below 2
 * locales, and none on a `noindex` page, which is not offered to search engines, and none past page 1 of a list.
 */
function hreflangLinks(ctx: RenderContext, noindex: boolean): Child[] {
  if (noindex || ctx.page > 1) return []
  return hreflangPairs(ctx.config.locales, ctx.alternates).map(([hreflang, path]) =>
    jsx('link', { rel: 'alternate', hreflang, href: ctx.config.site.origin + path }),
  )
}

/**
 * The `<head>` elements of a page: title, description, canonical URL, hreflang links, Open
 * Graph, Twitter card, robots and verification tags. Empty values are left out.
 */
export function seoHead(ctx: RenderContext, input: SeoInput = {}): Child {
  const v = resolveSeo(ctx, input)
  const imageUrl = v.image === null ? null : absolute(ctx, v.image.url)
  const verification = groupOf(ctx.site?.fields.verification)
  const others = ctx.config.locales.available.filter(
    (l) => l !== ctx.locale && ctx.alternates[l] !== undefined,
  )
  const nodes: Child[] = [
    v.title === null ? null : jsx('title', {}, v.title),
    meta('name', 'description', v.description),
    v.canonical === null ? null : jsx('link', { rel: 'canonical', href: v.canonical }),
    ...hreflangLinks(ctx, v.noindex),
    meta('property', 'og:type', v.type),
    meta('property', 'og:title', v.pageTitle),
    meta('property', 'og:description', v.description),
    meta('property', 'og:url', v.canonical),
    meta('property', 'og:image', imageUrl),
    meta('property', 'og:image:width', imageUrl === null ? null : (v.image?.width ?? null)),
    meta('property', 'og:image:height', imageUrl === null ? null : (v.image?.height ?? null)),
    meta('property', 'og:locale', ogLocale(ctx.locale)),
    ...others.map((l) => meta('property', 'og:locale:alternate', ogLocale(l))),
    meta('name', 'twitter:card', imageUrl === null ? 'summary' : 'summary_large_image'),
    v.noindex ? meta('name', 'robots', 'noindex') : null,
    meta('name', 'google-site-verification', str(verification.google)),
    meta('name', 'msvalidate.01', str(verification.bing)),
  ]
  return nodes.filter((n) => n !== null)
}
