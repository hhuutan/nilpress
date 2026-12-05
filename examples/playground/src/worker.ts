import {
  allTablesFor,
  buildCreateUserStatements,
  createApp,
  ddlFor,
  type NilpressEnv,
  resolveConfig,
} from '@nilpress/core'
import input from './config'

type Env = NilpressEnv & {
  /** `'1'` turns on the playground-only routes (`POST /__seed`). */
  NP_PLAYGROUND?: string
}

/**
 * The sample owner (local playground only), password `playground-password`. Its key is
 * precomputed with `deriveClientKey('playground-password', salt)`: clients derive it at 600,000
 * PBKDF2 iterations, more than workerd's WebCrypto allows, so the Worker cannot.
 */
export const OWNER = {
  email: 'owner@example.test',
  credential: {
    salt: '2DPI_bnj9NH2CBkMg28eOQ',
    key: 'XoscISBWTIJ3xV7CLNxx2VTVQTXK-BuAAi74YGfZRwI',
  },
}

const config = resolveConfig(input)
const app = createApp(input)

// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely
type Json = any

/** A caller of the app's own API, signed in as the owner. */
type Api = (method: string, path: string, body?: unknown) => Promise<Json>

async function signIn(origin: string, env: Env, ctx: ExecutionContext): Promise<Api> {
  const call = async (method: string, path: string, body: unknown, cookie: string | null) => {
    const headers: Record<string, string> = { origin }
    if (cookie !== null) headers.cookie = cookie
    if (body !== undefined) headers['content-type'] = 'application/json'
    const req = new Request(`${origin}${path}`, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
    })
    return app.fetch(req, env, ctx)
  }
  const login = await call(
    'POST',
    '/api/v1/auth/login',
    { email: OWNER.email, key: OWNER.credential.key },
    null,
  )
  if (!login.ok) throw new Error(`seed: sign-in failed (${login.status}): ${await login.text()}`)
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  return async (method, path, body) => {
    const res = await call(method, path, body, cookie)
    const text = await res.text()
    if (!res.ok) throw new Error(`seed: ${method} ${path} failed (${res.status}): ${text}`)
    return text === '' ? null : JSON.parse(text)
  }
}

const paragraph = (text: string) => ({
  doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
})

/** The sample content: two categories, then three projects in three states. */
async function seedContent(api: Api): Promise<void> {
  const kitchens = await api('POST', '/api/v1/collections/categories', {
    locales: { en: { name: 'Kitchens' }, vi: { name: 'Nhà bếp' } },
  })
  const bathrooms = await api('POST', '/api/v1/collections/categories', {
    locales: { en: { name: 'Bathrooms' }, vi: { name: 'Phòng tắm' } },
  })
  for (const category of [kitchens, bathrooms]) {
    await api('POST', `/api/v1/collections/categories/${category.id}/publish`, {
      locales: 'all',
      expectedUpdatedAt: category.updatedAt,
    })
  }

  // Published in both languages.
  const oak = await api('POST', '/api/v1/collections/projects', {
    data: { category: kitchens.id },
    locales: {
      en: {
        title: 'Oak kitchen refit',
        summary: 'New oak cabinets, a quartz worktop and better light in a 1970s kitchen.',
        body: paragraph('We kept the layout and replaced everything else in three weeks.'),
      },
      vi: {
        title: 'Cải tạo bếp gỗ sồi',
        summary: 'Tủ gỗ sồi mới, mặt đá thạch anh và ánh sáng tốt hơn cho căn bếp cũ.',
        body: paragraph('Chúng tôi giữ bố cục cũ và thay mới mọi thứ còn lại trong ba tuần.'),
      },
    },
  })
  await api('POST', `/api/v1/collections/projects/${oak.id}/publish`, {
    locales: 'all',
    expectedUpdatedAt: oak.updatedAt,
  })

  // Published, then changed in English (a draft over the live version).
  const tiles = await api('POST', '/api/v1/collections/projects', {
    data: { category: bathrooms.id },
    locales: {
      en: {
        title: 'Terrazzo bathroom',
        summary: 'A small bathroom with terrazzo tiles and a walk-in shower.',
        body: paragraph('The old bath made way for a walk-in shower and more storage.'),
      },
      vi: {
        title: 'Phòng tắm terrazzo',
        summary: 'Phòng tắm nhỏ lát gạch terrazzo với vòi sen không vách.',
        body: paragraph('Bồn tắm cũ nhường chỗ cho vòi sen và thêm tủ đồ.'),
      },
    },
  })
  const live = await api('POST', `/api/v1/collections/projects/${tiles.id}/publish`, {
    locales: 'all',
    expectedUpdatedAt: tiles.updatedAt,
  })
  await api('PATCH', `/api/v1/collections/projects/${tiles.id}`, {
    expectedUpdatedAt: live.updatedAt,
    locales: {
      en: { summary: 'A small bathroom with terrazzo tiles, a walk-in shower and a heated rail.' },
    },
  })

  // A draft only, waiting for review.
  const loft = await api('POST', '/api/v1/collections/projects', {
    data: { category: kitchens.id },
    locales: {
      en: { title: 'Loft kitchen and dining', summary: 'An open kitchen under the roof beams.' },
      vi: { title: 'Bếp và phòng ăn gác mái', summary: 'Căn bếp mở dưới những thanh xà mái.' },
    },
  })
  await api('POST', `/api/v1/collections/projects/${loft.id}/review`)

  const home = await api('PATCH', '/api/v1/singletons/home', {
    locales: {
      en: {
        headline: 'Renovations, start to finish',
        intro: 'We plan, build and finish kitchens, bathrooms and whole homes.',
      },
      vi: {
        headline: 'Cải tạo nhà, trọn gói',
        intro: 'Chúng tôi thiết kế, thi công và hoàn thiện bếp, phòng tắm và cả ngôi nhà.',
      },
    },
  })
  await api('POST', '/api/v1/singletons/home/publish', {
    locales: 'all',
    expectedUpdatedAt: home.updatedAt,
  })
}

/**
 * `POST /__seed`: creates the tables, the sample owner and the sample content. Idempotent: the
 * tables are created if missing, the owner only when absent, and the content only when there
 * are no projects yet.
 */
async function seed(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const origin = new URL(req.url).origin
  if (req.headers.get('origin') !== origin) return new Response('Forbidden', { status: 403 })

  const ddl = allTablesFor(config).flatMap(ddlFor)
  await env.DB.batch(ddl.map((sql) => env.DB.prepare(sql)))

  const owner = await env.DB.prepare('SELECT id FROM np_users WHERE email = ?')
    .bind(OWNER.email)
    .first()
  if (owner === null) {
    const statements = await buildCreateUserStatements(
      { ...OWNER, name: 'Playground owner', roles: ['owner'] },
      { now: new Date().toISOString() },
    )
    await env.DB.batch(statements.map((s) => env.DB.prepare(s.sql).bind(...s.params)))
  }

  const api = await signIn(origin, env, ctx)
  const projects = await api('GET', '/api/v1/collections/projects?locale=*&version=draft')
  const created = projects.total === 0
  if (created) await seedContent(api)
  await api('POST', '/api/v1/auth/logout')

  return Response.json({ ok: true, owner: owner === null, content: created })
}

export default {
  async fetch(req, env, ctx) {
    if (new URL(req.url).pathname === '/__seed') {
      if (env.NP_PLAYGROUND !== '1' || req.method !== 'POST') {
        return new Response('Not found', { status: 404 })
      }
      return seed(req, env, ctx)
    }
    return app.fetch(req, env, ctx)
  },
} satisfies ExportedHandler<Env>
