import { type Context, Hono } from 'hono'
import type { NilpressAppEnv } from '../app'
import type { Principal } from '../auth/principal'
import type { MediaUsage } from '../content/repo-read'
import type { ResolvedCollection, ResolvedConfig } from '../content/resolve'
import { emptyDocument } from '../content/rows'
import type { EntryInput, EntryView, ListQuery, SummaryQuery, WriteOptions } from '../content/types'
import { MediaResolver, resolveViewMedia } from '../media/resolver'
import { type RouteDef, urlFor } from '../site/router'
import { checkAnonymousList } from './anonymous'
import { jsonBody } from './body'
import { type ApiCacheOptions, apiCache } from './cache'
import { ApiError } from './errors'
import { canEditCollection, requirePermission } from './permissions'

type Ctx = Context<NilpressAppEnv>
type Version = 'live' | 'draft'
type Where = NonNullable<ListQuery['where']>

const SINGLETON_ID = '_'
/** `locale=*` on a list: the admin list of every entry in any locale. */
const ALL_LOCALES = '*'
const WHERE_KEY = /^where\[(.+)\]$/
const DIGITS = /^\d+$/

const badRequest = (message: string) => new ApiError('bad_request', message)

const actorOf = (p: Principal): string | null => (p.kind === 'anonymous' ? null : p.id)

/** Read permission, or edit permission: editing implies reading. */
function requireRead(p: Principal, col: ResolvedCollection): void {
  if (col.access.read === 'public') return
  requirePermission(p, [col.access.read, col.access.update, col.access.publish])
}

function versionOf(c: Ctx, col: ResolvedCollection): Version {
  const version = c.req.query('version') ?? 'live'
  if (version !== 'live' && version !== 'draft') {
    throw badRequest(`Unknown version "${version}"`)
  }
  // Drafts are for editors (update or publish permission).
  if (version === 'draft') {
    requirePermission(c.get('principal'), [col.access.update, col.access.publish])
  }
  return version
}

function checkLocale(config: ResolvedConfig, locale: string): string {
  if (!config.locales.available.includes(locale)) throw badRequest(`Unknown locale "${locale}"`)
  return locale
}

function nonNegativeInt(c: Ctx, name: string): number | undefined {
  const raw = c.req.query(name)
  if (raw === undefined) return undefined
  if (!DIGITS.test(raw)) throw badRequest(`${name} must be a non-negative integer`)
  return Number(raw)
}

/** `where[field]=value` parameters, converted to the field's type. */
function whereOf(c: Ctx, col: ResolvedCollection): Where | undefined {
  const where: Where = {}
  for (const [key, values] of Object.entries(c.req.queries())) {
    const name = WHERE_KEY.exec(key)?.[1]
    if (name === undefined) continue
    if (values.length !== 1) throw badRequest(`Filter on "${name}" is given more than once`)
    where[name] = filterValue(col, name, values[0] as string)
  }
  return Object.keys(where).length > 0 ? where : undefined
}

function filterValue(col: ResolvedCollection, name: string, raw: string): Where[string] {
  if (raw === 'null') return null
  // Unknown fields stay strings; the repository rejects them.
  const kind = Object.hasOwn(col.fields, name) ? col.fields[name]?.kind : undefined
  if (kind === 'boolean') {
    if (raw === 'true') return true
    if (raw === 'false') return false
    throw badRequest(`Filter on "${name}" must be true, false or null`)
  }
  if (kind === 'number') {
    const n = Number(raw)
    if (raw.trim() === '' || !Number.isFinite(n)) {
      throw badRequest(`Filter on "${name}" must be a number or null`)
    }
    return n
  }
  return raw
}

/**
 * The page and filter params of both list modes: `where[…]`, `sort`, `limit`, `offset`, `q`,
 * `ids` (comma-separated; the list follows their order) and `count`. A list in one locale also
 * takes `after` (`list`); the admin list (`locale=*`) refuses it.
 */
type PageQuery = Omit<SummaryQuery, 'hasLocale' | 'status' | 'review' | 'missingLocale'>

function pageQuery(c: Ctx, col: ResolvedCollection): PageQuery {
  const query: PageQuery = {}
  const where = whereOf(c, col)
  if (where !== undefined) query.where = where
  const sort = c.req.query('sort')
  if (sort !== undefined) query.sort = sort
  const limit = nonNegativeInt(c, 'limit')
  if (limit !== undefined) query.limit = limit
  const offset = nonNegativeInt(c, 'offset')
  if (offset !== undefined) query.offset = offset
  const q = c.req.query('q')
  if (q?.includes('\u0000')) throw badRequest('q must not contain control characters')
  if (q !== undefined) query.q = q
  const ids = c.req.query('ids')
  if (ids !== undefined) query.ids = ids.split(',').filter((id) => id !== '')
  const count = c.req.query('count')
  if (count !== undefined) {
    if (count !== 'true' && count !== 'false') throw badRequest('count must be true or false')
    query.count = count === 'true'
  }
  return query
}

/** The root path of a locale's site: `/` for the default locale, else `/<locale>`. */
export function rootPath(config: ResolvedConfig, locale: string): string {
  if (locale === config.locales.default) return '/'
  return config.site.trailingSlash === 'always' ? `/${locale}/` : `/${locale}`
}

/** `{ expectedUpdatedAt }` when `value` is given; it must be a string. */
function writeOptions(value: unknown): WriteOptions {
  if (value === undefined) return {}
  if (typeof value !== 'string') throw badRequest('expectedUpdatedAt must be a string')
  return { expectedUpdatedAt: value }
}

async function entryInput(c: Ctx): Promise<EntryInput> {
  const body = await jsonBody(c)
  const input: EntryInput = writeOptions(body.expectedUpdatedAt)
  if (body.data !== undefined) input.data = body.data as NonNullable<EntryInput['data']>
  if (body.locales !== undefined) input.locales = body.locales as NonNullable<EntryInput['locales']>
  return input
}

function localeList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((l) => typeof l === 'string')) {
    throw badRequest('locales must be a non-empty array of locale codes')
  }
  return value
}

/**
 * Reader views as the API returns them: media resolved (`MediaRef`, `MediaFile`) and rich-text
 * image placeholders expanded, with the alt texts of `locale`. The media read with the views
 * (`media`) are used first; only ids they miss cost another query.
 */
function apiViews(
  c: Ctx,
  config: ResolvedConfig,
  col: ResolvedCollection,
  views: EntryView[],
  locale: string,
  media: MediaUsage,
): Promise<EntryView[]> {
  const resolver = new MediaResolver(c.env.DB, config, locale)
  resolver.seed(media.rows)
  return resolveViewMedia(col, views, resolver, 'expand')
}

/**
 * The REST routes for collections (`/collections/:c`) and singletons (`/singletons/:s`).
 * Mount under `/api/v1`; expects the `principal` and `repo` variables to be set. Anonymous
 * reads of public content go through the edge cache (`apiCache`). `table` is the site's route
 * table, for preview paths.
 */
export function contentRoutes(
  config: ResolvedConfig,
  cacheOpts: ApiCacheOptions,
  table: RouteDef[],
): Hono<NilpressAppEnv> {
  const routes = new Hono<NilpressAppEnv>()
  const cached = apiCache(config, cacheOpts)

  /** The collection named by the path, which must be of the expected kind. */
  const lookup = (name: string, singleton: boolean): ResolvedCollection => {
    const col = config.collections.get(name)
    if (col === undefined || col.singleton !== singleton) {
      throw new ApiError('not_found', `Unknown ${singleton ? 'singleton' : 'collection'} "${name}"`)
    }
    return col
  }

  const list = async (c: Ctx, col: ResolvedCollection) => {
    const principal = c.get('principal')
    requireRead(principal, col)
    if (c.req.query('locale') === ALL_LOCALES) return summaries(c, col)
    const anonymous = principal.kind === 'anonymous'
    const query: ListQuery = {
      locale: checkLocale(config, c.req.query('locale') ?? config.locales.default),
      version: versionOf(c, col),
      ...pageQuery(c, col),
      // Without the total, the entry past the page tells `hasNext`.
      peek: true,
    }
    const after = c.req.query('after')
    if (after !== undefined) query.after = after
    if (anonymous) {
      checkAnonymousList(col, query, config.locales.default)
      // Counting reads every match, so an anonymous list never does.
      query.count = false
      // In a language that falls back, a search page may end early, with next to go on from there.
      if (query.q !== undefined) query.search = 'cursor'
    }
    // One D1 call: the page, its total (signed in), its entries' rows and the media they use.
    const page = await c.get('repo').listWithMedia(col.name, query)
    const items = await apiViews(c, config, col, page.items, query.locale, page.media)
    if (anonymous) return c.json({ items, hasNext: page.hasNext, next: page.next })
    return c.json({ items, total: page.total, hasNext: page.hasNext, next: page.next })
  }

  /** The admin list (`locale=*`): summaries of every entry, draft overlaid on live. */
  const summaries = async (c: Ctx, col: ResolvedCollection) => {
    requirePermission(c.get('principal'), [col.access.update, col.access.publish])
    const version = c.req.query('version')
    if (version !== undefined && version !== 'draft') {
      throw badRequest('locale=* lists drafts: version must be "draft"')
    }
    if (c.req.query('after') !== undefined) {
      throw badRequest('after is not available with locale=*: page the admin list with offset')
    }
    const query: SummaryQuery = pageQuery(c, col)
    const hasLocale = c.req.query('hasLocale')
    if (hasLocale !== undefined) query.hasLocale = checkLocale(config, hasLocale)
    const status = c.req.query('status')
    if (status !== undefined) {
      if (status !== 'unpublished' && status !== 'published') {
        throw badRequest('status must be "unpublished" or "published"')
      }
      query.status = status
    }
    const missingLocale = c.req.query('missingLocale')
    if (missingLocale !== undefined) query.missingLocale = checkLocale(config, missingLocale)
    const review = c.req.query('review')
    if (review !== undefined) {
      if (review !== 'requested') throw badRequest('review must be "requested"')
      query.review = review
    }
    return c.json(await c.get('repo').listSummaries(col.name, query))
  }

  /** The preview path of an entry's draft and its live path, in `?locale=` (paths only). */
  const previewUrl = async (c: Ctx, col: ResolvedCollection, id: string) => {
    requirePermission(c.get('principal'), [col.access.update, col.access.publish])
    const locale = checkLocale(config, c.req.query('locale') ?? config.locales.default)
    const repo = c.get('repo')
    if (col.singleton) {
      // A singleton shows on the home page of its locale; it is live there with a live view.
      if (config.theme === undefined) return c.json({ path: null, livePath: null })
      const root = rootPath(config, locale)
      const live = await repo.getView(col.name, { id }, locale, 'live')
      return c.json({
        path: `${root}?preview=1`,
        livePath: live !== null && live.locale === locale ? root : null,
      })
    }
    const doc = await repo.getDocument(col.name, id)
    if (doc === null) throw new ApiError('not_found', 'Entry not found')
    const key = `${col.name}:item`
    const slugField = col.slugField
    const slug =
      slugField === null
        ? null
        : col.localizedFields.includes(slugField)
          ? doc.locales[locale]?.[slugField]
          : doc.data[slugField]
    const routed = config.theme !== undefined && table.some((r) => r.key === key)
    const path =
      routed && typeof slug === 'string' && slug !== ''
        ? `${urlFor(table, config, key, locale, { slug })}?preview=1`
        : null
    const row = await c.env.DB.prepare(
      'SELECT path FROM np_entry_paths WHERE collection = ? AND entry_id = ? AND locale = ?',
    )
      .bind(col.name, id, locale)
      .first<{ path: string }>()
    return c.json({ path, livePath: row?.path ?? null })
  }

  const item = async (c: Ctx, col: ResolvedCollection, id: string) => {
    const principal = c.get('principal')
    requireRead(principal, col)
    const locale = c.req.query('locale')
    const version = versionOf(c, col)
    const repo = c.get('repo')

    if (locale === undefined && canEditCollection(principal, col)) {
      const doc = await repo.getDocument(col.name, id)
      // A singleton exists before its first save: editors get it empty, to fill in.
      if (doc === null && col.singleton) return c.json(emptyDocument(col, id))
      if (doc === null) throw new ApiError('not_found', 'Entry not found')
      return c.json(doc)
    }
    const viewLocale = checkLocale(config, locale ?? config.locales.default)
    const { view, media } = await repo.getViewWithMedia(col.name, { id }, viewLocale, version)
    if (view === null) throw new ApiError('not_found', 'Entry not found')
    const [resolved] = await apiViews(c, config, col, [view], viewLocale, media)
    return c.json(resolved)
  }

  const update = async (c: Ctx, col: ResolvedCollection, id: string) => {
    const principal = c.get('principal')
    requirePermission(principal, col.access.update)
    const input = await entryInput(c)
    return c.json(await c.get('repo').update(col.name, id, input, actorOf(principal)))
  }

  const publish = async (c: Ctx, col: ResolvedCollection, id: string) => {
    const principal = c.get('principal')
    requirePermission(principal, col.access.publish)
    const body = await jsonBody(c)
    const locales = body.locales === 'all' ? 'all' : localeList(body.locales)
    const opts = writeOptions(body.expectedUpdatedAt)
    return c.json(await c.get('repo').publish(col.name, id, locales, actorOf(principal), opts))
  }

  const unpublish = async (c: Ctx, col: ResolvedCollection, id: string) => {
    const principal = c.get('principal')
    requirePermission(principal, col.access.publish)
    const body = await jsonBody(c)
    const locales = body.locales === 'all' ? 'all' : localeList(body.locales)
    const opts = writeOptions(body.expectedUpdatedAt)
    return c.json(await c.get('repo').unpublish(col.name, id, locales, actorOf(principal), opts))
  }

  const discardDraft = async (c: Ctx, col: ResolvedCollection, id: string) => {
    const principal = c.get('principal')
    requirePermission(principal, col.access.update)
    const opts = writeOptions((await jsonBody(c)).expectedUpdatedAt)
    return c.json(await c.get('repo').discardDraft(col.name, id, actorOf(principal), opts))
  }

  const review = async (c: Ctx, col: ResolvedCollection, id: string) => {
    const principal = c.get('principal')
    requirePermission(principal, col.access.update)
    return c.json(await c.get('repo').requestReview(col.name, id, actorOf(principal)))
  }

  const collection = (c: Ctx) => lookup(c.req.param('c') ?? '', false)
  const singleton = (c: Ctx) => lookup(c.req.param('s') ?? '', true)
  const id = (c: Ctx) => c.req.param('id') ?? ''

  routes.get('/collections/:c', cached('list'), (c) => list(c, collection(c)))
  routes.post('/collections/:c', async (c) => {
    const col = collection(c)
    const principal = c.get('principal')
    requirePermission(principal, col.access.create)
    const input = await entryInput(c)
    return c.json(await c.get('repo').create(col.name, input, actorOf(principal)), 201)
  })
  routes.get('/collections/:c/counts', async (c) => {
    const col = collection(c)
    requirePermission(c.get('principal'), [col.access.update, col.access.publish])
    return c.json(await c.get('repo').counts(col.name))
  })
  routes.get('/collections/:c/:id', cached('item'), (c) => item(c, collection(c), id(c)))
  routes.patch('/collections/:c/:id', (c) => update(c, collection(c), id(c)))
  routes.delete('/collections/:c/:id', async (c) => {
    const col = collection(c)
    const principal = c.get('principal')
    requirePermission(principal, col.access.delete)
    const opts = writeOptions(c.req.query('expectedUpdatedAt'))
    await c.get('repo').delete(col.name, id(c), actorOf(principal), opts)
    return c.body(null, 204)
  })
  routes.post('/collections/:c/:id/publish', (c) => publish(c, collection(c), id(c)))
  routes.post('/collections/:c/:id/unpublish', (c) => unpublish(c, collection(c), id(c)))
  routes.post('/collections/:c/:id/review', (c) => review(c, collection(c), id(c)))
  routes.post('/collections/:c/:id/discard-draft', (c) => discardDraft(c, collection(c), id(c)))
  routes.get('/collections/:c/:id/preview-url', (c) => previewUrl(c, collection(c), id(c)))

  routes.get('/singletons/:s', cached('singleton'), (c) => item(c, singleton(c), SINGLETON_ID))
  routes.patch('/singletons/:s', (c) => update(c, singleton(c), SINGLETON_ID))
  routes.post('/singletons/:s/publish', (c) => publish(c, singleton(c), SINGLETON_ID))
  routes.post('/singletons/:s/unpublish', (c) => unpublish(c, singleton(c), SINGLETON_ID))
  routes.post('/singletons/:s/review', (c) => review(c, singleton(c), SINGLETON_ID))
  routes.post('/singletons/:s/discard-draft', (c) => discardDraft(c, singleton(c), SINGLETON_ID))
  routes.get('/singletons/:s/preview-url', (c) => previewUrl(c, singleton(c), SINGLETON_ID))

  return routes
}
