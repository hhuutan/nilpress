import { adminHeaders, resolveConfig } from '@nilpress/core'
import { deriveClientKey } from '@nilpress/core/shared'
import { type APIRequestContext, expect, type Page, test } from '@playwright/test'
import input from '../nilpress.config'

/**
 * The starter's own assertions, against `nilpress dev` of this site. Needs an owner account:
 * NILPRESS_SMOKE_URL, NILPRESS_SMOKE_EMAIL and NILPRESS_SMOKE_PASSWORD.
 */
const EMAIL = process.env.NILPRESS_SMOKE_EMAIL
const PASSWORD = process.env.NILPRESS_SMOKE_PASSWORD
const run = Date.now().toString(36)

test('/admin/ carries the admin headers from `_headers`', async ({ request }) => {
  const expected = adminHeaders(resolveConfig(input))
  const res = await request.get('/admin/')
  expect(res.status()).toBe(200)
  for (const name of ['Content-Security-Policy', 'X-Robots-Tag', 'Cache-Control']) {
    const values = res.headersArray().filter((h) => h.name.toLowerCase() === name.toLowerCase())
    expect(
      values.map((h) => h.value),
      name,
    ).toEqual([expected[name]])
  }
  expect(expected['X-Robots-Tag']).toBe('noindex')
  expect(expected['Cache-Control']).toBe('no-store')
})

/** Signs the owner in on `request`; returns a JSON API caller that expects a 2xx answer. */
async function signIn(request: APIRequestContext, baseURL: string | undefined) {
  if (EMAIL === undefined || PASSWORD === undefined) {
    throw new Error('NILPRESS_SMOKE_EMAIL and NILPRESS_SMOKE_PASSWORD are required')
  }
  const origin = new URL(baseURL ?? 'http://localhost:8787').origin
  const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, data?: unknown) => {
    const res = await request.fetch(`/api/v1${path}`, { method, headers: { origin }, data })
    const body = (await res.json()) as Record<string, unknown>
    expect(res.status(), `${method} ${path}: ${JSON.stringify(body)}`).toBeLessThan(300)
    return body
  }
  const { salt } = (await call('POST', '/auth/salt', { email: EMAIL })) as { salt: string }
  await call('POST', '/auth/login', { email: EMAIL, key: await deriveClientKey(PASSWORD, salt) })
  return call
}

/** A 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

test('sends a quote with a photo', async ({ page, request, baseURL }) => {
  const name = `Starter quote ${run}`
  await page.goto('/get-a-quote')
  await page.getByLabel('Your name').fill(name)
  await page.getByLabel('Phone number').fill('0912 345 678')
  // The forms script shows the photo input, which is hidden without JavaScript.
  await page.locator('#q-photos').setInputFiles({
    name: 'kitchen.png',
    mimeType: 'image/png',
    buffer: PNG,
  })
  await page.getByRole('button', { name: 'Send request' }).click()
  await page.waitForURL('**/thanks')

  const call = await signIn(request, baseURL)
  const { items } = (await call('GET', '/forms/quote-request/submissions?limit=20')) as {
    items: { data: { name: string; photos: { mime: string; filename: string }[] } }[]
  }
  const sent = items.find((i) => i.data.name === name)
  expect(sent?.data.photos).toEqual([
    expect.objectContaining({ mime: 'image/png', filename: 'kitchen.png' }),
  ])
})

/** The form-upload requests the page sends, and the Turnstile resets the forms script asks for. */
async function watchQuote(page: Page) {
  // A stand-in widget API: the forms script resets it when a new ticket needs a new token.
  await page.addInitScript(() => {
    const w = window as unknown as { turnstile: { reset(): void }; turnstileResets: number }
    w.turnstileResets = 0
    w.turnstile = {
      reset() {
        w.turnstileResets += 1
      },
    }
  })
  const sent: string[] = []
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname
    if (path.startsWith('/forms/'))
      sent.push(`${req.method()} ${path.replace(/\/[0-9a-z]{12}\//, '/<id>/')}`)
  })
  const resets = () =>
    page.evaluate(() => (window as unknown as { turnstileResets: number }).turnstileResets)
  return { sent, resets }
}

test('retries a quote after a 422 with the same ticket and photo', async ({
  page,
  request,
  baseURL,
}) => {
  const { sent, resets } = await watchQuote(page)
  const name = `Starter retry ${run}`
  await page.goto('/get-a-quote')
  await page.getByLabel('Your name').fill(name)
  // Accepted by the browser, refused by the server's phone pattern: a 422.
  await page.getByLabel('Phone number').fill('call me')
  await page
    .locator('#q-photos')
    .setInputFiles({ name: 'kitchen.png', mimeType: 'image/png', buffer: PNG })
  await page.getByRole('button', { name: 'Send request' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await page.getByLabel('Phone number').fill('0912 345 678')
  await page.getByRole('button', { name: 'Send request' }).click()
  await page.waitForURL('**/thanks')
  expect(sent).toEqual([
    'POST /forms/quote-request/uploads',
    'PUT /forms/quote-request/uploads/<id>/1',
    'POST /forms/quote-request',
    'POST /forms/quote-request',
  ])
  // The ticket's Turnstile token stood for both posts: no new token was needed.
  expect(await resets()).toBe(0)

  const call = await signIn(request, baseURL)
  const { items } = (await call('GET', '/forms/quote-request/submissions?limit=20')) as {
    items: { data: { name: string; photos: { filename: string }[] } }[]
  }
  expect(items.find((i) => i.data.name === name)?.data.photos).toEqual([
    expect.objectContaining({ filename: 'kitchen.png' }),
  ])
})

test('asks for a new ticket, and a new Turnstile token, when the photos change', async ({
  page,
  request,
  baseURL,
}) => {
  const { sent, resets } = await watchQuote(page)
  const name = `Starter new photos ${run}`
  await page.goto('/get-a-quote')
  await page.getByLabel('Your name').fill(name)
  await page.getByLabel('Phone number').fill('call me')
  const photos = page.locator('#q-photos')
  await photos.setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: PNG })
  await page.getByRole('button', { name: 'Send request' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  expect(await resets()).toBe(0)
  await photos.setInputFiles({ name: 'second.png', mimeType: 'image/png', buffer: PNG })
  expect(await resets()).toBe(1)
  await page.getByLabel('Phone number').fill('0912 345 678')
  await page.getByRole('button', { name: 'Send request' }).click()
  await page.waitForURL('**/thanks')
  expect(sent.filter((s) => s === 'POST /forms/quote-request/uploads')).toHaveLength(2)

  const call = await signIn(request, baseURL)
  const { items } = (await call('GET', '/forms/quote-request/submissions?limit=20')) as {
    items: { data: { name: string; photos: { filename: string }[] } }[]
  }
  expect(items.find((i) => i.data.name === name)?.data.photos).toEqual([
    expect.objectContaining({ filename: 'second.png' }),
  ])
})

test('a published title edit shows on the project page at once', async ({
  request,
  baseURL,
  page,
}) => {
  const call = await signIn(request, baseURL)

  const first = `Starter spec ${run}`
  const created = await call('POST', '/collections/projects', { locales: { en: { title: first } } })
  const id = created.id as string
  const published = await call('POST', `/collections/projects/${id}/publish`, {
    locales: ['en'],
    expectedUpdatedAt: created.updatedAt,
  })
  const slug = `starter-spec-${run}`
  await page.goto(`/projects/${slug}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(first)

  const second = `Starter spec edited ${run}`
  const edited = await call('PATCH', `/collections/projects/${id}`, {
    locales: { en: { title: second } },
    expectedUpdatedAt: published.updatedAt,
  })
  await call('POST', `/collections/projects/${id}/publish`, {
    locales: ['en'],
    expectedUpdatedAt: edited.updatedAt,
  })
  await page.reload()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(second)
})

test('/favicon.ico is served by the asset layer', async ({ request }) => {
  const res = await request.get('/favicon.ico')
  expect(res.status()).toBe(200)
})
