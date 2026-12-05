import { ContentRepo } from '../content/repo'
import type { ResolvedCollection, ResolvedConfig } from '../content/resolve'
import { decodeField, type Row } from '../content/rows'
import { RepoError } from '../content/types'
import type { FieldDef } from '../fields/types'
import { ident } from '../util/ident'
import { type RouteDef, urlFor } from './router'

/** The indexed path of one live locale. */
export interface LivePath {
  path: string
  noindex: number
  updatedAt: string
}

/** The site paths one sync changed. */
export interface PathChanges {
  added: string[]
  updated: string[]
  removed: string[]
}

/** A row of `np_entry_paths` for one entry, as `readStatement` reads it. */
export interface PathRow {
  locale: string
  path: string
  updated_at: string | null
}

/** The path each live locale of an entry should have, keyed by locale. */
export type EntryPaths = Map<string, LivePath>

/** How many times one sync applies live content that changed while it ran. */
const MAX_PASSES = 3

function sameLive(a: Map<string, LivePath>, b: Map<string, LivePath>): boolean {
  if (a.size !== b.size) return false
  for (const [locale, x] of a) {
    const y = b.get(locale)
    if (y === undefined || y.path !== x.path || y.noindex !== x.noindex) return false
    if (y.updatedAt !== x.updatedAt) return false
  }
  return true
}

/** The paths that differ between the index rows `before` and the live paths `after`. */
function changesBetween(before: PathRow[], after: Map<string, LivePath>): PathChanges {
  const was = new Map(before.map((r) => [r.path, r.updated_at]))
  const now = new Map([...after.values()].map((p) => [p.path, p.updatedAt]))
  const added: string[] = []
  const updated: string[] = []
  for (const [path, updatedAt] of now) {
    if (!was.has(path)) added.push(path)
    else if (was.get(path) !== updatedAt) updated.push(path)
  }
  const removed = [...was.keys()].filter((path) => !now.has(path))
  return { added: added.sort(), updated: updated.sort(), removed: removed.sort() }
}

/**
 * The slug field of a collection whose paths are indexed (it has a slug field and an item
 * route), else `null`.
 */
export function indexedSlugField(
  config: ResolvedConfig,
  routes: RouteDef[],
  collection: string,
): string | null {
  const col = config.collections.get(collection)
  const key = `${collection}:item`
  if (col === undefined || col.slugField === null) return null
  return routes.some((r) => r.key === key) ? col.slugField : null
}

/**
 * One path of `listAlternateRows`, with its entry's indexable path in each available locale:
 * `alt_<i>` for `locales.available[i]` (its own locale included), `null` where it has none.
 */
export interface AlternateRow {
  path: string
  updated_at: string | null
  [alt: `alt_${number}`]: string | null
}

/**
 * The published URL of every entry with an item route, per locale (`np_entry_paths`). Sync
 * keeps it current after content changes and writes the redirects a changed or removed
 * path needs, so the public site never has to scan content to answer for a URL.
 */
export class PathIndex {
  private readonly db: D1Database
  private readonly config: ResolvedConfig
  private readonly routes: RouteDef[]
  private readonly now: () => string
  private views: ContentRepo | undefined

  constructor(db: D1Database, config: ResolvedConfig, routes: RouteDef[], now: () => string) {
    this.db = db
    this.config = config
    this.routes = routes
    this.now = now
  }

  /** The repository `sync` reads live views from, made on first use. */
  private get repo(): ContentRepo {
    this.views ??= new ContentRepo(this.db, this.config, { now: this.now })
    return this.views
  }

  /** Whether the entries of `collection` have indexed paths (a slug field and an item route). */
  indexes(collection: string): boolean {
    return this.indexedSlug(collection) !== null
  }

  /** The statement that reads the index rows of an entry (`PathRow`s), for a write's read batch. */
  readStatement(collection: string, id: string): D1PreparedStatement {
    return this.db
      .prepare(
        'SELECT locale, path, updated_at FROM np_entry_paths WHERE collection = ? AND entry_id = ?',
      )
      .bind(collection, id)
  }

  /**
   * The path each live locale of an entry should have, from its live main row and live locale
   * rows (as stored, or as a write is about to store them): what `sync` computes from views.
   * None without a main row, or for a collection without indexed paths.
   */
  entryPaths(collection: string, main: Row | null, locales: Record<string, Row>): EntryPaths {
    const paths: EntryPaths = new Map()
    const slugField = this.indexedSlug(collection)
    const col = this.config.collections.get(collection)
    if (slugField === null || col === undefined || main === null) return paths
    const localized = col.localizedFields.length > 0
    const seo = Object.hasOwn(col.fields, 'seo') ? (col.fields.seo as FieldDef) : null
    for (const locale of this.config.locales.available) {
      const row = locales[locale]
      // A locale counts only when it is published itself (no fallback).
      if (localized && row === undefined) continue
      const rowOf = (field: string) => (col.localizedFields.includes(field) ? (row ?? {}) : main)
      const slug = decodeField(slugField, col.fields[slugField] as FieldDef, rowOf(slugField))
      if (typeof slug !== 'string' || slug === '') continue
      const seoValue = (seo === null ? null : decodeField('seo', seo, rowOf('seo'))) as {
        noindex?: unknown
      } | null
      paths.set(locale, {
        path: urlFor(this.routes, this.config, `${collection}:item`, locale, { slug }),
        noindex: seoValue?.noindex === true ? 1 : 0,
        updatedAt: String(main.updated_at ?? ''),
      })
    }
    return paths
  }

  /**
   * The statements that bring the index rows and redirects of an entry from `before` (its rows
   * as `readStatement` read them) in line with `after`, as `sync` would, and the site paths
   * that change. A write that changes live content runs them in its own batch, so the index
   * changes exactly when the content does.
   */
  syncStatements(
    collection: string,
    id: string,
    before: PathRow[],
    after: EntryPaths,
  ): { statements: D1PreparedStatement[]; changes: PathChanges } {
    const indexed = new Map(before.map((r) => [r.locale, r.path]))
    return {
      statements: this.statements(collection, id, indexed, after, this.now()),
      changes: changesBetween(before, after),
    }
  }

  /**
   * Recompute the live item path of each locale of an entry and apply the difference in one
   * batch: a moved path gets a 301 from the old path (earlier redirects to the old path are
   * pointed at the new one, so there are no chains), a locale gone offline gets a 410, and a
   * path that is live again loses its redirect. A locale counts only when it is published
   * itself: a page shown through the default-locale fallback is not indexed.
   *
   * Two syncs of one entry can overlap, and the one that read older content may commit last.
   * So after committing, sync reads the live content again and, if it changed meanwhile,
   * applies it once more (a few passes at most); the sync that commits last converges.
   *
   * Returns the site paths that changed, from the index before the first pass to the content
   * of the last: `added` is newly live, `removed` is gone or moved away, and `updated` is
   * still live at the same path with newer content.
   */
  async sync(collection: string, id: string): Promise<PathChanges> {
    const slugField = this.indexedSlug(collection)
    if (slugField === null) return { added: [], updated: [], removed: [] }

    let live = await this.livePaths(collection, id, slugField)
    let initial: PathRow[] | undefined
    for (let pass = 1; ; pass++) {
      const indexed = await this.apply(collection, id, live)
      initial ??= indexed
      const current = await this.livePaths(collection, id, slugField)
      if (sameLive(live, current) || pass === MAX_PASSES) return changesBetween(initial, live)
      live = current
    }
  }

  /**
   * Bring the index rows and redirects of the next entries after `cursor` (by id, live entries
   * only, at most `limit`, default `limits.maintenanceBatch`) in line with their live content,
   * with the same result as calling `sync` for each in id order. Two D1 calls: one read batch
   * (the page of live rows, their locale rows and their index rows) and one write batch.
   * Returns the last id processed as `cursor`, `null` once the collection is done. A
   * collection without indexed paths → `bad_request`.
   */
  async reconcileBatch(
    collection: string,
    cursor: string | null,
    opts: { limit?: number } = {},
  ): Promise<{ processed: number; cursor: string | null }> {
    const slugField = this.indexedSlug(collection)
    if (slugField === null) {
      throw new RepoError('bad_request', `"${collection}" has no item route`)
    }
    const limit = opts.limit ?? this.config.limits.maintenanceBatch
    const col = this.config.collections.get(collection) as ResolvedCollection
    const t = col.tables
    // Only the columns a path needs: the slug and, when the collection has one, the SEO group.
    const fields = [slugField, ...(Object.hasOwn(col.fields, 'seo') ? ['seo'] : [])]
    const columns = (localized: boolean) =>
      fields
        .filter((f) => col.localizedFields.includes(f) === localized)
        .map((f) => `, ${ident(f)}`)
        .join('')
    const page = `SELECT id FROM ${t.main} WHERE id > ? ORDER BY id LIMIT ?`
    const params = [cursor ?? '', limit]
    const [mains, locales, indexed] = await this.db.batch<Row>([
      this.db
        .prepare(
          `SELECT id, updated_at${columns(false)} FROM ${t.main} WHERE id > ? ORDER BY id LIMIT ?`,
        )
        .bind(...params),
      this.db
        .prepare(
          `SELECT entry_id, locale${columns(true)} FROM ${t.locales} WHERE entry_id IN (${page})`,
        )
        .bind(...params),
      this.db
        .prepare(
          'SELECT entry_id, locale, path FROM np_entry_paths WHERE collection = ? ' +
            `AND entry_id IN (${page})`,
        )
        .bind(collection, ...params),
    ])
    const ids = (mains?.results ?? []).map((r) => String(r.id))
    if (ids.length === 0) return { processed: 0, cursor: null }
    const localeRows = new Map<string, Record<string, Row>>(ids.map((id) => [id, {}]))
    for (const r of locales?.results ?? []) {
      const rows = localeRows.get(String(r.entry_id))
      if (rows !== undefined) rows[String(r.locale)] = r
    }

    // The index rows of the batch as each sync in turn would read them: a path an entry takes
    // is deleted from any other entry's row first.
    const rows = new Map<string, Map<string, string>>(ids.map((id) => [id, new Map()]))
    const owners = new Map<string, { id: string; locale: string }>()
    for (const r of indexed?.results ?? []) {
      const [entry, locale, path] = [String(r.entry_id), String(r.locale), String(r.path)]
      rows.get(entry)?.set(locale, path)
      owners.set(path, { id: entry, locale })
    }

    const now = this.now()
    const stmts: D1PreparedStatement[] = []
    for (const main of mains?.results ?? []) {
      const id = String(main.id)
      const before = rows.get(id) as Map<string, string>
      const next = this.entryPaths(collection, main, localeRows.get(id) ?? {})
      stmts.push(...this.statements(collection, id, before, next, now))
      for (const path of before.values()) owners.delete(path)
      before.clear()
      for (const [locale, p] of next) {
        const owner = owners.get(p.path)
        if (owner !== undefined) rows.get(owner.id)?.delete(owner.locale)
        owners.set(p.path, { id, locale })
        before.set(locale, p.path)
      }
    }
    if (stmts.length > 0) await this.db.batch(stmts)
    return { processed: ids.length, cursor: ids.length < limit ? null : (ids.at(-1) as string) }
  }

  private indexedSlug(collection: string): string | null {
    return indexedSlugField(this.config, this.routes, collection)
  }

  /** The path each live locale of an entry should have now, keyed by locale. */
  private async livePaths(
    collection: string,
    id: string,
    slugField: string,
  ): Promise<Map<string, LivePath>> {
    const live = new Map<string, LivePath>()
    await Promise.all(
      this.config.locales.available.map(async (locale) => {
        const view = await this.repo.getView(collection, { id }, locale, 'live')
        const path = view === null ? null : this.livePath(collection, slugField, locale, view)
        if (path !== null) live.set(locale, path)
      }),
    )
    // In locale order, as `entryPaths` lists them.
    return new Map(
      this.config.locales.available.flatMap((l) => {
        const p = live.get(l)
        return p === undefined ? [] : [[l, p] as const]
      }),
    )
  }

  /**
   * The indexed path of a live view in `locale`; `null` when the view comes from another
   * locale (a fallback) or has no slug.
   */
  private livePath(
    collection: string,
    slugField: string,
    locale: string,
    view: { locale: string; updatedAt: string; fields: Record<string, unknown> },
  ): LivePath | null {
    if (view.locale !== locale) return null
    const slug = view.fields[slugField]
    if (typeof slug !== 'string' || slug === '') return null
    const seo = view.fields.seo as { noindex?: unknown } | null | undefined
    return {
      path: urlFor(this.routes, this.config, `${collection}:item`, locale, { slug }),
      noindex: seo?.noindex === true ? 1 : 0,
      updatedAt: view.updatedAt,
    }
  }

  /**
   * Bring the index rows and redirects of an entry in line with `live`, in one batch. Returns
   * the rows as they were before.
   */
  private async apply(
    collection: string,
    id: string,
    live: Map<string, LivePath>,
  ): Promise<PathRow[]> {
    const { results: indexed } = await this.readStatement(collection, id).all<PathRow>()
    const { statements } = this.syncStatements(collection, id, indexed, live)
    if (statements.length > 0) await this.db.batch(statements)
    return indexed
  }

  /**
   * The statements that bring the index rows and redirects of an entry from `before` (its
   * indexed path per locale) in line with `live`.
   */
  private statements(
    collection: string,
    id: string,
    before: Map<string, string>,
    live: Map<string, LivePath>,
    now: string,
  ): D1PreparedStatement[] {
    const db = this.db
    const stmts: D1PreparedStatement[] = []
    const setRedirect = (from: string, to: string | null, code: number) =>
      db
        .prepare(
          'INSERT INTO np_redirects (from_path, to_path, code, created_at, source) ' +
            "VALUES (?, ?, ?, ?, 'auto') ON CONFLICT (from_path) DO UPDATE SET " +
            'to_path = excluded.to_path, code = excluded.code, created_at = excluded.created_at, ' +
            "source = 'auto'",
        )
        .bind(from, to, code, now)

    // Offline locales first, so a live path below always wins over a 410 written here.
    for (const [locale, old] of before) {
      if (live.has(locale)) continue
      stmts.push(
        db
          .prepare(
            'DELETE FROM np_entry_paths WHERE collection = ? AND entry_id = ? AND locale = ?',
          )
          .bind(collection, id, locale),
        setRedirect(old, null, 410),
      )
    }
    for (const [locale, next] of live) {
      const old = before.get(locale)
      if (old !== next.path) {
        // A row of another entry can only hold this path if it is stale: live slugs are unique.
        stmts.push(
          db
            .prepare(
              'DELETE FROM np_entry_paths WHERE path = ? AND NOT ' +
                '(collection = ? AND entry_id = ? AND locale = ?)',
            )
            .bind(next.path, collection, id, locale),
          db.prepare('DELETE FROM np_redirects WHERE from_path = ?').bind(next.path),
        )
      }
      stmts.push(
        db
          .prepare(
            'INSERT INTO np_entry_paths (collection, entry_id, locale, path, noindex, updated_at) ' +
              'VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (collection, entry_id, locale) DO UPDATE SET ' +
              'path = excluded.path, noindex = excluded.noindex, updated_at = excluded.updated_at',
          )
          .bind(collection, id, locale, next.path, next.noindex, next.updatedAt),
      )
      if (old !== undefined && old !== next.path) {
        // The redirect from the new path is already gone, so this cannot make a self-redirect.
        stmts.push(
          db.prepare('UPDATE np_redirects SET to_path = ? WHERE to_path = ?').bind(next.path, old),
          setRedirect(old, next.path, 301),
        )
      }
    }
    return stmts
  }

  /** The indexed path of each live locale of an entry, keyed by locale. */
  async alternates(collection: string, id: string): Promise<Record<string, string>> {
    const { results } = await this.db
      .prepare(
        'SELECT locale, path FROM np_entry_paths WHERE collection = ? AND entry_id = ? ' +
          'ORDER BY locale',
      )
      .bind(collection, id)
      .all<{ locale: string; path: string }>()
    return Object.fromEntries(results.map((r) => [r.locale, r.path]))
  }

  /** A page of the indexable paths of a collection in one locale (`noindex` excluded), by path. */
  async list(
    collection: string,
    locale: string,
    opts: { offset: number; limit: number },
  ): Promise<{ path: string; updatedAt: string }[]> {
    const { results } = await this.db
      .prepare(
        'SELECT path, updated_at FROM np_entry_paths WHERE collection = ? AND locale = ? ' +
          'AND noindex = 0 ORDER BY path LIMIT ? OFFSET ?',
      )
      .bind(collection, locale, opts.limit, opts.offset)
      .all<{ path: string; updated_at: string | null }>()
    return results.map((r) => ({ path: r.path, updatedAt: r.updated_at ?? '' }))
  }

  /** The number of indexable paths (`noindex` excluded) of each collection and locale that has any. */
  async counts(): Promise<{ collection: string; locale: string; count: number }[]> {
    const { results } = await this.db
      .prepare(
        'SELECT collection, locale, COUNT(*) AS n FROM np_entry_paths WHERE noindex = 0 ' +
          'GROUP BY collection, locale',
      )
      .all<{ collection: string; locale: string; n: number }>()
    return results.map((r) => ({ collection: r.collection, locale: r.locale, count: r.n }))
  }

  /**
   * A page of the indexable paths of a collection in one locale, by path as `list` orders them,
   * each with the indexable path of its entry in every available locale, in one query: one row
   * per path (`AlternateRow`). Each other locale's path is one lookup by primary key, so a page
   * reads its offset, its paths, and one row per alternate. A sitemap chunk reads up to
   * `limits.sitemapChunk` paths, so the rows are returned as read, not mapped into objects.
   */
  async listAlternateRows(
    collection: string,
    locale: string,
    opts: { offset: number; limit: number },
  ): Promise<AlternateRow[]> {
    const others: string[] = []
    const alternates = this.config.locales.available.map((l, i) => {
      if (l === locale) return `, p.path AS alt_${i}`
      others.push(l)
      return (
        ', (SELECT a.path FROM np_entry_paths a WHERE a.collection = p.collection ' +
        `AND a.entry_id = p.entry_id AND a.locale = ?${4 + others.length} AND a.noindex = 0) ` +
        `AS alt_${i}`
      )
    })
    const { results } = await this.db
      .prepare(
        `SELECT p.path, p.updated_at${alternates.join('')} FROM np_entry_paths p ` +
          'WHERE p.collection = ?1 AND p.locale = ?2 AND p.noindex = 0 ORDER BY p.path ' +
          'LIMIT ?3 OFFSET ?4',
      )
      .bind(collection, locale, opts.limit, opts.offset, ...others)
      .all<AlternateRow>()
    return results
  }
}
