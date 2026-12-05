import { env } from 'cloudflare:test'
import type { Context } from 'hono'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import { ANONYMOUS, type Principal } from '../src/auth/principal'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE, SessionStore } from '../src/auth/sessions'
import { UserStore } from '../src/auth/users'
import { defineCollection, defineConfig, defineSingleton } from '../src/content/define'
import { ftsRowIds } from '../src/content/fts'
import { ContentRepo } from '../src/content/repo'
import { resolveConfig } from '../src/content/resolve'
import { type ContentEvent, type EntryDocument, RepoError } from '../src/content/types'
import { color, slug, text } from '../src/fields/builders'
import { testCredential } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'
import { racingDb } from './helpers/racing-db'

/** The fixture, plus a singleton without localized fields and a collection with a shared slug. */
const input = defineConfig({
  ...testConfig,
  collections: [
    ...(testConfig.collections ?? []),
    defineCollection('labels', {
      fields: { name: text({ required: true }), slug: slug({ from: 'name' }) },
    }),
  ],
  singletons: [
    ...(testConfig.singletons ?? []),
    defineSingleton('brand', { drafts: true, fields: { accent: color(), motto: text() } }),
  ],
})
const config = resolveConfig(input)

const EDITOR = 'projects.*,categories.*,contact-info.*,brand.*,labels.*,settings.manage'
const SITE = 'https://example.test'
/** The password of the users of 'error reasons', as a client sends it; `KEY` is its key. */
const CREDENTIAL = await testCredential('correct-horse-battery')
const KEY = CREDENTIAL.key
let t = Date.UTC(2026, 10, 28)
const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

/** `x-test-perms: a,b` → a user (`x-test-user`, else `user-1`) holding those; else anonymous. */
function principalFromHeader(c: Context): Principal {
  const header = c.req.header('x-test-perms')
  if (header === undefined) return ANONYMOUS
  const permissions = new Set(header.split(',').filter((p) => p !== ''))
  return { kind: 'user', id: c.req.header('x-test-user') ?? 'user-1', permissions }
}

const app = createApp(input, { resolvePrincipal: async (c) => principalFromHeader(c), now })
/** The same config with real sessions, for the users and roles routes. */
const authApp = createApp(input, { now })

type Call = { perms?: string; user?: string; body?: unknown; db?: D1Database; cookie?: string }
// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Result = { status: number; body: any }

async function call(method: string, path: string, opts: Call = {}): Promise<Result> {
  const headers: Record<string, string> = { origin: SITE }
  if (opts.perms !== undefined) headers['x-test-perms'] = opts.perms
  if (opts.user !== undefined) headers['x-test-user'] = opts.user
  if (opts.cookie !== undefined) headers.cookie = `${SESSION_COOKIE}=${opts.cookie}`
  const body = opts.body === undefined ? null : JSON.stringify(opts.body)
  if (body !== null) headers['content-type'] = 'application/json'
  const bindings = opts.db === undefined ? env : { ...env, DB: opts.db }
  const target = opts.cookie === undefined ? app : authApp
  const res = await target.request(`/api/v1${path}`, { method, headers, body }, bindings)
  const text = await res.text()
  return { status: res.status, body: text === '' ? null : JSON.parse(text) }
}

const reasonOf = (res: Result) => res.body?.error?.details?.reason

async function createProject(
  locales: Record<string, Record<string, unknown>>,
  data: Record<string, unknown> = {},
): Promise<EntryDocument> {
  const res = await call('POST', '/collections/projects', {
    perms: EDITOR,
    body: { data, locales },
  })
  expect(res.status).toBe(201)
  return res.body
}

async function publish(id: string, locales: string[] | 'all'): Promise<EntryDocument> {
  const res = await call('POST', `/collections/projects/${id}/publish`, {
    perms: EDITOR,
    body: { locales },
  })
  expect(res.status).toBe(200)
  return res.body
}

function repoWith(db: D1Database = env.DB) {
  const events: ContentEvent[] = []
  const repo = new ContentRepo(db, config, { now, emit: (e) => events.push(e) })
  return { repo, events }
}

beforeEach(async () => {
  await resetContent(env.DB, config)
})

describe('in-batch write guards', () => {
  it('rolls the whole D1 batch back when the guard raises', async () => {
    // The guard is `json(<not JSON>)`: D1 fails the batch, and the write before it is undone.
    const err = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO np_roles (id, name, builtin, created_at, updated_at) VALUES ('ghost', 'Ghost', 0, '', '')",
      ),
      env.DB.prepare("SELECT CASE WHEN 1 THEN json('stale-entry-guard') ELSE 0 END"),
    ]).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('malformed JSON')
    expect(await env.DB.prepare("SELECT id FROM np_roles WHERE id = 'ghost'").first()).toBeNull()
  })

  it('rejects the second of two racing updates with stale_entry and keeps the first', async () => {
    const p = await createProject({ en: { title: 'Lamp' } })
    const path = `/collections/projects/${p.id}`
    let first: Result | undefined
    const db = racingDb(env.DB, async () => {
      first = await call('PATCH', path, {
        perms: EDITOR,
        user: 'user-a',
        body: { locales: { en: { title: 'First' } }, expectedUpdatedAt: p.updatedAt },
      })
    })
    const second = await call('PATCH', path, {
      perms: EDITOR,
      user: 'user-b',
      body: { locales: { vi: { title: 'Second' } }, expectedUpdatedAt: p.updatedAt },
      db,
    })
    expect(first?.status).toBe(200)
    expect(second.status).toBe(409)
    expect(second.body.error.code).toBe('conflict')
    expect(second.body.error.details).toEqual({
      reason: 'stale_entry',
      updatedAt: first?.body.updatedAt,
      updatedBy: 'user-a',
    })
    const doc = await call('GET', path, { perms: EDITOR })
    expect(doc.body).toEqual(first?.body)
    expect(doc.body.locales).not.toHaveProperty('vi')
  })

  it('answers one of two racing first saves of a singleton with stale_entry, not a 500', async () => {
    let inner: Result | undefined
    const db = racingDb(env.DB, async () => {
      inner = await call('PATCH', '/singletons/contact-info', {
        perms: EDITOR,
        body: { data: { phone: '111' } },
      })
    })
    const outer = await call('PATCH', '/singletons/contact-info', {
      perms: EDITOR,
      body: { data: { phone: '222' } },
      db,
    })
    expect(inner?.status).toBe(200)
    expect(outer.status).toBe(409)
    expect(reasonOf(outer)).toBe('stale_entry')
    expect(outer.body.error.details.updatedAt).toBe(inner?.body.updatedAt)
    const doc = await call('GET', '/singletons/contact-info', { perms: EDITOR })
    expect(doc.body.data.phone).toBe('111')
  })
})

describe('racing actions', () => {
  /** The `details.reason` of the error `action` fails with. */
  async function reasonOfFailure(action: Promise<unknown>): Promise<unknown> {
    const err = await action.then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(RepoError)
    return ((err as RepoError).details as { reason?: string } | undefined)?.reason
  }

  const count = async (sql: string, ...params: unknown[]): Promise<number> =>
    ((await env.DB.prepare(sql)
      .bind(...params)
      .first<number>('n')) as number) ?? 0

  /** A project published as "Lamp" in English, with "Lantern" saved as its draft. */
  async function liveWithDraft() {
    const { repo } = repoWith()
    const created = await repo.create('projects', { locales: { en: { title: 'Lamp' } } }, 'u1')
    await repo.publish('projects', created.id, ['en'], 'u1')
    await repo.update('projects', created.id, { locales: { en: { title: 'Lantern' } } }, 'u1')
    return { repo, id: created.id }
  }

  const liveTitle = async (repo: ContentRepo, id: string, locale = 'en') =>
    (await repo.getView('projects', { id }, locale, 'live'))?.fields.title

  it('fails an unpublish that a publish overtook', async () => {
    const { repo, id } = await liveWithDraft()
    const racing = repoWith(racingDb(env.DB, () => repo.publish('projects', id, ['en'], 'u2'))).repo
    expect(await reasonOfFailure(racing.unpublish('projects', id, 'all', 'u1'))).toBe('stale_entry')
    expect(await repo.getDocument('projects', id)).not.toBeNull()
    expect(await liveTitle(repo, id)).toBe('Lantern')
  })

  it('fails an unpublish that a discard overtook', async () => {
    const { repo, id } = await liveWithDraft()
    const racing = repoWith(racingDb(env.DB, () => repo.discardDraft('projects', id, 'u2'))).repo
    expect(await reasonOfFailure(racing.unpublish('projects', id, 'all', 'u1'))).toBe('stale_entry')
    expect(await liveTitle(repo, id)).toBe('Lamp')
    expect(await count('SELECT COUNT(*) AS n FROM c_projects')).toBe(1)
  })

  it('fails an unpublish of one locale that a publish of another overtook', async () => {
    const { repo } = repoWith()
    const created = await repo.create(
      'projects',
      { locales: { en: { title: 'Lamp' }, vi: { title: 'Đèn' } } },
      'u1',
    )
    const id = created.id
    await repo.publish('projects', id, ['en'], 'u1')
    const racing = repoWith(racingDb(env.DB, () => repo.publish('projects', id, ['vi'], 'u2'))).repo
    expect(await reasonOfFailure(racing.unpublish('projects', id, ['en'], 'u1'))).toBe(
      'stale_entry',
    )
    expect(
      await count(
        'SELECT COUNT(*) AS n FROM c_projects_locales l WHERE NOT EXISTS (SELECT 1 FROM c_projects m WHERE m.id = l.entry_id)',
      ),
    ).toBe(0)
    expect(await liveTitle(repo, id, 'en')).toBe('Lamp')
    expect(await liveTitle(repo, id, 'vi')).toBe('Đèn')
  })

  it('fails a publish that a delete overtook, leaving no row behind', async () => {
    const { repo } = repoWith()
    const { id } = await repo.create('projects', { locales: { en: { title: 'Lamp' } } }, 'u1')
    const racing = repoWith(racingDb(env.DB, () => repo.delete('projects', id, 'u2'))).repo
    expect(await reasonOfFailure(racing.publish('projects', id, ['en'], 'u1'))).toBe('stale_entry')
    expect(await repo.getDocument('projects', id)).toBeNull()
    expect(await count('SELECT COUNT(*) AS n FROM c_projects WHERE id = ?', id)).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM c_projects__draft WHERE id = ?', id)).toBe(0)
    const rowIds = JSON.stringify(ftsRowIds(id, config.locales.available))
    expect(
      await count(
        'SELECT COUNT(*) AS n FROM c_projects_fts WHERE rowid IN (SELECT value FROM json_each(?))',
        rowIds,
      ),
    ).toBe(0)
  })

  it('fails a delete that a publish overtook', async () => {
    const { repo, id } = await liveWithDraft()
    const racing = repoWith(racingDb(env.DB, () => repo.publish('projects', id, ['en'], 'u2'))).repo
    expect(await reasonOfFailure(racing.delete('projects', id, 'u1'))).toBe('stale_entry')
    expect(await liveTitle(repo, id)).toBe('Lantern')
  })

  it('fails a publish that a save overtook, keeping the save as the draft', async () => {
    const { repo } = repoWith()
    const { id } = await repo.create('projects', { locales: { en: { title: 'Lamp' } } }, 'u1')
    await repo.publish('projects', id, ['en'], 'u1')
    await repo.update('projects', id, { locales: { en: { title: 'Desk lamp' } } }, 'u1')
    const racing = repoWith(
      racingDb(env.DB, () =>
        repo.update(
          'projects',
          id,
          { data: { featured: true }, locales: { en: { title: 'Lantern' } } },
          'u2',
        ),
      ),
    ).repo
    expect(await reasonOfFailure(racing.publish('projects', id, ['en'], 'u1'))).toBe('stale_entry')

    const live = await repo.getView('projects', { id }, 'en', 'live')
    expect(live?.fields).toMatchObject({ title: 'Lamp', featured: null })
    const doc = (await repo.getDocument('projects', id)) as EntryDocument
    expect(doc.locales.en?.title).toBe('Lantern')
    expect(doc.data.featured).toBe(true)
    expect(doc.status).toEqual({ en: 'changed' })
    expect(doc.updatedBy).toBe('u2')
    // The search index follows the rows: the draft index holds the racing save.
    const search = (version: 'live' | 'draft', q: string) =>
      repo.list('projects', { locale: 'en', version, q }).then((r) => r.total)
    expect(await search('live', 'lamp')).toBe(1)
    expect(await search('draft', 'lantern')).toBe(1)
    expect(await search('draft', 'desk')).toBe(0)
  })

  it('answers a save that a delete overtook with 409 stale_entry and no version', async () => {
    const p = await createProject({ en: { title: 'Lamp' } })
    const path = `/collections/projects/${p.id}`
    let deleted: Result | undefined
    const db = racingDb(env.DB, async () => {
      deleted = await call('DELETE', path, { perms: EDITOR })
    })
    const res = await call('PATCH', path, {
      perms: EDITOR,
      body: { locales: { en: { title: 'Lantern' } }, expectedUpdatedAt: p.updatedAt },
      db,
    })
    expect(deleted?.status).toBe(204)
    expect(res.status).toBe(409)
    expect(res.body.error.details).toEqual({
      reason: 'stale_entry',
      updatedAt: '',
      updatedBy: null,
    })
    expect((await call('GET', path, { perms: EDITOR })).status).toBe(404)
  })

  it('answers the late action with 409 stale_entry over HTTP', async () => {
    const p = await createProject({ en: { title: 'Lamp' } })
    await publish(p.id, ['en'])
    const saved = await call('PATCH', `/collections/projects/${p.id}`, {
      perms: EDITOR,
      body: { locales: { en: { title: 'Lantern' } } },
    })
    expect(saved.status).toBe(200)
    let winner: EntryDocument | undefined
    const db = racingDb(env.DB, async () => {
      winner = await publish(p.id, ['en'])
    })
    const res = await call('POST', `/collections/projects/${p.id}/unpublish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
      db,
    })
    expect(res.status).toBe(409)
    expect(reasonOf(res)).toBe('stale_entry')
    expect(res.body.error.details.updatedAt).toBe(winner?.updatedAt)
  })
})

describe('expectedUpdatedAt', () => {
  it('rejects a stale PATCH with stale_entry and who saved last', async () => {
    const p = await createProject({ en: { title: 'Lamp' } })
    const res = await call('PATCH', `/collections/projects/${p.id}`, {
      perms: EDITOR,
      body: { locales: { en: { title: 'X' } }, expectedUpdatedAt: '2000-01-01T00:00:00.000Z' },
    })
    expect(res.status).toBe(409)
    expect(res.body.error.details).toEqual({
      reason: 'stale_entry',
      updatedAt: p.updatedAt,
      updatedBy: 'user-1',
    })
  })

  it('rejects a stale publish, unpublish, discard and delete with stale_entry', async () => {
    const p = await createProject({ en: { title: 'Lamp' } })
    const live = await publish(p.id, ['en'])
    const saved = await call('PATCH', `/collections/projects/${p.id}`, {
      perms: EDITOR,
      body: { locales: { en: { title: 'Lantern' } } },
    })
    expect(saved.status).toBe(200)
    const base = `/collections/projects/${p.id}`
    const stale = live.updatedAt
    const attempts = [
      () =>
        call('POST', `${base}/publish`, {
          perms: EDITOR,
          body: { locales: ['en'], expectedUpdatedAt: stale },
        }),
      () =>
        call('POST', `${base}/unpublish`, {
          perms: EDITOR,
          body: { locales: ['en'], expectedUpdatedAt: stale },
        }),
      () =>
        call('POST', `${base}/discard-draft`, {
          perms: EDITOR,
          body: { expectedUpdatedAt: stale },
        }),
      () =>
        call('DELETE', `${base}?expectedUpdatedAt=${encodeURIComponent(stale)}`, { perms: EDITOR }),
    ]
    for (const attempt of attempts) {
      const res = await attempt()
      expect(res.status).toBe(409)
      expect(res.body.error.details).toEqual({
        reason: 'stale_entry',
        updatedAt: saved.body.updatedAt,
        updatedBy: 'user-1',
      })
    }
    expect((await call('GET', base, { perms: EDITOR })).body).toEqual(saved.body)

    const fresh = encodeURIComponent(saved.body.updatedAt)
    expect(
      (await call('DELETE', `${base}?expectedUpdatedAt=${fresh}`, { perms: EDITOR })).status,
    ).toBe(204)
  })
})

describe('discard draft', () => {
  it('restores the live document', async () => {
    const p = await createProject(
      { en: { title: 'Lamp' }, vi: { title: 'Đèn' } },
      { featured: false },
    )
    const live = await publish(p.id, ['en', 'vi'])
    const saved = await call('PATCH', `/collections/projects/${p.id}`, {
      perms: EDITOR,
      body: { data: { featured: true }, locales: { vi: { title: 'Đèn mới' } } },
    })
    expect(saved.body.status).toEqual({ en: 'published', vi: 'changed' })

    const path = `/collections/projects/${p.id}/discard-draft`
    expect((await call('POST', path, { perms: 'projects.read', body: {} })).status).toBe(403)
    const res = await call('POST', path, {
      perms: 'projects.update',
      body: { expectedUpdatedAt: saved.body.updatedAt },
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual(live)
    expect(res.body.status).toEqual({ en: 'published', vi: 'published' })
    expect((await call('GET', `/collections/projects/${p.id}`, { perms: EDITOR })).body).toEqual(
      live,
    )
    const q = await call('GET', '/collections/projects?version=draft&locale=vi&q=moi', {
      perms: EDITOR,
    })
    expect(q.body.total).toBe(0)
  })

  it('emits entry.afterSave with the discarded locales', async () => {
    const { repo, events } = repoWith()
    const created = await repo.create(
      'projects',
      { locales: { en: { title: 'Lamp' }, vi: { title: 'Đèn' } } },
      'u1',
    )
    await repo.publish('projects', created.id, ['en'], 'u1')
    await repo.update('projects', created.id, { locales: { en: { title: 'Lantern' } } }, 'u1')
    events.length = 0
    const doc = await repo.discardDraft('projects', created.id, 'u2')
    expect(doc.status).toEqual({ en: 'published' })
    expect(events).toEqual([
      {
        type: 'entry.afterSave',
        collection: 'projects',
        id: created.id,
        locales: ['en', 'vi'],
        actor: 'u2',
      },
    ])
  })

  it('refuses an entry that was never published with never_published', async () => {
    const p = await createProject({ en: { title: 'Lamp' } })
    const res = await call('POST', `/collections/projects/${p.id}/discard-draft`, {
      perms: EDITOR,
      body: {},
    })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('bad_request')
    expect(reasonOf(res)).toBe('never_published')
    const single = await call('POST', '/singletons/contact-info/discard-draft', {
      perms: EDITOR,
      body: {},
    })
    expect(single.status).toBe(404)
  })
})

describe('publish', () => {
  it("publishes every locale with content for 'all'", async () => {
    const p = await createProject({ en: { title: 'Lamp' }, vi: { title: 'Đèn' } })
    const doc = await publish(p.id, 'all')
    expect(doc.status).toEqual({ en: 'published', vi: 'published' })
  })

  it('publishes a collection without localized fields whatever locale is listed', async () => {
    const db = racingDb(env.DB)
    const { repo, events } = repoWith(db)
    await repo.update('brand', '_', { data: { accent: '#112233' } }, 'u1')
    const res = await call('POST', '/singletons/brand/publish', {
      perms: EDITOR,
      body: { locales: ['vi'] },
    })
    expect(res.status).toBe(200)
    expect(res.body.status).toEqual({ en: 'published' })
    expect(res.body.sharedChanged).toBe(false)
    const unknown = await call('POST', '/singletons/brand/publish', {
      perms: EDITOR,
      body: { locales: ['fr'] },
    })
    expect(unknown.status).toBe(400)

    // Nothing left to publish: no batch, no event.
    const batches = db.writeBatches
    const again = await repo.publish('brand', '_', ['vi'], 'u1')
    expect(again).toEqual(res.body)
    expect(db.writeBatches).toBe(batches)
    expect(events.map((e) => e.type)).toEqual(['entry.afterSave'])
  })

  it('does nothing without a draft main row or a draft in the listed locales', async () => {
    const db = racingDb(env.DB)
    const { repo, events } = repoWith(db)
    const created = await repo.create('projects', { locales: { en: { title: 'Lamp' } } }, 'u1')
    const first = await repo.publish('projects', created.id, ['en'], 'u1')
    const batches = db.writeBatches
    const count = events.length
    expect(await repo.publish('projects', created.id, ['en'], 'u1')).toEqual(first)
    expect(db.writeBatches).toBe(batches)
    expect(events).toHaveLength(count)
  })

  it('keeps the first publish time across an unpublish of every locale', async () => {
    const { repo } = repoWith()
    // One entry whose draft main row goes away on publish, one where a vi draft keeps it.
    for (const locales of [
      { en: { title: 'Lamp' } },
      { en: { title: 'Desk' }, vi: { title: 'Bàn' } },
    ]) {
      const created = await repo.create('projects', { locales }, 'u1')
      const first = await repo.publish('projects', created.id, ['en'], 'u1')
      expect(first.publishedAt).not.toBeNull()
      const offline = await repo.unpublish('projects', created.id, 'all', 'u1')
      expect(offline?.status.en).toBe('draft')
      const again = await repo.publish('projects', created.id, ['en'], 'u1')
      expect(again.publishedAt).toBe(first.publishedAt)
    }
  })

  it('requires the slug when the collection has an item route', async () => {
    const p = await createProject({ en: { title: '!!!' } })
    expect(p.locales.en?.slug).toBeNull()
    const res = await call('POST', `/collections/projects/${p.id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(res.status).toBe(422)
    expect(res.body.error.details).toEqual([{ path: 'locales.en.slug', code: 'required' }])
  })
})

describe('singletons before their first save', () => {
  it('reads as an empty document for an editor, then saves without expectedUpdatedAt', async () => {
    const res = await call('GET', '/singletons/site', { perms: 'settings.manage' })
    expect(res.status).toBe(200)
    const { data, ...rest } = res.body
    expect(rest).toEqual({
      id: '_',
      collection: 'site',
      createdAt: '',
      updatedAt: '',
      createdBy: null,
      updatedBy: null,
      publishedAt: null,
      locales: {},
      status: {},
      sharedChangedFields: [],
      sharedChanged: false,
      localeDates: {},
      lastPublish: null,
      reviewRequestedAt: null,
      reviewRequestedBy: null,
    })
    expect(Object.keys(data).length).toBeGreaterThan(0)
    for (const value of Object.values(data)) expect(value).toBeNull()

    // Readers still see nothing.
    expect((await call('GET', '/singletons/site')).status).toBe(404)
    const saved = await call('PATCH', '/singletons/site', {
      perms: 'settings.manage',
      body: { locales: { en: { name: 'Corner Shop' } } },
    })
    expect(saved.status).toBe(200)
    expect(saved.body.locales.en.name).toBe('Corner Shop')
  })
})

describe('draft reads', () => {
  it('answers 401 to anonymous callers and 403 to readers', async () => {
    const p = await createProject({ en: { title: 'Lamp' } })
    for (const path of [
      '/collections/projects?version=draft',
      `/collections/projects/${p.id}?version=draft&locale=en`,
      '/singletons/site?version=draft',
    ]) {
      const anon = await call('GET', path)
      expect(anon.status).toBe(401)
      expect(anon.body.error.code).toBe('unauthorized')
    }
    expect(
      (await call('GET', '/collections/projects?version=draft', { perms: 'projects.read' })).status,
    ).toBe(403)
  })
})

describe('error reasons', () => {
  let users: UserStore
  let roles: RoleStore
  let sessions: SessionStore

  async function userWith(email: string, roleIds: string[]): Promise<[string, string]> {
    const id = (await users.create({ email, credential: CREDENTIAL, roles: roleIds })).id
    return [id, (await sessions.create(id)).token]
  }

  beforeEach(async () => {
    roles = new RoleStore(env.DB, now)
    await roles.seedBuiltins()
    users = new UserStore(env.DB, config.auth, now)
    sessions = new SessionStore(env.DB, config.auth, now)
  })

  it('names the user and role conflicts', async () => {
    const [ownerId, owner] = await userWith('owner@example.test', ['owner'])
    const [, admin] = await userWith('admin@example.test', ['admin'])

    const demote = await call('PATCH', `/users/${ownerId}`, {
      cookie: owner,
      body: { roles: ['admin'] },
    })
    expect(demote.status).toBe(409)
    expect(reasonOf(demote)).toBe('last_owner')

    const dupEmail = await call('POST', '/users', {
      cookie: admin,
      body: { email: 'Owner@example.test', credential: CREDENTIAL, currentKey: KEY, roles: [] },
    })
    expect(dupEmail.status).toBe(409)
    expect(reasonOf(dupEmail)).toBe('email_taken')

    const dupRole = await call('POST', '/roles', {
      cookie: admin,
      body: { id: 'editor', name: 'Editor', permissions: [] },
    })
    expect(dupRole.status).toBe(409)
    expect(reasonOf(dupRole)).toBe('role_exists')
  })

  it('names the forbidden user and role changes', async () => {
    const [ownerId] = await userWith('owner@example.test', ['owner'])
    const [adminId, admin] = await userWith('admin@example.test', ['admin'])
    const [editorId] = await userWith('editor@example.test', ['editor'])
    await roles.create({
      id: 'people',
      name: 'People',
      permissions: ['users.manage', 'roles.manage'],
    })
    const [, manager] = await userWith('people@example.test', ['people'])

    for (const res of [
      await call('PATCH', `/users/${ownerId}`, { cookie: admin, body: { name: 'Boss' } }),
      await call('PATCH', `/users/${editorId}`, { cookie: admin, body: { roles: ['owner'] } }),
    ]) {
      expect(res.status).toBe(403)
      expect(reasonOf(res)).toBe('owner_only')
    }

    const grant = await call('POST', '/roles', {
      cookie: manager,
      body: { id: 'publisher', name: 'Publisher', permissions: ['projects.publish'] },
    })
    expect(grant.status).toBe(403)
    expect(reasonOf(grant)).toBe('permission_not_held')

    for (const res of [
      await call('DELETE', `/users/${adminId}`, { cookie: admin }),
      await call('PATCH', `/users/${adminId}`, {
        cookie: admin,
        body: { credential: CREDENTIAL, currentKey: KEY },
      }),
    ]) {
      expect(res.status).toBe(400)
      expect(reasonOf(res)).toBe('self_action')
    }
  })

  it('names the entry holding a clashing slug', async () => {
    const first = await createProject({ en: { title: 'Same' } })
    await publish(first.id, ['en'])
    const second = await createProject({ en: { title: 'Other', slug: 'same' } })
    const clash = await call('POST', `/collections/projects/${second.id}/publish`, {
      perms: EDITOR,
      body: { locales: ['en'] },
    })
    expect(clash.status).toBe(409)
    expect(clash.body.error.code).toBe('slug_taken')
    expect(clash.body.error.details).toEqual({ locale: 'en', entryId: first.id })

    const body = { data: { name: 'Tools', slug: 'tools' } }
    const label = await call('POST', '/collections/labels', { perms: EDITOR, body })
    expect(label.status).toBe(201)
    const dup = await call('POST', '/collections/labels', { perms: EDITOR, body })
    expect(dup.status).toBe(409)
    expect(dup.body.error.details).toEqual({ locale: null, entryId: label.body.id })
  })
})
