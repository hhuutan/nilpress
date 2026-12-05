import type {
  AdminBootstrap,
  AdminCollection,
  AdminField,
  EntryDocument,
  EntrySummary,
  LocaleStatus,
} from '@nilpress/core/shared'
import { bootstrap, schema } from '../../src/lib/session'
import type { MediaItem } from '../../src/media/mediaIndex'
import { collection, json, saltReply } from '../fixtures'
import { quietDashboard } from './dashboard'

export function field(
  over: Partial<AdminField> & { name: string; kind: AdminField['kind'] },
): AdminField {
  return {
    label: over.name.charAt(0).toUpperCase() + over.name.slice(1),
    help: null,
    required: false,
    localized: false,
    constraints: {},
    ...over,
  }
}

/** A localized project collection: title, slug, summary and story per language, shared photos. */
export const projects: AdminCollection = collection('projects', {
  localized: true,
  itemPaths: { en: '/projects/:slug', vi: '/vi/du-an/:slug' },
  fields: [
    field({ name: 'title', kind: 'text', localized: true, required: true }),
    field({ name: 'slug', kind: 'slug', localized: true, from: 'title' }),
    field({ name: 'summary', kind: 'textarea', localized: true, constraints: { maxLength: 200 } }),
    field({ name: 'story', kind: 'richText', localized: true }),
    field({ name: 'cover', kind: 'image' }),
    field({ name: 'category', kind: 'text' }),
  ],
})

/** No localized fields: no tabs, publish sends 'all'. */
export const tags: AdminCollection = collection('tags', {
  localized: false,
  titleField: 'name',
  slugField: null,
  fields: [field({ name: 'name', kind: 'text', required: true })],
})

/** Without drafts: one Save. */
export const notes: AdminCollection = collection('notes', {
  drafts: false,
  localized: false,
  slugField: null,
  fields: [field({ name: 'title', kind: 'text' })],
})

export const theme: AdminCollection = collection('theme', {
  label: 'Theme options',
  singleton: true,
  builtin: 'theme',
  localized: true,
  titleField: null,
  slugField: null,
  access: {
    read: 'public',
    create: 'settings.manage',
    update: 'settings.manage',
    delete: 'settings.manage',
    publish: 'settings.manage',
  },
  fields: [
    field({ name: 'tagline', kind: 'text', localized: true, label: 'Tagline' }),
    field({ name: 'accent', kind: 'color', label: 'Accent color', default: '#1f4fd8' }),
  ],
})

export const site: AdminCollection = collection('site', {
  label: 'Site settings',
  singleton: true,
  builtin: 'site',
  localized: true,
  titleField: null,
  slugField: null,
  fields: [
    field({ name: 'name', kind: 'text', localized: true, label: 'Site name' }),
    field({
      name: 'org',
      kind: 'group',
      label: 'Organization',
      fields: [
        field({ name: 'street', kind: 'text', label: 'Street address' }),
        field({ name: 'opening_hours', kind: 'json', label: 'Opening hours', widget: 'hidden' }),
        field({
          name: 'same_as',
          kind: 'json',
          label: 'Profiles elsewhere',
          widget: 'string-list',
        }),
      ],
    }),
  ],
})

export const T0 = '2026-11-20T10:00:00.000Z'

export function doc(over: Partial<EntryDocument> & { collection: string; id: string }) {
  const base: EntryDocument = {
    id: over.id,
    collection: over.collection,
    createdAt: T0,
    updatedAt: T0,
    createdBy: 'u1',
    updatedBy: 'u1',
    publishedAt: T0,
    data: {},
    locales: {},
    status: {},
    sharedChangedFields: [],
    sharedChanged: false,
    localeDates: {},
    lastPublish: { at: T0, by: 'u1' },
    reviewRequestedAt: null,
    reviewRequestedBy: null,
  }
  return { ...base, ...over }
}

const storyWith = (mediaId: string, text: string) => ({
  doc: {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text }] },
      { type: 'image', mediaId, alt: null },
    ],
  },
  html: `<p>${text}</p>`,
})

/** A published project: EN live, VI changed. */
export function kitchen(): EntryDocument {
  return doc({
    collection: 'projects',
    id: 'p1',
    data: { cover: 'm_cover00000', category: 'Kitchens' },
    locales: {
      en: {
        title: 'Kitchen renovation',
        slug: 'kitchen-renovation',
        summary: 'A galley kitchen opened up.',
        story: storyWith('m_en00000000', 'English story'),
      },
      vi: {
        title: 'Cải tạo bếp',
        slug: 'cai-tao-bep',
        summary: null,
        story: storyWith('m_vi00000000', 'Vietnamese story'),
      },
    },
    status: { en: 'published', vi: 'changed' },
    localeDates: {
      en: { publishedAt: T0, draftUpdatedAt: null },
      vi: { publishedAt: T0, draftUpdatedAt: T0 },
    },
  })
}

export function media(id: string): MediaItem {
  return {
    id,
    kind: 'image',
    mime: 'image/webp',
    filename: `${id}.webp`,
    size: 1000,
    width: 800,
    height: 600,
    alt: { en: 'A photo' },
    createdAt: T0,
    updatedAt: T0,
    url: `/media/${id}.webp`,
    variants: [{ width: 480, height: 360, url: `/media/${id}-480.webp`, size: 500 }],
  }
}

export type Call = { method: string; path: string; query: URLSearchParams; body: unknown }
type Respond = (c: Call) => Response | Promise<Response>
type Override = { method: string; path: string | RegExp; respond: Respond }

const clone = <T>(v: T): T => structuredClone(v)
const touchedStatus = (was: LocaleStatus | undefined): LocaleStatus =>
  was === 'published' || was === 'changed' ? 'changed' : 'draft'

/**
 * An in-memory API: the documents and the write routes the editor uses, with the server's status
 * rules simplified. `on()` adds a one-off answer that runs before the routes.
 */
export class FakeApi {
  docs = new Map<string, EntryDocument>()
  calls: Call[] = []
  previews = new Map<string, { path: string | null; livePath: string | null }>()
  people: Record<string, string> = { u1: 'Linh', u2: 'Sam' }
  private overrides: Override[] = []
  private clock = Date.parse('2026-11-28T09:00:00.000Z')
  private seq = 0

  add(document: EntryDocument): EntryDocument {
    this.docs.set(`${document.collection}/${document.id}`, clone(document))
    return document
  }

  get(collection: string, id: string): EntryDocument {
    const found = this.docs.get(`${collection}/${id}`)
    if (found === undefined) throw new Error(`no ${collection}/${id}`)
    return found
  }

  /** Answers the next matching call with `respond` (once). */
  on(method: string, path: string | RegExp, respond: Respond): void {
    this.overrides.push({ method, path, respond })
  }

  writes(): Call[] {
    return this.calls.filter((c) => c.method !== 'GET')
  }

  last(method: string, suffix = ''): Call | undefined {
    return [...this.calls].reverse().find((c) => c.method === method && c.path.endsWith(suffix))
  }

  now(): string {
    this.clock += 60_000
    return new Date(this.clock).toISOString()
  }

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input, 'https://admin.test')
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const call: Call = {
      method,
      path: url.pathname.replace(/^\/api\/v1/, ''),
      query: url.searchParams,
      body,
    }
    this.calls.push(call)
    const index = this.overrides.findIndex(
      (o) =>
        o.method === method &&
        (typeof o.path === 'string' ? o.path === call.path : o.path.test(call.path)),
    )
    if (index !== -1) {
      const [o] = this.overrides.splice(index, 1)
      return (o as Override).respond(call)
    }
    return this.route(call)
  }

  private colOf(name: string): AdminCollection {
    const col = schema.value?.collections.find((c) => c.name === name)
    if (col === undefined) throw new Error(`no collection ${name}`)
    return col
  }

  /** The normal answer to a call (for an override that only delays it). */
  answer(call: Call): Response {
    return this.route(call)
  }

  private route(call: Call): Response {
    const { method, path, query } = call
    if (path === '/admin/dashboard') return json(200, quietDashboard)
    if (path === '/admin/bootstrap') return json(200, bootstrap.value)
    if (path === '/admin/schema') return json(200, schema.value)
    if (path === '/auth/salt') return saltReply()
    if (path === '/auth/login') return json(200, { user: schema.value?.me.user, permissions: [] })
    if (path === '/admin/people') {
      const ids = (query.get('ids') ?? '').split(',')
      return json(200, {
        items: ids.filter((id) => this.people[id]).map((id) => ({ id, name: this.people[id] })),
      })
    }
    if (path === '/media') {
      const ids = (query.get('ids') ?? '').split(',').filter(Boolean)
      return json(200, { items: ids.map(media), next: null })
    }
    const m = /^\/(collections|singletons)\/([^/]+)(?:\/([^/]+))?(?:\/([a-z-]+))?$/.exec(path)
    if (m === null) return json(404, { error: { code: 'not_found', message: 'x' } })
    const [, kind, name = '', rawId, action] = m
    const singleton = kind === 'singletons'
    const id = singleton ? '_' : rawId
    const col = this.colOf(name)
    if (singleton && rawId !== undefined) {
      // `/singletons/<s>/<action>`
      return this.entry(col, '_', rawId, call)
    }
    if (id === undefined) {
      if (method === 'POST') return this.create(col, call)
      const ids = (query.get('ids') ?? '').split(',')
      const items: EntrySummary[] = ids
        .map((i) => this.docs.get(`${name}/${i}`))
        .filter((d): d is EntryDocument => d !== undefined)
        .map((d) => this.summary(col, d))
      return json(200, { items, total: items.length })
    }
    return this.entry(col, id, action, call)
  }

  private summary(col: AdminCollection, d: EntryDocument): EntrySummary {
    const first = Object.values(d.locales)[0] ?? d.data
    const title = col.titleField === null ? null : (first[col.titleField] as string | null)
    return {
      id: d.id,
      collection: d.collection,
      title,
      slug: null,
      shared: {},
      status: d.status,
      sharedChanged: d.sharedChanged,
      updatedAt: d.updatedAt,
      updatedBy: d.updatedBy,
      reviewRequestedAt: d.reviewRequestedAt,
      reviewRequestedBy: d.reviewRequestedBy,
    }
  }

  private stale(d: EntryDocument, expected: unknown): Response | null {
    if (expected === undefined || expected === d.updatedAt) return null
    return json(409, {
      error: {
        code: 'conflict',
        message: 'stale',
        details: { reason: 'stale_entry', updatedAt: d.updatedAt, updatedBy: d.updatedBy },
      },
    })
  }

  private create(col: AdminCollection, call: Call): Response {
    this.seq += 1
    const now = this.now()
    const input = call.body as { data?: Record<string, unknown>; locales?: Record<string, never> }
    const d = doc({
      collection: col.name,
      id: `new${this.seq}`,
      createdAt: now,
      updatedAt: now,
      publishedAt: null,
      lastPublish: null,
      data: input.data ?? {},
    })
    const locales = Object.keys(input.locales ?? {})
    if (locales.length === 0) locales.push(bootstrap.value?.locales.default ?? 'en')
    for (const l of locales) {
      d.locales[l] = { ...(input.locales?.[l] ?? {}) }
      d.status[l] = col.drafts ? 'draft' : 'published'
      d.localeDates[l] = { publishedAt: null, draftUpdatedAt: now }
    }
    this.add(d)
    return json(201, d)
  }

  private entry(col: AdminCollection, id: string, action: string | undefined, call: Call) {
    const key = `${col.name}/${id}`
    let d = this.docs.get(key)
    if (d === undefined) {
      if (col.singleton && call.method === 'GET' && action === undefined) {
        return json(
          200,
          doc({
            collection: col.name,
            id: '_',
            createdAt: '',
            updatedAt: '',
            createdBy: null,
            updatedBy: null,
            publishedAt: null,
            lastPublish: null,
          }),
        )
      }
      if (!(col.singleton && call.method === 'PATCH')) {
        return json(404, { error: { code: 'not_found', message: 'x' } })
      }
      d = doc({
        collection: col.name,
        id: '_',
        createdAt: '',
        updatedAt: '',
        publishedAt: null,
        lastPublish: null,
      })
    }
    const body = (call.body ?? {}) as {
      data?: Record<string, unknown>
      locales?: Record<string, Record<string, unknown>> | string[] | 'all'
      expectedUpdatedAt?: string
    }
    if (call.method === 'GET' && action === undefined) return json(200, d)
    if (call.method === 'GET' && action === 'preview-url') {
      const locale = call.query.get('locale') ?? 'en'
      return json(
        200,
        this.previews.get(`${key}/${locale}`) ?? { path: `/p/${id}?preview=1`, livePath: null },
      )
    }
    if (call.method === 'DELETE') {
      const stale = this.stale(d, call.query.get('expectedUpdatedAt') ?? undefined)
      if (stale !== null) return stale
      this.docs.delete(key)
      return new Response(null, { status: 204 })
    }
    if (action !== 'review') {
      const stale = this.stale(d, body.expectedUpdatedAt)
      if (stale !== null) return stale
    }
    const now = this.now()
    const next = clone(d)
    next.updatedAt = now
    next.updatedBy = 'u1'
    const listed = (value: typeof body.locales): string[] =>
      value === 'all' ? Object.keys(next.locales) : (value as string[])
    if (call.method === 'PATCH') {
      for (const [name, value] of Object.entries(body.data ?? {})) {
        next.data[name] = value
        if (next.lastPublish !== null && !next.sharedChangedFields.includes(name)) {
          next.sharedChangedFields.push(name)
        }
      }
      for (const [l, scope] of Object.entries(
        (body.locales ?? {}) as Record<string, Record<string, unknown>>,
      )) {
        next.locales[l] = { ...(next.locales[l] ?? {}), ...scope }
        next.status[l] = col.drafts ? touchedStatus(next.status[l]) : 'published'
        next.localeDates[l] = {
          publishedAt: next.localeDates[l]?.publishedAt ?? null,
          draftUpdatedAt: now,
        }
      }
      if (next.createdAt === '') next.createdAt = now
    } else if (action === 'publish') {
      for (const l of listed(body.locales)) {
        next.status[l] = 'published'
        next.localeDates[l] = {
          publishedAt: next.localeDates[l]?.publishedAt ?? now,
          draftUpdatedAt: null,
        }
      }
      next.sharedChangedFields = []
      next.lastPublish = { at: now, by: 'u1' }
      next.publishedAt = next.publishedAt ?? now
      next.reviewRequestedAt = null
    } else if (action === 'unpublish') {
      for (const l of listed(body.locales)) next.status[l] = 'draft'
    } else if (action === 'discard-draft') {
      for (const [l, s] of Object.entries(next.status)) {
        if (s === 'changed') next.status[l] = 'published'
        if (s === 'draft') {
          delete next.status[l]
          delete next.locales[l]
        }
      }
      next.sharedChangedFields = []
    } else if (action === 'review') {
      next.reviewRequestedAt = now
      next.reviewRequestedBy = 'u1'
    }
    next.sharedChanged = next.sharedChangedFields.length > 0
    this.docs.set(key, next)
    return json(200, next)
  }
}

/** The sign-in state the editor tests use: an owner on a two-language site. */
export function editorSchema(
  collections: AdminCollection[] = [projects, tags, notes, theme, site],
) {
  return { collections }
}

export function twoLanguages(): void {
  bootstrap.value = {
    site: { name: 'Riverside Renovations', url: 'https://riverside.example' },
    locales: { default: 'en', available: ['en', 'vi'], homePaths: { en: '/', vi: '/vi' } },
    auth: { turnstile: 'off', turnstileSiteKey: null, passkeys: false },
    adminLocales: ['en', 'vi'],
  } satisfies AdminBootstrap
}
