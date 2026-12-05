import { deflateSync } from 'node:zlib'
import { CLIENT_KDF, deriveClientKey } from '@nilpress/core/shared'
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from '@playwright/test'

/**
 * Browser smoke of the admin against a running site (the playground by default).
 * Needs only an owner account: it creates its own fixtures through the API.
 *
 * Required content shape (the playground and the starter have it):
 * - a `projects` collection, localized, with item route `/projects/:slug`, a localized `title`,
 *   a localized `slug`, an `images` field, a rich-text field labelled "Story" and a single
 *   relation labelled "Category" to a `categories` collection (localized `name`);
 * - optional: a `theme` singleton with a color option labelled "Accent colour" (step 6 runs
 *   only then), and a form named `quote-request` with `name`, `phone` and `message` fields and
 *   an attachments field (step 7b runs only then).
 * With NILPRESS_SMOKE_URL set, NILPRESS_SMOKE_EMAIL and NILPRESS_SMOKE_PASSWORD are required.
 */
const EMAIL = process.env.NILPRESS_SMOKE_EMAIL ?? 'owner@example.test'
const PASSWORD = process.env.NILPRESS_SMOKE_PASSWORD ?? 'playground-password'

const run = Date.now().toString(36)
const WRITER = { email: `writer-${run}@example.test`, password: 'writer-password-1234' }
const CATEGORY = `Sheds ${run}`
const TITLE_EN = `Garden shed ${run}`
const TITLE_VI = `Nhà kho vườn ${run}`

type Schema = {
  collections: {
    name: string
    singleton: boolean
    fields: { name: string; kind: string; to?: string }[]
  }[]
  forms: { name: string; fields: { name: string; kind: string }[] }[]
}

let context: BrowserContext
let page: Page
let schema: Schema
let origin: string
let entryId = ''

/** A real PNG (a gradient): the browser re-encodes it as WebP before upload. */
function png(width: number, height: number): Buffer {
  const crc = (buf: Buffer): number => {
    let c = ~0
    for (const byte of buf) {
      c ^= byte
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
    return ~c >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // RGB
  const rows = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const at = y * (width * 3 + 1)
    for (let x = 0; x < width; x++) {
      rows[at + 1 + x * 3] = (x * 255) / width
      rows[at + 2 + x * 3] = (y * 255) / height
      rows[at + 3 + x * 3] = 128
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** An API call with the session of `request` (the same origin as the page, so CSRF passes). */
async function api<T = unknown>(
  request: APIRequestContext,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await request.fetch(`/api/v1${path}`, {
    method,
    headers: { origin },
    data: body,
  })
  const text = await res.text()
  return { status: res.status(), body: (text === '' ? null : JSON.parse(text)) as T }
}

/** The key of `password` for the salt the site stores for `email` (what the admin derives). */
async function keyFor(
  request: APIRequestContext,
  email: string,
  password: string,
): Promise<string> {
  const { body } = await api<{ salt: string }>(request, 'POST', '/auth/salt', { email })
  return deriveClientKey(password, body.salt)
}

/** A fresh salt and the key of `password` for it: the credential of a new or reset user. */
async function credentialFor(password: string): Promise<{ salt: string; key: string }> {
  const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(CLIENT_KDF.saltBytes))).toString(
    'base64url',
  )
  return { salt, key: await deriveClientKey(password, salt) }
}

async function signIn(target: Page, email: string, password: string): Promise<void> {
  await target.goto('/admin/')
  await target.getByLabel('Email').fill(email)
  await target.getByLabel('Password').fill(password)
  await target.getByRole('button', { name: 'Sign in' }).click()
  await expect(target.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible()
}

/** The tab of a language, with its status word in the name. */
const langTab = (target: Page, code: string) =>
  target.getByRole('tab', { name: new RegExp(`^${code} `) })

const toast = (target: Page, text: string | RegExp) =>
  target.getByRole('status').filter({ hasText: text })

test.describe.configure({ mode: 'serial' })

/** A browser context on the site under test. */
function newContext(browser: Browser, baseURL: string | undefined): Promise<BrowserContext> {
  return browser.newContext(baseURL === undefined ? {} : { baseURL })
}

test.beforeAll(async ({ browser, baseURL }) => {
  if (
    process.env.NILPRESS_SMOKE_URL !== undefined &&
    (process.env.NILPRESS_SMOKE_EMAIL === undefined ||
      process.env.NILPRESS_SMOKE_PASSWORD === undefined)
  ) {
    throw new Error(
      'NILPRESS_SMOKE_URL is set: NILPRESS_SMOKE_EMAIL and NILPRESS_SMOKE_PASSWORD are required',
    )
  }
  origin = new URL(baseURL ?? 'http://localhost:8787').origin
  context = await newContext(browser, baseURL)
  // Fail fast when the site lacks the content shape the smoke needs (see the top of this file).
  // A separate context: the tests start signed out.
  const probe = await newContext(browser, baseURL)
  const auth = await api(probe.request, 'POST', '/auth/login', {
    email: EMAIL,
    key: await keyFor(probe.request, EMAIL, PASSWORD),
  })
  if (auth.status !== 200) {
    throw new Error(
      `The smoke account cannot sign in (status ${auth.status}): check the credentials`,
    )
  }
  schema = (await (await probe.request.get('/api/v1/admin/schema')).json()) as Schema
  await probe.close()
  const projects = schema.collections.find((c) => c.name === 'projects' && !c.singleton)
  if (projects === undefined) {
    throw new Error(
      'The site has no `projects` collection: see the required shape in smoke.spec.ts',
    )
  }
  const relation = projects.fields.find((f) => f.kind === 'relation' && f.to === 'categories')
  if (relation === undefined) {
    throw new Error('`projects` has no relation to `categories`: see smoke.spec.ts')
  }
  page = await context.newPage()
})

test.afterAll(async () => {
  await context.close()
})

test('1. /admin/ headers and deep links', async ({ request }) => {
  for (const path of ['/admin/', '/admin/content/projects/abc']) {
    const res = await request.get(path)
    expect(res.status(), path).toBe(200)
    const csp = res.headersArray().filter((h) => h.name.toLowerCase() === 'content-security-policy')
    expect(csp, `${path} CSP exactly once`).toHaveLength(1)
    expect(csp[0]?.value).toContain("default-src 'self'")
    expect(res.headers()['x-robots-tag']).toContain('noindex')
    expect(res.headers()['cache-control']).toContain('no-store')
  }
  // A deep link signed out lands on the sign-in form, which remembers where it was going, and
  // a reload keeps that route.
  await page.goto('/admin/content/projects/abc')
  await expect(page.getByLabel('Email')).toBeVisible()
  // The app replaces the URL as it shows the form: wait for it rather than racing it.
  await expect(page).toHaveURL(/\/admin\/login\?/)
  const landed = page.url()
  expect(new URL(landed).pathname).toBe('/admin/login')
  expect(new URL(landed).searchParams.get('next')).toBe('/admin/content/projects/abc')
  await page.reload()
  await expect(page.getByLabel('Email')).toBeVisible()
  expect(page.url()).toBe(landed)
})

test('2. sign in shows the dashboard', async () => {
  await signIn(page, EMAIL, PASSWORD)
  await expect(page.getByRole('region', { name: 'Recently edited' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Your site' })).toBeVisible()
  // A deep link reloads to the same route, signed in.
  await page.goto('/admin/settings/redirects')
  await page.reload()
  expect(new URL(page.url()).pathname).toBe('/admin/settings/redirects')
  await expect(page.getByRole('heading', { name: 'Redirects', level: 1 })).toBeVisible()
  // Fixtures through the API: a category, a writer role (no publish) and a user holding it.
  const category = await api<{ id: string; updatedAt: string }>(
    context.request,
    'POST',
    '/collections/categories',
    { locales: { en: { name: CATEGORY } } },
  )
  expect(category.status, JSON.stringify(category.body)).toBe(201)
  const published = await api(
    context.request,
    'POST',
    `/collections/categories/${category.body.id}/publish`,
    { locales: ['en'], expectedUpdatedAt: category.body.updatedAt },
  )
  expect(published.status, JSON.stringify(published.body)).toBe(200)
  const role = await api(context.request, 'POST', '/roles', {
    id: 'content-writer',
    name: 'Content writer',
    permissions: ['projects.create', 'projects.update', 'categories.update'],
  })
  if (role.status === 409) {
    await api(context.request, 'PATCH', '/roles/content-writer', {
      permissions: ['projects.create', 'projects.update', 'categories.update'],
    })
  } else {
    expect(role.status, JSON.stringify(role.body)).toBe(201)
  }
  const user = await api(context.request, 'POST', '/users', {
    email: WRITER.email,
    credential: await credentialFor(WRITER.password),
    currentKey: await keyFor(context.request, EMAIL, PASSWORD),
    name: 'Smoke writer',
    roles: ['content-writer'],
  })
  expect(user.status, JSON.stringify(user.body)).toBe(201)
})

test('3. create, translate and publish a project', async () => {
  await page.goto('/admin/content/projects/new')
  await page.getByRole('textbox', { name: /^Title/ }).fill(TITLE_EN)
  await expect(page.getByRole('textbox', { name: /^Slug/ })).toHaveValue(`garden-shed-${run}`)

  // A relation: pick the category.
  const category = page.getByRole('combobox', { name: 'Category' })
  await category.click()
  await category.fill(CATEGORY)
  await page.getByRole('option', { name: new RegExp(CATEGORY) }).click()

  // A photo: a real PNG is re-encoded as WebP by the browser, then uploaded with a ticket (one
  // PUT per variant) and completed.
  await page.getByRole('button', { name: 'Add photos' }).click()
  const picker = page.getByRole('dialog', { name: 'Choose photos' })
  await picker.getByRole('button', { name: 'Upload' }).click()
  const upload = page.waitForResponse(
    (r) =>
      /\/api\/v1\/media\/uploads\/[^/]+\/complete$/.test(new URL(r.url()).pathname) &&
      r.request().method() === 'POST' &&
      r.ok(),
  )
  await picker
    .locator('input[type=file]')
    .setInputFiles({ name: 'shed.png', mimeType: 'image/png', buffer: png(600, 400) })
  const uploaded = (await (await upload).json()) as {
    variants?: { url: string; mime?: string }[]
    url: string
  }
  expect(JSON.stringify(uploaded)).toMatch(/webp/)
  await picker.getByRole('button', { name: /^Add 1 photo$/ }).click()
  await expect(picker).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Remove shed.webp' })).toBeVisible()

  // Rich text with a link.
  const story = page.getByRole('textbox', { name: 'Story' })
  await story.click()
  await page.keyboard.type('A small garden shed, rebuilt as a studio.')
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Control+K')
  const linkDialog = page.getByRole('dialog', { name: 'Add link' })
  await linkDialog.getByRole('textbox', { name: 'Address' }).fill('/projects')
  await linkDialog.getByRole('button', { name: 'Add link' }).click()
  await expect(story.locator('a[href="/projects"]')).toHaveCount(1)

  await page.getByRole('button', { name: 'Save & publish EN' }).click()
  await expect(toast(page, /Published/)).toBeVisible()
  await expect(page).toHaveURL(/\/admin\/content\/projects\/[a-z0-9]+$/)
  entryId = new URL(page.url()).pathname.split('/').pop() ?? ''
  expect(entryId).not.toBe('new')

  // Translate.
  await langTab(page, 'VI').click()
  await page.getByRole('textbox', { name: /^Tiêu đề|^Title/ }).fill(TITLE_VI)
  await page.getByRole('button', { name: 'Save & publish VI' }).click()
  await expect(toast(page, /Published/).first()).toBeVisible()
  await expect(langTab(page, 'EN')).toContainText('Published')
  await expect(langTab(page, 'VI')).toContainText('Published')
})

test('4. preview shows the draft, the live page shows the published title', async () => {
  const draft = `${TITLE_VI} (draft)`
  await langTab(page, 'VI').click()
  const title = page.getByRole('textbox', { name: /^Tiêu đề|^Title/ })
  await title.fill(draft)
  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect(toast(page, 'Draft saved.')).toBeVisible()
  // Let the toast go, so step 5 cannot mistake it for its own.
  await expect(toast(page, 'Draft saved.')).toHaveCount(0, { timeout: 15_000 })

  const popup = page.waitForEvent('popup')
  await page.getByRole('link', { name: 'Preview' }).first().click()
  const preview = await popup
  await preview.waitForLoadState()
  expect(new URL(preview.url()).origin).toBe(origin)
  await expect(preview.locator('body')).toContainText(draft)
  await preview.close()

  const livePage = page.waitForEvent('popup')
  await page.getByRole('link', { name: 'View live page' }).click()
  const liveTab = await livePage
  await liveTab.waitForLoadState()
  await expect(liveTab.locator('body')).toContainText(TITLE_VI)
  await expect(liveTab.locator('body')).not.toContainText(draft)
  await liveTab.close()
})

test('5. an expired session signs in again without losing typed text', async () => {
  await langTab(page, 'EN').click()
  const title = page.getByRole('textbox', { name: /^Title/ })
  const typed = `${TITLE_EN} typed`
  await title.fill(typed)
  await expect(toast(page, 'Draft saved.')).toHaveCount(0)
  await context.clearCookies()
  await page.getByRole('button', { name: 'Save draft' }).click()
  const dialog = page.getByRole('dialog', { name: 'Sign in again' })
  await expect(dialog).toBeVisible()
  await dialog.getByLabel('Email').fill(EMAIL)
  await dialog.getByLabel('Password').fill(PASSWORD)
  await dialog.getByRole('button', { name: 'Sign in' }).click()
  await expect(toast(page, 'Draft saved.')).toBeVisible()
  await expect(dialog).toHaveCount(0)
  await expect(title).toHaveValue(typed)
  // The retried save really stored the typed title (read with the page's fresh cookies).
  const stored = await api<{ locales: { en?: { title?: string } } }>(
    context.request,
    'GET',
    `/collections/projects/${entryId}?version=draft`,
  )
  expect(stored.status).toBe(200)
  expect(stored.body.locales.en?.title).toBe(typed)
})

test('6. theme options: the first save changes the home page', async () => {
  test.skip(
    !schema.collections.some((c) => c.name === 'theme' && c.singleton),
    'the schema lists no theme singleton',
  )
  const accent = '#1a7f5a'
  await page.goto('/admin/settings/theme')
  const field = page.getByRole('textbox', { name: /^Accent colou?r/ })
  await field.fill(accent)
  await page.getByRole('button', { name: /^Save & publish/ }).click()
  await expect(toast(page, /Theme options published/)).toBeVisible()
  await expect
    .poll(
      async () => {
        const res = await context.request.get(`/?t=${Date.now()}`)
        return (await res.text()).toLowerCase()
      },
      { timeout: 90_000, intervals: [2_000] },
    )
    .toContain(accent)
})

test('7. a redirect', async () => {
  await page.goto('/admin/settings/redirects')
  // The empty state renders a second "Add redirect" once the list loads empty; the header's is always there.
  await page.locator('header').getByRole('button', { name: 'Add redirect' }).click()
  const from = `/old-shed-${run}`
  await page.getByLabel('From').fill(from)
  await page.getByRole('textbox', { name: 'To', exact: true }).fill('/projects')
  await page.getByRole('button', { name: 'Save redirect' }).click()
  await expect(toast(page, 'Redirect saved.')).toBeVisible()
  await expect(page.getByText(from).first()).toBeVisible()
  const hop = await context.request.get(from, { maxRedirects: 0 })
  expect(hop.status()).toBe(301)
})

test('7b. a public form submission with a photo reaches the inbox', async () => {
  const form = schema.forms.find((f) => f.name === 'quote-request')
  test.skip(form === undefined, 'the schema lists no form')
  const files = form?.fields.find((f) => f.kind === 'attachments')?.name ?? 'photos'
  const sender = `Smoke ${run}`
  const bytes = png(64, 48)
  // Attachments go through a ticketed upload: a ticket, the bytes, then the JSON post.
  const issued = await context.request.post('/forms/quote-request/uploads', {
    headers: { origin },
    data: { files: [{ field: files, filename: 'site.png', size: bytes.length }] },
  })
  expect(issued.status(), await issued.text()).toBe(201)
  const ticket = (await issued.json()) as {
    ticket: string
    files: { field: string; n: number; url: string }[]
  }
  const slot = ticket.files[0]
  expect(slot).toBeDefined()
  const put = await context.request.put(slot?.url ?? '', {
    headers: { origin, 'x-nilpress-ticket': ticket.ticket },
    data: bytes,
  })
  expect(put.status(), await put.text()).toBeLessThan(300)
  const post = await context.request.post('/forms/quote-request', {
    headers: { origin },
    data: {
      name: sender,
      phone: '0901234567',
      message: 'Please quote a shed conversion.',
      _attachments: ticket.ticket,
    },
    maxRedirects: 0,
  })
  expect(post.status(), await post.text()).toBe(201)
  await page.goto('/admin/forms/quote-request')
  await page.getByText(sender).first().click()
  await expect(page.getByRole('dialog').getByRole('heading', { name: sender })).toBeVisible()
  await expect(page.getByRole('dialog').getByText(/site\.png/)).toBeVisible()
})

test('8. a writer submits for review and cannot publish', async ({ browser, baseURL }) => {
  const writerContext = await newContext(browser, baseURL)
  const writer = await writerContext.newPage()
  try {
    await signIn(writer, WRITER.email, WRITER.password)
    await writer.goto('/admin/content/projects/new')
    await writer.getByRole('textbox', { name: /^Title/ }).fill(`Writer draft ${run}`)
    await expect(writer.getByRole('button', { name: /^Save & publish/ })).toHaveCount(0)
    await writer.getByRole('button', { name: 'Submit for review' }).click()
    await expect(toast(writer, /Sent for review/)).toBeVisible()
    await writer.goto('/admin/')
    await expect(writer.getByRole('region', { name: 'Sent for review' })).toContainText(
      `Writer draft ${run}`,
    )
  } finally {
    await writerContext.close()
  }
})

test('9. IME composition keeps the text and derives the slug', async () => {
  await page.goto('/admin/content/projects/new')
  const title = page.getByRole('textbox', { name: /^Title/ })
  await title.click()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: 'D', selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.imeSetComposition', { text: 'Đèn', selectionStart: 3, selectionEnd: 3 })
  await expect(title).toHaveValue('Đèn')
  await cdp.send('Input.insertText', { text: 'Đèn' })
  await expect(title).toHaveValue('Đèn')
  await expect(page.getByRole('textbox', { name: /^Slug/ })).toHaveValue('den')
})

const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)

for (const [width, height] of [
  [1920, 1080],
  [2560, 1440],
] as const) {
  test(`9b. ${width}px: the list fills the width, the editor has its preview column, nothing scrolls sideways`, async () => {
    await page.setViewportSize({ width, height })
    await page.goto('/admin/content/projects')
    const table = page.getByRole('table')
    await expect(table).toBeVisible()
    const box = await table.evaluate((el) => {
      const panel = document.querySelector('.qv')?.getBoundingClientRect()
      return {
        right: el.getBoundingClientRect().right,
        room: document.documentElement.clientWidth,
        panel: panel === undefined ? null : { left: panel.left, right: panel.right },
        columns: [...el.querySelectorAll('thead th')].map((th) => ({
          text: th.textContent ?? '',
          width: th.getBoundingClientRect().width,
        })),
      }
    })
    // No page max-width: the table reaches the docked quick view (List B, from 1600px), which
    // reaches the viewport's edge (minus scrollbar); the table's right edge is within 40px of it.
    expect(box.panel).not.toBeNull()
    expect(box.room - (box.panel?.right ?? 0)).toBeLessThanOrEqual(1)
    expect((box.panel?.left ?? 0) - box.right).toBeLessThanOrEqual(40)
    expect((box.panel?.left ?? 0) - box.right).toBeGreaterThanOrEqual(0)
    const widest = box.columns.reduce((a, b) => (b.width > a.width ? b : a))
    expect(widest.text).toBe('Title')
    expect(await sideways()).toBeLessThanOrEqual(0)

    await page.goto(`/admin/content/projects/${entryId}`)
    await expect(page.getByRole('tablist', { name: 'Content language' })).toBeVisible()
    expect(await sideways()).toBeLessThanOrEqual(0)
    // Editor B: a search-preview column between the form and the rail, with no empty band
    // between the form's content and the column, nor between the columns.
    const ctx = page.getByRole('complementary', { name: 'How this page appears' })
    await expect(ctx).toBeVisible()
    const bands = await page.evaluate(() => {
      const form = document.querySelector('.editor__form') as HTMLElement
      const right = Math.max(
        ...[...form.querySelectorAll('.tabs, .field, .sect__head')]
          .filter((el) => (el as HTMLElement).offsetParent !== null)
          .map((el) => el.getBoundingClientRect().right),
      )
      const ctxBox = (document.querySelector('.editor__ctx') as HTMLElement).getBoundingClientRect()
      const rail = (document.querySelector('.editor__rail') as HTMLElement).getBoundingClientRect()
      return {
        formToCtx: ctxBox.left - right,
        ctxToRail: rail.left - ctxBox.right,
        railToEdge: document.documentElement.clientWidth - rail.right,
      }
    })
    expect(bands.formToCtx).toBeGreaterThanOrEqual(0)
    expect(bands.formToCtx).toBeLessThanOrEqual(48)
    expect(Math.abs(bands.ctxToRail)).toBeLessThanOrEqual(1)
    expect(bands.railToEdge).toBeLessThanOrEqual(1)
    // The preview is rendered once, in the column, and is on screen without scrolling.
    await expect(page.locator('.serp')).toHaveCount(1)
    if (width === 1920) await expect(ctx.locator('.serp')).toBeInViewport({ ratio: 1 })

    // Singletons without search appearance: no column, the form fills.
    const hasTheme = schema.collections.some((c) => c.name === 'theme' && c.singleton)
    for (const path of ['/admin/settings/site', ...(hasTheme ? ['/admin/settings/theme'] : [])]) {
      await page.goto(path)
      await expect(page.locator('.editor__form')).toBeVisible()
      await expect(page.locator('.editor__ctx')).toHaveCount(0)
      expect(await sideways()).toBeLessThanOrEqual(0)
    }

    await page.goto('/admin/')
    await expect(page.getByRole('heading', { name: 'Your site' })).toBeVisible()
    expect(await sideways()).toBeLessThanOrEqual(0)
    if (width >= 1800) {
      const tops = await page.evaluate(() =>
        [
          ...document.querySelectorAll(
            '.dash > .panel:not(.dash__site), .dash > .dash__col > .panel',
          ),
        ]
          .filter((el) => !el.classList.contains('dash__site'))
          .map((el) => Math.round(el.getBoundingClientRect().top)),
      )
      expect(tops).toHaveLength(4)
      expect(new Set(tops).size).toBe(1)
    }
  })
}

test('9d. 1920px: the list quick view shows a selected row and Enter opens it', async () => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.goto('/admin/content/projects')
  const qv = page.getByRole('complementary', { name: 'Quick view' })
  // Nothing selected: the collection at a glance, with counts that link to filtered lists.
  await expect(qv.getByRole('heading', { name: 'Projects at a glance' })).toBeVisible()
  const notLive = qv.getByRole('link', { name: /^Changes not live yet\s*\d+$/ })
  await expect(notLive).toBeVisible()
  expect(await notLive.getAttribute('href')).toBe('/admin/content/projects?status=unpublished')
  await expect(qv.getByRole('link', { name: /^Published, nothing pending\s*\d+$/ })).toBeVisible()

  // A click selects the row (the URL keeps it); the panel shows its title and status.
  const title = `${TITLE_EN} typed`
  const link = page.getByRole('table').getByRole('link', { name: title })
  await link.click()
  await expect(page).toHaveURL(new RegExp(`/admin/content/projects\\?selected=${entryId}$`))
  await expect(link).toHaveAttribute('aria-current', 'true')
  await expect(qv.getByRole('heading', { level: 2, name: title })).toBeVisible()
  const status = qv.locator('.loc-status')
  await expect(status).toContainText('ENChanged')
  await expect(status).toContainText('VIChanged')
  await expect(qv.getByRole('button', { name: 'Publish EN + VI' })).toBeVisible()
  await expect(qv.getByRole('link', { name: 'Open' })).toHaveAttribute(
    'href',
    `/admin/content/projects/${entryId}`,
  )
  expect(await sideways()).toBeLessThanOrEqual(0)

  // Reload keeps the selection; Enter on the row opens the editor; Back returns to it.
  await page.reload()
  await expect(qv.getByRole('heading', { level: 2, name: title })).toBeVisible()
  await link.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`/admin/content/projects/${entryId}$`))
  await expect(page.getByRole('tablist', { name: 'Content language' })).toBeVisible()
  await page.goBack()
  await expect(qv.getByRole('heading', { level: 2, name: title })).toBeVisible()

  // The review queue: the writer's request, with who sent it and Publish.
  await page.goto('/admin/reviews')
  await page
    .getByRole('table')
    .getByRole('link', { name: `Writer draft ${run}` })
    .click()
  await expect(page).toHaveURL(/\/admin\/reviews\?selected=projects%3A/)
  await expect(qv.getByRole('heading', { level: 2, name: `Writer draft ${run}` })).toBeVisible()
  await expect(qv.getByText('In review', { exact: true })).toBeVisible()
  await expect(qv.getByRole('button', { name: 'Publish EN' })).toBeVisible()
})

test('9c. a 1100px viewport has no sideways scroll on the list', async () => {
  await page.setViewportSize({ width: 1100, height: 800 })
  await page.goto('/admin/content/projects')
  await expect(page.getByRole('table')).toBeVisible()
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
})

test('10. a phone viewport has no sideways scroll and keeps the action bar', async () => {
  await page.setViewportSize({ width: 360, height: 780 })
  await page.goto(`/admin/content/projects/${entryId}`)
  await expect(page.getByRole('tablist', { name: 'Content language' })).toBeVisible()
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await expect(page.getByRole('group', { name: 'Entry actions' })).toBeInViewport()
  await expect(page.getByRole('button', { name: /^Save & publish/ })).toBeInViewport()
  await page.getByRole('button', { name: 'Open menu' }).click()
  await expect(
    page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Projects' }),
  ).toBeVisible()
})
