import { env } from 'cloudflare:test'
import {
  allTablesFor,
  type createApp,
  ddlFor,
  isAuxTable,
  MediaStore,
  RoleStore,
  resolveConfig,
  SESSION_COOKIE,
  SessionStore,
  UserStore,
} from '@nilpress/core'
import input from '../../nilpress.config'

export const SITE = 'https://www.example.com'
export const config = resolveConfig(input)

/** The asset manifest `nilpress build` would write for the theme's two assets. */
export const MANIFEST = {
  'starter/site.css': 'starter/site.0123456789ab.css',
  'starter/forms.js': 'starter/forms.0123456789ab.js',
  'nilpress/forms.js': 'nilpress/forms.0123abcd.js',
}

let t = Date.UTC(2026, 10, 28)
export const now = () => {
  t += 1000
  return new Date(t).toISOString()
}

/**
 * Create the schema (idempotent; the aux tables in DB_AUX, the others in DB) and delete every row
 * and every stored object.
 */
export async function resetSite(): Promise<void> {
  for (const [db, aux] of [
    [env.DB, false],
    [env.DB_AUX, true],
  ] as const) {
    const tables = allTablesFor(config).filter((t) => isAuxTable(t.name) === aux)
    await db.batch(tables.flatMap(ddlFor).map((sql) => db.prepare(sql)))
    await db.batch(tables.map((table) => db.prepare(`DELETE FROM ${table.name}`)))
  }
  for (const bucket of [env.MEDIA, env.FORM_FILES]) {
    const { objects } = await bucket.list()
    if (objects.length > 0) await bucket.delete(objects.map((o) => o.key))
  }
}

// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely
export type Json = any

/** A caller of the app's JSON API, signed in as an owner. */
export type Api = (method: string, path: string, body?: unknown) => Promise<Json>

export async function ownerApi(app: ReturnType<typeof createApp>): Promise<Api> {
  await new RoleStore(env.DB, now).seedBuiltins()
  const owner = await new UserStore(env.DB, config.auth, now).create({
    email: 'owner@example.test',
    roles: ['owner'],
  })
  const { token } = await new SessionStore(env.DB, config.auth, now).create(owner.id)
  return async (method, path, body) => {
    const headers: Record<string, string> = { cookie: `${SESSION_COOKIE}=${token}`, origin: SITE }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await app.request(
      `${SITE}/api/v1${path}`,
      { method, headers, body: body === undefined ? null : JSON.stringify(body) },
      env,
    )
    const text = await res.text()
    if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${text}`)
    return text === '' ? null : JSON.parse(text)
  }
}

const enc = new TextEncoder()
/** Bytes that sniff as WebP (the media store checks the signature). */
function webp(size = 64): Uint8Array {
  const out = new Uint8Array(size)
  out.set([...enc.encode('RIFF'), 0, 0, 0, 0, ...enc.encode('WEBPVP8 ')])
  return out
}

/** A stored image 1600×900 with an 800 px variant; returns its media id. */
export async function uploadImage(alt: Record<string, string> = {}): Promise<string> {
  const record = await new MediaStore(env.DB, env.MEDIA, config, now).upload(
    {
      kind: 'image',
      width: 1600,
      height: 900,
      filename: 'photo.webp',
      alt,
      variants: [
        { width: 800, bytes: webp() },
        { width: 1600, bytes: webp() },
      ],
    },
    null,
  )
  return record.id
}

const paragraph = (text: string) => ({
  doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
})

export interface Seeded {
  /** English slugs by project key. */
  slugs: Record<'oak' | 'terrazzo' | 'loft' | 'attic', string>
  ids: Record<'oak' | 'terrazzo' | 'loft' | 'attic', string>
  /** Vietnamese slug of the oak project. */
  oakVi: string
}

/**
 * Sample content through the app's own API: site settings, contact details, two categories and
 * four projects published in both languages (oak is featured, has a cover, a gallery and two
 * related projects). Also what a CPU benchmark of the starter can seed.
 */
export async function seedStarter(api: Api): Promise<Seeded> {
  const publish = async (path: string, doc: { updatedAt: string }) =>
    api('POST', `${path}/publish`, { locales: 'all', expectedUpdatedAt: doc.updatedAt })

  const siteDoc = await api('PATCH', '/singletons/site', {
    data: {
      org_type: 'LocalBusiness',
      org: {
        phone: '+84 28 0000 0000',
        email: 'hello@example.com',
        street: '1 Example Street',
        locality: 'Example City',
        country: 'VN',
      },
    },
    locales: {
      en: { name: 'Example Co.', description: 'Kitchens, bathrooms and renovations.' },
      vi: { name: 'Example Co.', description: 'Nhà bếp, phòng tắm và cải tạo nhà.' },
    },
  })
  await publish('/singletons/site', siteDoc)

  const contact = await api('PATCH', '/singletons/contact-info', {
    locales: {
      en: { hours: 'Mon-Fri 8:00-17:00', service_area: 'Example City and nearby towns' },
      vi: { hours: 'Thứ 2 - Thứ 6, 8:00-17:00', service_area: 'Thành phố Ví Dụ và vùng lân cận' },
    },
  })
  await publish('/singletons/contact-info', contact)

  const kitchens = await api('POST', '/collections/categories', {
    locales: { en: { name: 'Kitchens' }, vi: { name: 'Nhà bếp' } },
  })
  await publish(`/collections/categories/${kitchens.id}`, kitchens)

  const make = async (
    en: { title: string; summary: string },
    vi: { title: string; summary: string },
    data: Record<string, unknown>,
  ): Promise<{ id: string; updatedAt: string }> => {
    const doc = await api('POST', '/collections/projects', {
      data: { category: kitchens.id, ...data },
      locales: {
        en: { ...en, body: paragraph(`${en.summary} Finished on schedule.`) },
        vi: { ...vi, body: paragraph(`${vi.summary} Hoàn thành đúng hẹn.`) },
      },
    })
    return doc
  }

  const terrazzo = await make(
    { title: 'Terrazzo bathroom', summary: 'A small bathroom with a walk-in shower.' },
    { title: 'Phòng tắm terrazzo', summary: 'Phòng tắm nhỏ với vòi sen không vách.' },
    {},
  )
  const loft = await make(
    { title: 'Loft kitchen', summary: 'An open kitchen under the roof beams.' },
    { title: 'Bếp gác mái', summary: 'Căn bếp mở dưới những thanh xà mái.' },
    {},
  )
  const attic = await make(
    { title: 'Attic dining room', summary: 'A dining room built into the attic.' },
    { title: 'Phòng ăn trên gác', summary: 'Phòng ăn xây trong gác mái.' },
    {},
  )
  const cover = await uploadImage({ en: 'The finished kitchen' })
  const gallery = [await uploadImage(), await uploadImage()]
  const oak = await make(
    { title: 'Oak kitchen refit', summary: 'New oak cabinets and a quartz worktop.' },
    { title: 'Cải tạo bếp gỗ sồi', summary: 'Tủ gỗ sồi mới và mặt đá thạch anh.' },
    { featured: true, cover, gallery, related: [terrazzo.id, loft.id] },
  )

  for (const project of [terrazzo, loft, attic, oak]) {
    await publish(`/collections/projects/${project.id}`, project)
  }
  return {
    ids: { oak: oak.id, terrazzo: terrazzo.id, loft: loft.id, attic: attic.id },
    slugs: {
      oak: 'oak-kitchen-refit',
      terrazzo: 'terrazzo-bathroom',
      loft: 'loft-kitchen',
      attic: 'attic-dining-room',
    },
    oakVi: 'cai-tao-bep-go-soi',
  }
}

/** The worst-case item `seedWorstItem` adds, and every id it created. */
export interface WorstItem {
  /** The English slug of the worst-case item. */
  slug: string
  /** Every project, category and media id it created, in creation order. */
  ids: string[]
}

/** A rich text body of `paragraphs` paragraphs, with an inline image after every fifth. */
function longBody(paragraphs: number, seed: string, images: string[]) {
  const content: unknown[] = []
  for (let n = 0; n < paragraphs; n++) {
    content.push({
      type: 'paragraph',
      content: [{ type: 'text', text: `Paragraph ${n} of the ${seed} story: oak and quartz.` }],
    })
    if (n % 5 === 4) content.push({ type: 'image', mediaId: images[n % images.length], alt: '' })
  }
  return { doc: { type: 'doc', content } }
}

/**
 * The worst-case item page, after `seedStarter`: a project with a full gallery, a long body in
 * both languages and `relationsPerPage` related projects, each with a cover of its own, a body,
 * a category and two related projects of its own (every fourth with a gallery too).
 */
export async function seedWorstItem(api: Api, count: number): Promise<WorstItem> {
  const ids: string[] = []
  const publish = async (path: string, doc: { updatedAt: string }) =>
    api('POST', `${path}/publish`, { locales: 'all', expectedUpdatedAt: doc.updatedAt })
  const image = async (alt: Record<string, string>) => {
    const id = await uploadImage(alt)
    ids.push(id)
    return id
  }
  const category = await api('POST', '/collections/categories', {
    locales: { en: { name: 'Worst case' }, vi: { name: 'Trường hợp xấu nhất' } },
  })
  ids.push(category.id)
  await publish(`/collections/categories/${category.id}`, category)

  const gallery = [await image({ en: 'Detail one' }), await image({ en: 'Detail two' })]
  const related: string[] = []
  for (let i = 0; i < count; i++) {
    const cover = await image({ en: `Cover ${i}` })
    const doc = await api('POST', '/collections/projects', {
      data: {
        category: category.id,
        cover,
        ...(i % 4 === 0 ? { gallery } : {}),
        related: related.slice(-2),
      },
      locales: {
        en: {
          title: `Related refit ${i}`,
          summary: `Related project ${i}, finished on schedule.`,
          body: longBody(8, `related ${i}`, gallery),
        },
        vi: {
          title: `Dự án liên quan ${i}`,
          summary: `Dự án liên quan ${i}, hoàn thành đúng hẹn.`,
          body: longBody(8, `liên quan ${i}`, gallery),
        },
      },
    })
    ids.push(doc.id)
    await publish(`/collections/projects/${doc.id}`, doc)
    related.push(doc.id)
  }

  const photos: string[] = []
  for (let i = 0; i < 12; i++) photos.push(await image({ en: `Photo ${i}` }))
  const worst = await api('POST', '/collections/projects', {
    data: {
      category: category.id,
      cover: await image({ en: 'The worst-case cover' }),
      gallery: photos,
      related,
    },
    locales: {
      en: {
        title: 'Worst-case refit',
        summary: 'The heaviest project page.',
        body: longBody(20, 'worst', photos),
      },
      vi: {
        title: 'Cải tạo nặng nhất',
        summary: 'Trang dự án nặng nhất.',
        body: longBody(20, 'nặng nhất', photos),
      },
    },
  })
  ids.push(worst.id)
  await publish(`/collections/projects/${worst.id}`, worst)
  return { slug: 'worst-case-refit', ids }
}
