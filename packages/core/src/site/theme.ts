import { raw } from 'hono/html'
import { type Child, jsx } from 'hono/jsx'
import type { RoutePath } from '../content/define'
import { ConfigError, type ResolvedConfig } from '../content/resolve'
import { isGeneratedRichText } from '../content/rows'
import type { EntryView } from '../content/types'
import { expandMediaInHtml, sources } from '../media/html'
import { jsonLd } from './jsonld'
import type { DataLoader, LoaderListQuery } from './loader'
import { type RouteDef, type RouteMatch, type ThemeRouteInput, urlFor } from './router'
import { type SeoInput, seoHead } from './seo'
import { cssVars, type ThemeOption } from './theme-options'

/**
 * An image as themes receive it, resolved from the media table: the largest variant's URL and
 * size, the alt text in the render locale, and every variant.
 */
export interface MediaRef {
  url: string
  width: number
  height: number
  alt?: string | null
  variants?: { width: number; url: string }[]
}

export interface ImgOptions {
  sizes?: string
  /** Above-the-fold image: loaded eagerly with high priority and preloaded from `<head>`. */
  priority?: boolean
  alt?: string
}

/** Elements that views add to `<head>`; the layout outputs them with `render()`. */
export class HeadState {
  private readonly nodes: Child[] = []

  add(node: Child): void {
    this.nodes.push(node)
  }

  render(): Child {
    return this.nodes
  }
}

export interface RenderContext {
  locale: string
  route: RouteDef
  /** The route table, e.g. to find the search route. */
  routes: readonly RouteDef[]
  params: { slug?: string }
  page: number
  query: { q?: string }
  preview: boolean
  config: ResolvedConfig
  /** The `site` settings singleton in the render locale, set by `renderRoute`. */
  site: EntryView | null
  /**
   * The theme's options with defaults applied (shared options from the render locale, else the
   * default locale; localized ones from the render locale only). `{}` without declared options.
   */
  options: Record<string, unknown>
  /** `<style>:root{--k:v}</style>` for colours, numbers with a unit and plain keywords only. */
  cssVars: typeof cssVars
  /** The entry of an item route, set by `renderRoute`; `null` on other routes. */
  entry: EntryView | null
  /** The status of the page being rendered; status pages get no canonical URL or hreflang. */
  status: 200 | 404 | 410
  /**
   * locale → path of this page in each locale it is published in, set by `renderRoute`: the
   * entry's published locales on item routes (without those whose `seo.noindex` is set, as in
   * sitemaps), every locale on other routes, none on status pages. hreflang links come from it.
   */
  alternates: Record<string, string>
  /** The theme string `key` in the render locale, then the default locale, then `key` itself. */
  t(key: string): string
  /** The path of route `key` (in the render locale unless `locale` is given). */
  url(key: string, params?: { slug?: string }, locale?: string): string
  img(media: MediaRef, opts?: ImgOptions): Child
  /**
   * The HTML of a richText field value read through the loader (generated from its document and
   * sanitized on save), its image placeholders expanded from the loader's media. Any other
   * value, including a copy of one, renders nothing.
   */
  richText(value: unknown): Child
  head: HeadState
  /**
   * Merge `input` into the page's SEO values and return the `<head>` elements built from them.
   * A value set first wins: views call `ctx.seo({...})` to override, and the layout, which
   * renders after the view, calls `ctx.seo()` inside `<head>`.
   */
  seo(input?: SeoInput): Child
  /** JSON-LD `<script>` builders. */
  jsonLd: typeof jsonLd
  /**
   * What a theme needs to render form `name`: the action URL, the honeypot field name (render
   * it hidden and empty), the Turnstile site key (only when the form uses Turnstile and both
   * Turnstile keys are set), and for a form with attachments fields the forms script (load it
   * with `defer`) and each field's limits. Throws on an unknown form.
   */
  form(name: string): FormRenderInfo
  /**
   * The URL of a theme asset (`theme/assets/<path>`, or the active theme package's `assets/`):
   * looks up `<theme name>/<path>`, then `local/<path>` in the build's asset manifest and returns
   * `/assets/<hashed key>`. Without a manifest (tests, core-only apps) it returns the unhashed
   * `/assets/<theme name>/<path>`; with one, an unknown path throws.
   */
  asset(path: string): string
}

export interface FormRenderInfo {
  action: string
  honeypot: '_hp'
  turnstileSiteKey: string | null
  /**
   * The URL of the forms script when the form has attachments fields, else null. It sends the
   * chosen files of a `form[data-nilpress-form]` as ticketed uploads; a post without files
   * goes as the browser sends it (text fields only: post such forms urlencoded).
   */
  script: string | null
  /** The attachments fields: the file input `name`, and its limits for the `accept` attribute. */
  attachments: { field: string; max: number; maxBytes: number; accept: string[] }[]
}

/** The manifest key of the forms script the build writes (`nilpress/forms.<hash>.js`). */
export const FORMS_SCRIPT_ASSET = 'nilpress/forms.js'

export type ThemeData = Record<string, unknown>
type Component<P> = (props: P) => unknown

export interface ThemeRoute {
  /** Required for static routes and `search`; collection routes use the collection's routes. */
  path?: RoutePath
  /** Defaults to `search` for the `search` key and `static` otherwise. */
  kind?: 'static' | 'search'
  /** List routes: entries per page, 1 to 100 (default 20). */
  perPage?: number
  /**
   * List routes: `true` counts every entry, for `data.total` and `data.pageCount` (default
   * `false`: both are `null`, and `data.hasNext` alone tells whether a next page exists).
   */
  count?: boolean
  /** Static routes: `false` leaves the page out of the pages sitemap (default `true`). */
  sitemap?: boolean
  load?: (q: DataLoader, ctx: RenderContext) => Promise<ThemeData>
  view: Component<{ ctx: RenderContext; data: ThemeData }>
}

export interface ThemeDef {
  /**
   * The theme's name (`^[a-z][a-z0-9-]{0,40}$`, default `local`): its assets are served at
   * `/assets/<name>/…`.
   */
  name?: string
  /** Editable options; Nilpress adds a `theme` singleton for them. */
  options?: Record<string, ThemeOption>
  layout: Component<{ ctx: RenderContext; children: unknown }>
  /** Keys: static route keys, `<collection>:list`, `<collection>:item` and `search`. */
  routes: Record<string, ThemeRoute>
  notFound: Component<{ ctx: RenderContext }>
  /** The 410 page; defaults to `notFound`. */
  gone?: Component<{ ctx: RenderContext }>
  /** locale → key → text */
  strings?: Record<string, Record<string, string>>
  feed?: { collection: string; path?: string; limit?: number }
}

export interface Theme extends ThemeDef {
  name: string
  gone: Component<{ ctx: RenderContext }>
  strings: Record<string, Record<string, string>>
}

const THEME_NAME = /^[a-z][a-z0-9-]{0,40}$/

export const DEFAULT_PER_PAGE = 20
const MAX_PER_PAGE = 100

/**
 * The highest numbered page a theme list route shows on Workers Free, in a list of the entries
 * that have a row in its locale: the default locale's list, or any locale's list of a collection
 * that does not fall back to the default locale. A page past it answers 404 without reading the
 * list, and the page at it has no next page. Such a list selects its page through an index of
 * its sort, so a skipped entry costs about one row.
 *
 * Review note (2026-12-05): set by the rule `max(1, 2 + floor((500 - P2) / (listPageSize × s)))`,
 * the deepest page whose rows stay within page.list's `rowsReadMax` of 500: from page 2, the
 * first page that skips entries, each page further reads s rows for each of the `listPageSize`
 * entries it skips more. Measured at 10,000 entries on local D1 (the same at 1,000), with the
 * page read through an index of its sort column and the id: P2 = 148 rows for page 2 at
 * `listPageSize` (36) entries, and s = 1 row read per skipped entry. 2 + floor(352 / 36) = 11;
 * page 11 reads 472 rows. The rule assumes k = 1: a theme list selects its page in one
 * statement (its entries' locale rows and media come with it), as measured. A list that
 * selected its page in k statements would skip the entries k times, and the cap would shrink.
 */
export const FREE_LIST_MAX_PAGE = 11

/**
 * The highest numbered page a theme list route shows on Workers Free in a locale other than the
 * default one, for a collection with `fallback: 'default'`. Such a list shows every entry, in
 * the locale or in the default one, and for each entry it skips checks for a row in either:
 * about three rows a skipped entry instead of one, so its cap is lower.
 *
 * Review note (2026-12-05): set by the rule of `FREE_LIST_MAX_PAGE`,
 * `max(1, 2 + floor((500 - P2) / (listPageSize × s)))`, from a measurement at 10,000 entries on
 * local D1 of a `vi` list of 36 entries a page falling back to `en`: pages 1 to 4 read 150, 295,
 * 403 and 511 rows, so P2 = 295 and s = 3 rows read per skipped entry (pages 2 to 4), with k = 1
 * as there. 2 + floor(205 / 108) = 3. Page 2 reads 37 rows more than page 1 and its skipped
 * entries, which is why the rule starts from page 2: from page 1, it would allow page 4.
 */
export const FREE_FALLBACK_LIST_MAX_PAGE = 3

/** The items a list route shows per page: its `perPage`, or the default within the platform's limit. */
export const perPageOf = (route: { perPage?: number | undefined }, listPageSize: number): number =>
  route.perPage ?? Math.min(DEFAULT_PER_PAGE, listPageSize)

/**
 * How a list route reads its pages: entries per page, whether it counts every entry, and its
 * highest numbered page (`null` for no cap): `maxPage` in the default locale, `fallbackMaxPage`
 * in the other locales (`maxPageIn`). On Workers Free they are `FREE_LIST_MAX_PAGE`, and
 * `FREE_FALLBACK_LIST_MAX_PAGE` in the other locales of a collection that falls back to the
 * default locale.
 */
export interface ListRoute {
  perPage: number
  count: boolean
  maxPage: number | null
  fallbackMaxPage: number | null
}

/**
 * `fallback`: the route's collection shows an entry in the default locale where it has no row in
 * the requested one (`fallback: 'default'`, with localized fields).
 */
export const listRouteOf = (
  route: ThemeRoute,
  listPageSize: number,
  platform: 'free' | 'paid',
  fallback: boolean,
): ListRoute => {
  const free = platform === 'free'
  return {
    perPage: perPageOf(route, listPageSize),
    count: route.count === true,
    maxPage: free ? FREE_LIST_MAX_PAGE : null,
    fallbackMaxPage: !free ? null : fallback ? FREE_FALLBACK_LIST_MAX_PAGE : FREE_LIST_MAX_PAGE,
  }
}

/** The highest numbered page of `list` in `locale` (`null` for no cap). */
export const maxPageIn = (list: ListRoute, locale: string, defaultLocale: string): number | null =>
  locale === defaultLocale ? list.maxPage : list.fallbackMaxPage

/** Whether `page` is past `maxPage` (never when it is `null`). */
export const pastMaxPage = (maxPage: number | null, page: number): boolean =>
  maxPage !== null && page > maxPage

/** The loader query of page `page` (from 1) of a list route, in `locale`. */
export function listPageQuery(list: ListRoute, locale: string, page: number): LoaderListQuery {
  const query = { locale, limit: list.perPage, offset: (page - 1) * list.perPage }
  return list.count ? query : { ...query, count: false }
}

/** `<collection>:list` and `<collection>:item` keys bind to the collection's routes. */
const isCollectionKey = (key: string) => /:(?:list|item)$/.test(key)

export function defineTheme(def: ThemeDef): Theme {
  const problems: string[] = []
  if (def.name !== undefined && !THEME_NAME.test(def.name)) {
    problems.push(`Theme name "${def.name}" must match ${THEME_NAME.source}`)
  }
  for (const [key, route] of Object.entries(def.routes)) {
    const { perPage, sitemap, count } = route
    if (sitemap !== undefined && typeof sitemap !== 'boolean') {
      problems.push(`Theme route "${key}": sitemap must be a boolean`)
    }
    if (count !== undefined && typeof count !== 'boolean') {
      problems.push(`Theme route "${key}": count must be a boolean`)
    }
    if (
      perPage !== undefined &&
      (!Number.isInteger(perPage) || perPage < 1 || perPage > MAX_PER_PAGE)
    ) {
      problems.push(`Theme route "${key}": perPage must be an integer from 1 to ${MAX_PER_PAGE}`)
    }
    if (!isCollectionKey(key) && route.path === undefined) {
      problems.push(`Theme route "${key}" needs a path`)
    }
  }
  if (problems.length > 0) throw new ConfigError(problems)
  return {
    ...def,
    name: def.name ?? 'local',
    gone: def.gone ?? def.notFound,
    strings: def.strings ?? {},
  }
}

/** The theme's static and search routes, as `buildRouteTable` takes them. */
export function themeRouteData(theme: Theme): ThemeRouteInput[] {
  const out: ThemeRouteInput[] = []
  for (const [key, route] of Object.entries(theme.routes)) {
    if (isCollectionKey(key) || route.path === undefined) continue
    const kind = route.kind ?? (key === 'search' ? 'search' : 'static')
    out.push({
      key,
      kind,
      path: route.path,
      ...(route.sitemap === false ? { sitemap: false as const } : {}),
    })
  }
  return out
}

/**
 * Check that the theme and the collections' routes agree: every collection list and item route
 * needs a `<collection>:list` / `<collection>:item` theme route to render it, and every such
 * theme key needs a collection that declares that route.
 */
export function checkThemeRoutes(config: ResolvedConfig, theme: Theme): void {
  const problems: string[] = []
  for (const [name, col] of config.collections) {
    for (const kind of ['list', 'item'] as const) {
      if (col.routes[kind] !== undefined && theme.routes[`${name}:${kind}`] === undefined) {
        problems.push(
          `Collection "${name}" has a ${kind} route but the theme has no "${name}:${kind}" route`,
        )
      }
    }
  }
  for (const key of Object.keys(theme.routes)) {
    const m = /^(.+):(list|item)$/.exec(key)
    if (m === null) continue
    const kind = m[2] as 'list' | 'item'
    if (config.collections.get(m[1] as string)?.routes[kind] === undefined) {
      problems.push(`Theme route "${key}" has no collection "${m[1]}" with a ${kind} route`)
    }
  }
  if (problems.length > 0) throw new ConfigError(problems)
}

export function createRenderContext(input: {
  config: ResolvedConfig
  table: RouteDef[]
  theme: Theme
  match: RouteMatch
  page?: number
  query?: { q?: string }
  preview?: boolean
  /** The images the page's loader resolved (`DataLoader.media`), for rich-text placeholders. */
  media: ReadonlyMap<string, MediaRef>
  /** The Turnstile site key when both Turnstile keys are set, else null (the default). */
  turnstileSiteKey?: string | null
  /** The build's asset manifest (`<theme name>/<path>` → hashed key), for `ctx.asset`. */
  assetManifest?: Record<string, string> | undefined
}): RenderContext {
  const { config, table, theme, match } = input
  const head = new HeadState()
  const strings = theme.strings
  const seoState: SeoInput = {}
  const ctx: RenderContext = {
    locale: match.locale,
    route: match.route,
    routes: table,
    params: match.params,
    page: input.page ?? 1,
    query: input.query ?? {},
    preview: input.preview ?? false,
    config,
    site: null,
    options: {},
    cssVars,
    entry: null,
    status: 200,
    alternates: {},
    head,
    t: (key) =>
      strings[match.locale]?.[key] ??
      strings[config.locales.default]?.[key] ??
      Object.values(strings)[0]?.[key] ??
      key,
    url: (key, params, locale) => urlFor(table, config, key, locale ?? match.locale, params),
    img(media, opts = {}) {
      const { srcset, sizes } = sources(media, opts.sizes)
      if (opts.priority) {
        head.add(
          jsx('link', {
            rel: 'preload',
            as: 'image',
            href: media.url,
            imagesrcset: srcset,
            imagesizes: sizes,
          }),
        )
      }
      return jsx('img', {
        src: media.url,
        width: media.width,
        height: media.height,
        alt: opts.alt ?? media.alt ?? '',
        srcset,
        sizes,
        loading: opts.priority ? undefined : 'lazy',
        fetchpriority: opts.priority ? 'high' : undefined,
      })
    },
    richText: (value) =>
      isGeneratedRichText(value) ? raw(expandMediaInHtml(value.html, input.media)) : '',
    seo(input = {}) {
      for (const [key, value] of Object.entries(input) as [keyof SeoInput, unknown][]) {
        if (value !== undefined && !Object.hasOwn(seoState, key)) {
          Object.assign(seoState, { [key]: value })
        }
      }
      return seoHead(ctx, seoState)
    },
    jsonLd,
    asset(path) {
      const manifest = input.assetManifest
      if (manifest === undefined) return `/assets/${theme.name}/${path}`
      const key = manifest[`${theme.name}/${path}`] ?? manifest[`local/${path}`]
      if (key === undefined) throw new Error(`Unknown asset "${path}"`)
      return `/assets/${key}`
    },
    form(name) {
      const form = config.forms.get(name)
      if (form === undefined) throw new Error(`Unknown form "${name}"`)
      const attachments = Object.entries(form.fields).flatMap(([field, f]) =>
        f.kind === 'attachments'
          ? [{ field, max: f.max, maxBytes: f.maxBytes, accept: [...f.accept] }]
          : [],
      )
      const manifest = input.assetManifest
      const script =
        attachments.length === 0
          ? null
          : manifest === undefined
            ? `/assets/${FORMS_SCRIPT_ASSET}`
            : manifest[FORMS_SCRIPT_ASSET] === undefined
              ? null
              : `/assets/${manifest[FORMS_SCRIPT_ASSET]}`
      return {
        action: `/forms/${name}`,
        honeypot: '_hp',
        turnstileSiteKey: form.turnstile ? (input.turnstileSiteKey ?? null) : null,
        script,
        attachments,
      }
    },
  }
  return ctx
}
