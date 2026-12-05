import type { AdminCollection } from '@nilpress/core/shared'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EntryEditor } from '../src/content/EntryEditor'
import { setLocale } from '../src/lib/i18n'
import { navigate } from '../src/lib/router'
import { bootstrap, expired, me, schema } from '../src/lib/session'
import { reviewCount } from '../src/shell/store'
import { IconSprite } from '../src/ui/Icon'
import { clearToasts, Toast } from '../src/ui/Toast'
import { collection, json, signIn } from './fixtures'
import { doc, editorSchema, FakeApi, field, site, T0, twoLanguages } from './fixtures/editor'

const seoGroup = field({
  name: 'seo',
  kind: 'group',
  localized: true,
  label: 'Search appearance',
  fields: [
    field({ name: 'title', kind: 'text', constraints: { maxLength: 120 }, label: 'Page title' }),
    field({
      name: 'description',
      kind: 'textarea',
      constraints: { maxLength: 320 },
      label: 'Description',
    }),
    field({ name: 'share_image', kind: 'image', label: 'Share image' }),
    field({ name: 'canonical', kind: 'text', label: 'Canonical address' }),
    field({ name: 'noindex', kind: 'boolean', label: 'Hide this page from search engines' }),
  ],
})

function articles(over: Partial<AdminCollection> = {}): AdminCollection {
  return collection('articles', {
    localized: true,
    itemPaths: { en: '/articles/:slug', vi: '/vi/bai-viet/:slug' },
    fields: [
      field({ name: 'title', kind: 'text', localized: true, required: true }),
      field({ name: 'slug', kind: 'slug', localized: true, from: 'title' }),
      field({ name: 'summary', kind: 'textarea', localized: true }),
      field({ name: 'story', kind: 'richText', localized: true }),
      field({ name: 'photos', kind: 'images' }),
      seoGroup,
    ],
    ...over,
  })
}

const story = (text: string) => ({
  doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
  html: `<p>${text}</p>`,
})

function article(locales: Record<string, Record<string, unknown>>, data = {}) {
  return doc({
    collection: 'articles',
    id: 'a1',
    data,
    locales,
    status: { en: 'published', vi: 'published' },
    localeDates: {
      en: { publishedAt: T0, draftUpdatedAt: null },
      vi: { publishedAt: T0, draftUpdatedAt: null },
    },
  })
}

let api: FakeApi

function setup(col: AdminCollection = articles()) {
  signIn(['*'], editorSchema([col, site]))
  twoLanguages()
}

beforeEach(async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
  await setLocale('en')
  api = new FakeApi()
  vi.stubGlobal('fetch', api.fetch)
  setup()
})
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 5))
  cleanup()
  vi.unstubAllGlobals()
  me.value = null
  schema.value = null
  bootstrap.value = null
  reviewCount.value = null
  expired.value = false
  clearToasts()
  navigate('', { replace: true })
})

async function open() {
  render(
    <>
      <IconSprite />
      <EntryEditor params={{ collection: 'articles', id: 'a1' }} />
      <Toast />
    </>,
  )
  await screen.findByRole('tab', { name: /^EN/ })
}

const seo = (l: string) => document.querySelector(`#lang-panel-${l} .seo`) as HTMLElement
const type = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } })
const listed = (id: string, locale: string, title: string, seoTitle = '') => ({
  id,
  locale,
  fields: { title, seo: seoTitle === '' ? {} : { title: seoTitle } },
})
const lookups = () => api.calls.filter((c) => c.path === '/collections/articles')

describe('preview', () => {
  it('names the panel by its language and previews the title, address and a body fallback', async () => {
    api.add(
      article({
        en: {
          title: 'Kitchen tour',
          slug: 'kitchen-tour',
          summary: null,
          story: story('Oak and light.'),
        },
        vi: { title: 'Tham quan bếp', slug: 'tham-quan-bep' },
      }),
    )
    await open()
    const panel = within(seo('en'))
    expect(panel.getByRole('heading', { name: 'Search appearance' })).toBeTruthy()
    expect(panel.getByText('English')).toBeTruthy()
    expect(await panel.findByText('Kitchen tour · Riverside Renovations')).toBeTruthy()
    expect(panel.getByText('Oak and light.')).toBeTruthy()
    expect(panel.getByText(/› articles › kitchen-tour$/)).toBeTruthy()
    expect(panel.getByText('No problems found')).toBeTruthy()
  })

  it('prefers the typed description, and falls back to the summary before the body', async () => {
    api.add(
      article({
        en: { title: 'T', slug: 't', summary: 'From the summary', story: story('From the body') },
      }),
    )
    await open()
    const panel = within(seo('en'))
    expect(panel.getByText('From the summary')).toBeTruthy()
    type(panel.getByLabelText(/^Description/), 'Typed one')
    expect(panel.getByText('Typed one', { selector: '.serp__desc' })).toBeTruthy()
  })

  it('runs the title through the site title template', async () => {
    api.on('GET', '/singletons/site', () =>
      json(200, {
        id: '_',
        locale: 'en',
        fields: { name: 'Riverside', title_template: '%s | RR' },
      }),
    )
    api.add(article({ en: { title: 'Kitchen tour', slug: 'kt' } }))
    await open()
    await waitFor(() => expect(within(seo('en')).getByText('Kitchen tour | RR')).toBeTruthy())
    expect(
      api.calls.some((c) => c.path === '/singletons/site' && c.query.get('locale') === 'en'),
    ).toBe(true)
  })

  it('shows the bare title when the site settings cannot be read', async () => {
    api.on('GET', '/singletons/site', () =>
      json(403, { error: { code: 'forbidden', message: 'x' } }),
    )
    api.add(article({ en: { title: 'Kitchen tour', slug: 'kt' } }))
    await open()
    await waitFor(() =>
      expect(
        within(seo('en')).getByText('Kitchen tour', { selector: '.serp__title' }),
      ).toBeTruthy(),
    )
  })
})

describe('hints', () => {
  it('says what the template adds after the title, and what empty fields do', async () => {
    api.add(article({ en: { title: 'Kitchen tour', slug: 'kt' } }))
    await open()
    const panel = within(seo('en'))
    expect(
      await panel.findByText(
        'Leave empty to use the title. “ · Riverside Renovations” is added after it.',
      ),
    ).toBeTruthy()
    expect(panel.getByText('Empty: the first 160 characters of the summary are used.')).toBeTruthy()
  })
})

describe('counters', () => {
  it('turns amber above 160 characters and never blocks saving', async () => {
    api.add(article({ en: { title: 'T', slug: 't' } }))
    await open()
    const box = within(seo('en')).getByLabelText(/^Description/)
    type(box, 'x'.repeat(160))
    const counter = () => within(seo('en')).getByText(/\/ 160$/)
    expect(counter().textContent).toBe('160 / 160')
    expect(counter().className).not.toContain('count--warn')
    type(box, 'x'.repeat(161))
    expect(counter().textContent).toBe('161 / 160')
    expect(counter().className).toContain('count--warn')
    expect(within(seo('en')).getByText('Description is 161 characters.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Save draft' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it('counts the page title against 60', async () => {
    api.add(article({ en: { title: 'T', slug: 't' } }))
    await open()
    type(within(seo('en')).getByLabelText(/^Page title/), 'y'.repeat(61))
    const counter = within(seo('en')).getByText('61 / 60')
    expect(counter.className).toContain('count--warn')
  })
})

describe('warnings', () => {
  it('warns when there is no description at all', async () => {
    api.add(article({ en: { title: 'T', slug: 't' } }))
    await open()
    expect(within(seo('en')).getByText('No description.')).toBeTruthy()
  })

  it('lists a duplicate title with a link to its editor', async () => {
    api.on('GET', '/collections/articles', () =>
      json(200, {
        items: [
          listed('a1', 'en', 'Kitchen tour'),
          listed('a2', 'en', 'Kitchen tour'),
          listed('a3', 'en', 'Kitchen tour of the year'),
        ],
      }),
    )
    api.add(article({ en: { title: 'Kitchen tour', slug: 'kt' } }))
    await open()
    const link = await within(seo('en')).findByRole('link', { name: 'Kitchen tour' })
    expect(link.getAttribute('href')).toBe('/admin/content/articles/a2')
    expect(within(seo('en')).queryByRole('link', { name: /of the year/ })).toBeNull()
    const call = lookups()[0]
    expect(call?.query.get('locale')).toBe('en')
    expect(call?.query.get('version')).toBe('draft')
    expect(call?.query.get('q')).toBe('Kitchen tour')
    expect(call?.query.get('limit')).toBe('100')
    expect(call?.query.get('count')).toBe('false')
  })

  it('finds a same-language duplicate on the Vietnamese tab, ignoring fallback rows', async () => {
    api.on('GET', '/collections/articles', () =>
      json(200, {
        items: [
          listed('a2', 'vi', 'Tham quan bếp'),
          // Shown through the default-language fallback: not a Vietnamese title.
          listed('a3', 'en', 'Tham quan bếp'),
        ],
      }),
    )
    api.add(
      article({
        en: { title: 'Kitchen tour', slug: 'kt' },
        vi: { title: 'Tham quan bếp', slug: 'tqb' },
      }),
    )
    await open()
    fireEvent.click(screen.getByRole('tab', { name: /^VI/ }))
    const link = await within(seo('vi')).findByRole('link', { name: 'Tham quan bếp' })
    expect(link.getAttribute('href')).toBe('/admin/content/articles/a2')
    expect(within(seo('vi')).getAllByRole('link', { name: 'Tham quan bếp' })).toHaveLength(1)
    expect(lookups()[0]?.query.get('locale')).toBe('vi')
  })

  it('matches a typed page title against the other entries page titles', async () => {
    api.on('GET', '/collections/articles', () =>
      json(200, { items: [listed('a2', 'en', 'Something else', 'Best kitchens')] }),
    )
    api.add(article({ en: { title: 'Kitchen tour', slug: 'kt' } }))
    await open()
    type(within(seo('en')).getByLabelText(/^Page title/), 'Best kitchens')
    const link = await within(seo('en')).findByRole('link', { name: 'Best kitchens' })
    expect(link.getAttribute('href')).toBe('/admin/content/articles/a2')
    expect(lookups().at(-1)?.query.get('q')).toBe('Best kitchens')
  })

  it('does not look for duplicates in a collection that is not searchable', async () => {
    setup(articles({ searchable: false }))
    api.add(article({ en: { title: 'Kitchen tour', slug: 'kt' } }))
    await open()
    await new Promise((r) => setTimeout(r, 700))
    expect(lookups()).toHaveLength(0)
  })

  it('lists photos without alt text in the language of the tab', async () => {
    // The fake media answers every id with an English alt text only.
    api.add(
      article(
        { en: { title: 'T', slug: 't' }, vi: { title: 'Tít', slug: 'tit', summary: 'Tóm tắt' } },
        { photos: ['m_a0000000000', 'm_b0000000000'] },
      ),
    )
    await open()
    await waitFor(() =>
      expect(within(seo('vi')).getByText('2 photos have no Tiếng Việt alt text.')).toBeTruthy(),
    )
    expect(within(seo('en')).queryByText(/alt text\./)).toBeNull()
    expect(api.calls.filter((c) => c.path === '/media')).toHaveLength(1)
    expect(
      within(seo('vi'))
        .getByRole('link', { name: 'Add alt text', hidden: true })
        .getAttribute('href'),
    ).toBe('/admin/media')
  })
})

describe('more options', () => {
  it('keeps the share image, canonical address and noindex under a disclosure and saves them', async () => {
    api.add(article({ en: { title: 'T', slug: 't' } }))
    await open()
    const more = within(seo('en'))
    const details = more.getByText('More options').closest('details') as HTMLDetailsElement
    expect(details.contains(more.getByLabelText(/^Canonical address/))).toBe(true)
    expect(details.contains(more.getByRole('switch', { name: /Hide this page/ }))).toBe(true)
    type(more.getByLabelText(/^Canonical address/), 'https://example.test/a')
    fireEvent.click(more.getByRole('switch', { name: /Hide this page/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(api.last('PATCH')).toBeDefined())
    const body = api.last('PATCH')?.body as { locales: { en: { seo: unknown } } }
    expect(body.locales.en.seo).toEqual({ canonical: 'https://example.test/a', noindex: true })
  })
})

describe('wide screens: the search preview column (Editor B)', () => {
  /** Matches every query from `min` px up (the viewport is `width` wide). */
  function viewport(width: number) {
    vi.stubGlobal('matchMedia', (query: string) => {
      const min = /min-width:\s*(\d+)px/.exec(query)
      const max = /max-width:\s*(\d+)px/.exec(query)
      const matches =
        (min === null || width >= Number(min[1])) && (max === null || width <= Number(max[1]))
      return {
        matches,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }
    })
  }
  const column = () => screen.queryByRole('complementary', { name: 'How this page appears' })
  const serps = () => [...document.querySelectorAll('.serp')]

  it('below 1800px keeps the preview inside Search appearance, once per language', async () => {
    viewport(1799)
    api.add(article({ en: { title: 'Kitchen tour', slug: 'kt' }, vi: { title: 'Bếp', slug: 'b' } }))
    await open()
    expect(column()).toBeNull()
    expect(seo('en').querySelectorAll('.serp')).toHaveLength(1)
    expect(seo('vi').querySelectorAll('.serp')).toHaveLength(1)
    expect(serps()).toHaveLength(2)
  })

  it('from 1800px renders the preview once, in the column, following the language tab', async () => {
    viewport(1920)
    api.add(
      article({
        en: { title: 'Kitchen tour', slug: 'kitchen-tour', summary: 'Oak and light.' },
        vi: { title: 'Tham quan bếp', slug: 'tham-quan-bep', summary: 'Gỗ sồi.' },
      }),
    )
    await open()
    const ctx = column()
    expect(ctx).not.toBeNull()
    expect(serps()).toHaveLength(1)
    expect(ctx?.contains(serps()[0] as Node)).toBe(true)
    expect(seo('en').querySelector('.serp')).toBeNull()
    expect(seo('en').querySelector('.seo-checks')).toBeNull()
    const panel = within(ctx as HTMLElement)
    expect(panel.getByRole('heading', { name: 'Search result · EN' })).toBeTruthy()
    expect(await panel.findByText('Kitchen tour · Riverside Renovations')).toBeTruthy()
    expect(panel.getByText('No problems found')).toBeTruthy()
    // The page title field stays in the form.
    expect(within(seo('en')).getByLabelText(/^Page title/)).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: /^VI/ }))
    expect(await panel.findByRole('heading', { name: 'Search result · VI' })).toBeTruthy()
    expect(await panel.findByText('Tham quan bếp · Riverside Renovations')).toBeTruthy()
    expect(panel.getAllByText('Gỗ sồi.').length).toBeGreaterThan(0)
    expect(serps()).toHaveLength(1)
    // One site-settings read per language, as before: the column shares the panel's data.
    await waitFor(() =>
      expect(api.calls.filter((c) => c.path === '/singletons/site')).toHaveLength(2),
    )
  })

  it('shows the warnings in the column and looks for duplicates once', async () => {
    viewport(1920)
    api.on('GET', '/collections/articles', () =>
      json(200, { items: [listed('a2', 'en', 'Kitchen tour')] }),
    )
    api.add(article({ en: { title: 'Kitchen tour', slug: 'kt' } }))
    await open()
    const panel = within(column() as HTMLElement)
    expect(await panel.findByRole('link', { name: 'Kitchen tour' })).toBeTruthy()
    expect(panel.getByText('No description.')).toBeTruthy()
    await new Promise((r) => setTimeout(r, 500))
    expect(lookups()).toHaveLength(1)
  })

  it('"Edit page title and description" focuses the page title field', async () => {
    viewport(1920)
    api.add(article({ en: { title: 'Kitchen tour', slug: 'kt' } }))
    await open()
    const scrolled: Element[] = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this)
    }
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Edit page title and description' }))
      await waitFor(() =>
        expect(document.activeElement).toBe(within(seo('en')).getByLabelText(/^Page title/)),
      )
      expect(scrolled).toContain(document.activeElement)
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  describe('"When shared"', () => {
    const card = () => within(column() as HTMLElement)
    const image = () =>
      (column() as HTMLElement).querySelector('.share-card img')?.getAttribute('src') ?? null

    it('uses the share image of the page first', async () => {
      viewport(1920)
      api.add(
        article(
          { en: { title: 'T', slug: 't', seo: { share_image: 'm_s0000000000' } } },
          { photos: ['m_p0000000000'] },
        ),
      )
      await open()
      await waitFor(() => expect(image()).toBe('/media/m_s0000000000-480.webp'))
      expect(card().getByText(/^Uses the share image chosen under/)).toBeTruthy()
    })

    it('then the first photo, with the note on where to choose another', async () => {
      viewport(1920)
      api.add(
        article(
          { en: { title: 'Kitchen tour', slug: 't', summary: 'Oak and light.' } },
          { photos: ['m_p0000000000', 'm_q0000000000'] },
        ),
      )
      await open()
      await waitFor(() => expect(image()).toBe('/media/m_p0000000000-480.webp'))
      expect(card().getByRole('heading', { name: 'When shared' })).toBeTruthy()
      expect(
        card().getByText(
          'Uses the cover photo. Choose another under Search appearance › More options.',
        ),
      ).toBeTruthy()
      const share = (column() as HTMLElement).querySelector('.share-card') as HTMLElement
      expect(within(share).getByText(window.location.host)).toBeTruthy()
      expect(within(share).getByText('Kitchen tour')).toBeTruthy()
      expect(within(share).getByText('Oak and light.')).toBeTruthy()
    })

    it('then the share image of the site settings', async () => {
      viewport(1920)
      api.on('GET', '/singletons/site', () =>
        json(200, {
          id: '_',
          locale: 'en',
          fields: {
            name: 'Riverside',
            share_image: {
              url: '/media/m_site.webp',
              width: 1200,
              height: 630,
              variants: [{ width: 480, url: '/media/m_site-480.webp' }],
            },
          },
        }),
      )
      api.add(article({ en: { title: 'T', slug: 't' } }))
      await open()
      await waitFor(() => expect(image()).toBe('/media/m_site-480.webp'))
      expect(card().getByText(/^Uses the site’s share image/)).toBeTruthy()
    })

    it('says so when there is no image at all', async () => {
      viewport(1920)
      api.add(article({ en: { title: 'T', slug: 't' } }))
      await open()
      expect(await card().findByText(/^No share image yet/)).toBeTruthy()
      expect(image()).toBeNull()
    })
  })

  it('has no third column for a collection without search appearance', async () => {
    viewport(2560)
    const plain = collection('plain', {
      localized: true,
      fields: [
        field({ name: 'title', kind: 'text', localized: true }),
        field({ name: 'note', kind: 'textarea', localized: true }),
      ],
    })
    signIn(['*'], editorSchema([plain, site]))
    twoLanguages()
    api.add(doc({ collection: 'plain', id: 'p1', locales: { en: { title: 'Hi' } } }))
    render(<EntryEditor params={{ collection: 'plain', id: 'p1' }} />)
    await screen.findByRole('tab', { name: /^EN/ })
    expect(column()).toBeNull()
    expect(document.querySelector('.editor')?.classList.contains('editor--ctx')).toBe(false)
    expect(document.querySelector('.serp')).toBeNull()
  })
})
