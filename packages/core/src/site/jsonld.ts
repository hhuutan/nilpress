import { raw } from 'hono/html'
import { type Child, jsx } from 'hono/jsx'
import type { EntryView } from '../content/types'
import type { FieldDef } from '../fields/types'
import {
  absolute,
  canonicalUrl,
  entryImage,
  entryTitle,
  fieldText,
  groupOf,
  isHomeRoute,
  isMediaRef,
  routeCollection,
  siteName,
  str,
} from './seo'
import type { RenderContext } from './theme'

/**
 * `v` without empty values, recursively: `null`, blank strings, non-finite numbers, empty
 * arrays and objects with nothing but an `@type` are `undefined`.
 */
function prune(v: unknown): unknown {
  if (v === null || v === undefined) return undefined
  if (typeof v === 'string') return v.trim() === '' ? undefined : v
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v === 'boolean') return v
  if (Array.isArray(v)) {
    const items = v.map(prune).filter((x) => x !== undefined)
    return items.length === 0 ? undefined : items
  }
  if (typeof v !== 'object') return undefined
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    const p = prune(x)
    if (p !== undefined) out[k] = p
  }
  const keys = Object.keys(out)
  return keys.length === 0 || (keys.length === 1 && keys[0] === '@type') ? undefined : out
}

/**
 * A `<script type="application/ld+json">` of `value` with empty values left out, or nothing
 * when only its `@type` remains. `<` is escaped, so no value can close the script element.
 */
function script(value: Record<string, unknown>): Child {
  const body = prune(value)
  if (body === undefined) return null
  const json = JSON.stringify({ '@context': 'https://schema.org', ...(body as object) })
  return jsx('script', { type: 'application/ld+json' }, raw(json.replace(/</g, '\\u003c')))
}

/** The absolute URL of a `MediaRef`-shaped value, else `null`. */
const mediaUrl = (ctx: RenderContext, v: unknown) => (isMediaRef(v) ? absolute(ctx, v.url) : null)

/** The absolute home page URL in the render locale, or the site root without a home route. */
function homeUrl(ctx: RenderContext): string {
  const home = ctx.routes.find((r) => isHomeRoute(r, ctx.locale))
  return absolute(ctx, home === undefined ? '/' : ctx.url(home.key)) ?? ctx.config.site.origin
}

/** A schema.org value of field `def`: text as is, richText as plain text, images as URLs. */
function schemaValue(ctx: RenderContext, def: FieldDef | undefined, value: unknown): unknown {
  switch (def?.kind) {
    case 'text':
    case 'textarea':
    case 'richText':
      return fieldText(def, value)
    case 'slug':
    case 'select':
    case 'date':
    case 'datetime':
      return str(value)
    case 'number':
      return typeof value === 'number' ? value : null
    case 'boolean':
      return typeof value === 'boolean' ? value : null
    case 'image':
      return mediaUrl(ctx, value)
    case 'images':
      return Array.isArray(value) ? value.map((v) => mediaUrl(ctx, v)) : null
    default:
      return null
  }
}

/** The site as a schema.org `WebSite`, with a `SearchAction` when the theme has a search route. */
function website(ctx: RenderContext): Child {
  const search = ctx.routes.find((r) => r.kind === 'search' && r.paths[ctx.locale] !== undefined)
  const target = search === undefined ? null : absolute(ctx, ctx.url(search.key))
  return script({
    '@type': 'WebSite',
    name: siteName(ctx),
    url: homeUrl(ctx),
    potentialAction: target && {
      '@type': 'SearchAction',
      target: { '@type': 'EntryPoint', urlTemplate: `${target}?q={search_term_string}` },
      'query-input': 'required name=search_term_string',
    },
  })
}

/**
 * The organization of the site settings (`org`), typed by `org_type` (default
 * `Organization`). A `LocalBusiness` adds its address, coordinates and opening hours.
 */
function organization(ctx: RenderContext): Child {
  const site = ctx.site?.fields ?? {}
  const org = groupOf(site.org)
  const local = site.org_type === 'LocalBusiness'
  const sameAs =
    Array.isArray(org.same_as) && org.same_as.every((s) => typeof s === 'string')
      ? org.same_as
      : null
  const value: Record<string, unknown> = {
    '@type': local ? 'LocalBusiness' : 'Organization',
    name: str(org.name) ?? siteName(ctx),
    url: absolute(ctx, '/'),
    logo: mediaUrl(ctx, org.logo),
    email: str(org.email),
    telephone: str(org.phone),
    sameAs,
  }
  if (local) {
    const { lat, lng, opening_hours: hours } = org
    value.address = {
      '@type': 'PostalAddress',
      streetAddress: str(org.street),
      addressLocality: str(org.locality),
      addressRegion: str(org.region),
      postalCode: str(org.postal_code),
      addressCountry: str(org.country),
    }
    if (typeof lat === 'number' && typeof lng === 'number') {
      value.geo = { '@type': 'GeoCoordinates', latitude: lat, longitude: lng }
    }
    if (Array.isArray(hours)) {
      value.openingHoursSpecification = hours
        .filter((h) => typeof h === 'object' && h !== null && !Array.isArray(h))
        .map((h) => ({ '@type': 'OpeningHoursSpecification', ...h }))
    }
  }
  return script(value)
}

/** A `BreadcrumbList` of `items` in order; items without a name or a usable URL are skipped. */
function breadcrumbs(ctx: RenderContext, items: { name: string; url: string }[]): Child {
  const usable = items.flatMap((i) => {
    const name = str(i.name)
    const url = typeof i.url === 'string' ? absolute(ctx, i.url) : null
    return name === null || url === null ? [] : [{ name, url }]
  })
  return script({
    '@type': 'BreadcrumbList',
    itemListElement: usable.map((i, n) => ({
      '@type': 'ListItem',
      position: n + 1,
      name: i.name,
      item: i.url,
    })),
  })
}

/** `entry` of the current item route as an `Article`; its URL is the page's canonical URL. */
function article(ctx: RenderContext, entry: EntryView): Child {
  const collection = routeCollection(ctx)
  const image = collection === null ? null : entryImage(collection, entry)
  return script({
    '@type': 'Article',
    headline: collection === null ? null : entryTitle(collection, entry),
    datePublished: entry.publishedAt,
    dateModified: entry.updatedAt,
    image: image === null ? null : absolute(ctx, image.url),
    url: canonicalUrl(ctx),
  })
}

/**
 * `entry` of the current item route described by its collection's `schema` mapping
 * (schema.org property → field), plus `url` = the page's canonical URL. Nothing without one.
 */
function fromSchema(ctx: RenderContext, entry: EntryView): Child {
  const collection = routeCollection(ctx)
  const schema = collection?.schema
  if (collection === null || schema === null || schema === undefined) return null
  const value: Record<string, unknown> = { '@type': schema.type, url: canonicalUrl(ctx) }
  for (const [prop, field] of Object.entries(schema.map)) {
    const v = schemaValue(ctx, collection.fields[field], entry.fields[field])
    if (prune(v) !== undefined) value[prop] = v
  }
  return script(value)
}

/** JSON-LD helpers for themes, also available as `ctx.jsonLd`. */
export const jsonLd = { website, organization, breadcrumbs, article, fromSchema }
