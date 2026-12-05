import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app'
import { RoleStore } from '../src/auth/roles'
import { SESSION_COOKIE } from '../src/auth/sessions'
import { UserStore } from '../src/auth/users'
import { defineConfig } from '../src/content/define'
import { resolveConfig } from '../src/content/resolve'
import type { DomainEvent } from '../src/events/types'
import { definePlugin } from '../src/plugins/define'
import { createAuthenticator } from './helpers/authenticator'
import { TEST_SALT, testCredential, testKey } from './helpers/credentials'
import { resetContent } from './helpers/db'
import { testConfig } from './helpers/fixture'

const SITE = 'https://example.test'
const AUTH = '/api/v1/auth'
const PK = `${AUTH}/passkeys`
const PASSWORD = 'correct-horse-battery'
/** Users here have `PASSWORD`, stored with `TEST_SALT`; `KEY` is what a client derives. */
const CREDENTIAL = await testCredential(PASSWORD)
const KEY = CREDENTIAL.key
const EMAIL = 'owner@example.test'

const seen: DomainEvent[] = []
const capture = definePlugin({
  name: 'capture',
  hooks: {
    'auth.login': async (e) => void seen.push(e),
    'auth.logout': async (e) => void seen.push(e),
    'user.changed': async (e) => void seen.push(e),
    'role.changed': async (e) => void seen.push(e),
    'token.changed': async (e) => void seen.push(e),
    'redirect.changed': async (e) => void seen.push(e),
  },
})

// Hooks run in the request on the paid platform; on free they are queued for the cron.
const input = defineConfig({
  ...testConfig,
  platform: 'paid',
  plugins: [capture],
})
const cfg = resolveConfig(input)
const now = () => new Date().toISOString()
const app = createApp(input, {
  now,
  authProviders: [
    {
      name: 'magic',
      routes(sub, { startSession }) {
        sub.post('/go', (c) => startSession(c, c.req.query('user') ?? ''))
      },
    },
  ],
})

type Req = { method?: string; cookie?: string; body?: unknown }
// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely
type Res = { status: number; body: any; headers: Headers }

/** A request after which the after-response flush has finished. */
async function send(path: string, req: Req = {}): Promise<Res> {
  const method = req.method ?? 'GET'
  const headers: Record<string, string> = {}
  if (method !== 'GET') headers.origin = SITE
  if (req.cookie !== undefined) headers.cookie = `${SESSION_COOKIE}=${req.cookie}`
  let body: string | null = null
  if (req.body !== undefined) {
    body = JSON.stringify(req.body)
    headers['content-type'] = 'application/json'
  }
  const ctx = createExecutionContext()
  const res = await app.request(path, { method, headers, body }, env, ctx)
  const text = await res.text()
  await waitOnExecutionContext(ctx)
  return { status: res.status, body: text === '' ? null : JSON.parse(text), headers: res.headers }
}

const post = (path: string, req: Req = {}) => send(path, { method: 'POST', ...req })
const cookieOf = (res: Res) =>
  new RegExp(`^${SESSION_COOKIE}=([^;]+);`).exec(res.headers.get('set-cookie') ?? '')?.[1] as string

let ownerId: string
let cookie: string

/** Events since the last call. */
function drain(): DomainEvent[] {
  return seen.splice(0)
}

beforeEach(async () => {
  await resetContent(env.DB, cfg)
  await new RoleStore(env.DB, now).seedBuiltins()
  ownerId = (
    await new UserStore(env.DB, cfg.auth, now).create({
      email: EMAIL,
      credential: CREDENTIAL,
      roles: ['owner'],
    })
  ).id
  const login = await post(`${AUTH}/login`, { body: { email: EMAIL, key: KEY } })
  cookie = cookieOf(login)
  drain()
})

describe('sign-in events', () => {
  it('emits auth.login with method password, and nothing for a failed login', async () => {
    const bad = await post(`${AUTH}/login`, {
      body: { email: EMAIL, key: await testKey('wrong-wrong-wrong') },
    })
    expect(bad.status).toBe(401)
    expect(drain()).toEqual([])

    await post(`${AUTH}/login`, { body: { email: EMAIL, key: KEY } })
    expect(drain()).toEqual([{ type: 'auth.login', userId: ownerId, method: 'password' }])
  })

  it('emits auth.login with method passkey', async () => {
    const auth = await createAuthenticator({ alg: -7, rpId: 'example.test', origin: SITE })
    const options = await post(`${PK}/register/options`, {
      cookie,
      body: { currentKey: KEY },
    })
    const { response } = await auth.makeCredential(options.body.challenge)
    expect((await post(`${PK}/register/verify`, { cookie, body: { response } })).status).toBe(201)
    expect(drain()).toEqual([
      { type: 'user.changed', id: ownerId, actor: ownerId, action: 'passkey.create' },
    ])

    const challenge = (await post(`${PK}/login/options`)).body.challenge
    const login = await post(`${PK}/login/verify`, {
      body: await auth.getAssertion(challenge, { counter: 1 }),
    })
    expect(login.status).toBe(200)
    expect(drain()).toEqual([{ type: 'auth.login', userId: ownerId, method: 'passkey' }])

    expect((await send(`${PK}/${auth.credentialId}`, { method: 'DELETE', cookie })).status).toBe(
      204,
    )
    expect(drain()).toEqual([
      { type: 'user.changed', id: ownerId, actor: ownerId, action: 'passkey.delete' },
    ])
  })

  it('emits auth.login with the provider name for a provider sign-in', async () => {
    const res = await post(`${AUTH}/magic/go?user=${ownerId}`)
    expect(res.status).toBe(200)
    expect(drain()).toEqual([{ type: 'auth.login', userId: ownerId, method: 'magic' }])
    expect((await post(`${AUTH}/magic/go?user=nobody`)).status).toBe(401)
    expect(drain()).toEqual([])
  })

  it('emits auth.logout', async () => {
    await post(`${AUTH}/logout`, { cookie })
    expect(drain()).toEqual([{ type: 'auth.logout', userId: ownerId }])
    await post(`${AUTH}/logout`)
    expect(drain()).toEqual([])
  })
})

describe('account events', () => {
  it('emits user.changed password', async () => {
    const res = await post(`${AUTH}/password`, {
      cookie,
      body: {
        currentKey: KEY,
        newSalt: TEST_SALT,
        newKey: await testKey('another-long-password'),
      },
    })
    expect(res.status).toBe(204)
    expect(drain()).toEqual([
      { type: 'user.changed', id: ownerId, actor: ownerId, action: 'password' },
    ])
    const bad = await post(`${AUTH}/password`, {
      cookie,
      body: {
        currentKey: await testKey('nope-nope-nope'),
        newSalt: TEST_SALT,
        newKey: await testKey('yet-another-password'),
      },
    })
    expect(bad.status).toBe(401)
    expect(drain()).toEqual([])
  })

  it('emits token.changed for create and revoke', async () => {
    const created = await post(`${AUTH}/tokens`, {
      cookie,
      body: { name: 'ci', permissions: ['projects.read'], currentKey: KEY },
    })
    expect(created.status).toBe(201)
    const id = created.body.record.id
    expect(drain()).toEqual([{ type: 'token.changed', id, actor: ownerId, action: 'create' }])
    expect((await send(`${AUTH}/tokens/${id}`, { method: 'DELETE', cookie })).status).toBe(204)
    expect(drain()).toEqual([{ type: 'token.changed', id, actor: ownerId, action: 'revoke' }])
  })
})

describe('admin events', () => {
  it('emits user.changed for create, update, reset and delete', async () => {
    const created = await post('/api/v1/users', {
      cookie,
      body: {
        email: 'new@example.test',
        credential: CREDENTIAL,
        currentKey: KEY,
        roles: ['editor'],
      },
    })
    expect(created.status).toBe(201)
    const id = created.body.id
    const event = (action: string) => ({ type: 'user.changed', id, actor: ownerId, action })
    expect(drain()).toEqual([event('create')])

    const patch = (body: unknown) => send(`/api/v1/users/${id}`, { method: 'PATCH', cookie, body })
    expect((await patch({ name: 'New' })).status).toBe(200)
    expect(drain()).toEqual([event('update')])
    const reset = { credential: await testCredential('brand-new-password'), currentKey: KEY }
    expect((await patch(reset)).status).toBe(200)
    expect(drain()).toEqual([event('update')])
    expect((await patch({ roles: ['nope'] })).status).toBeGreaterThanOrEqual(400)
    expect(drain()).toEqual([])

    expect((await send(`/api/v1/users/${id}`, { method: 'DELETE', cookie })).status).toBe(204)
    expect(drain()).toEqual([event('delete')])
  })

  it('emits role.changed for create, update and delete', async () => {
    const created = await post('/api/v1/roles', {
      cookie,
      body: { id: 'writer', name: 'Writer', permissions: ['projects.read'] },
    })
    expect(created.status).toBe(201)
    const event = (action: string) => ({
      type: 'role.changed',
      id: 'writer',
      actor: ownerId,
      action,
    })
    expect(drain()).toEqual([event('create')])
    const patched = await send('/api/v1/roles/writer', {
      method: 'PATCH',
      cookie,
      body: { name: 'Writers' },
    })
    expect(patched.status).toBe(200)
    expect(drain()).toEqual([event('update')])
    expect((await send('/api/v1/roles/writer', { method: 'DELETE', cookie })).status).toBe(204)
    expect(drain()).toEqual([event('delete')])
  })
})

describe('redirect events', () => {
  it('emits redirect.changed for put and delete', async () => {
    const from = encodeURIComponent('/old')
    const put = await send(`/api/v1/redirects/${from}`, {
      method: 'PUT',
      cookie,
      body: { to: '/new', code: 301 },
    })
    expect(put.status).toBe(200)
    expect(drain()).toEqual([
      { type: 'redirect.changed', from: put.body.from, actor: ownerId, action: 'put' },
    ])
    expect((await send(`/api/v1/redirects/${from}`, { method: 'DELETE', cookie })).status).toBe(204)
    expect(drain()).toEqual([
      { type: 'redirect.changed', from: put.body.from, actor: ownerId, action: 'delete' },
    ])
    expect((await send(`/api/v1/redirects/${from}`, { method: 'DELETE', cookie })).status).toBe(404)
    expect(drain()).toEqual([])
  })
})
