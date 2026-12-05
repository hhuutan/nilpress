import type { EntryView } from '../../src/content/types'
import { defineTheme, type MediaRef } from '../../src/site/theme'

export const HERO: MediaRef = {
  url: '/m/hero.webp',
  width: 1600,
  height: 900,
  alt: 'Our workshop',
  variants: [
    { width: 800, url: '/m/hero-800.webp' },
    { width: 400, url: '/m/hero-400.webp' },
  ],
}

export const PHOTO: MediaRef = {
  url: '/m/a.webp',
  width: 800,
  height: 600,
  alt: 'A "quoted" <photo>',
  variants: [{ width: 400, url: '/m/a-400.webp' }],
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

/**
 * Theme used by the rendering tests: a home page listing featured projects, the project list
 * and item pages, a static services page, and the not-found and gone pages. The layout outputs
 * the SEO head and the WebSite and Organization JSON-LD; the home view sets a share image.
 */
export const testTheme = defineTheme({
  layout: ({ ctx, children }) => (
    <html lang={ctx.locale}>
      <head>
        <meta charset="utf-8" />
        {ctx.head.render()}
        {ctx.seo()}
        {ctx.jsonLd.website(ctx)}
        {ctx.jsonLd.organization(ctx)}
      </head>
      <body>
        <header>
          <a href={ctx.url('home')}>{text(ctx.site?.fields.name)}</a>
        </header>
        <main>{children}</main>
      </body>
    </html>
  ),
  strings: {
    en: {
      read_more: 'Read more',
      contact_us: 'Contact us',
      not_found: 'Page not found',
      gone: 'Page removed',
    },
    vi: { contact_us: 'Liên hệ', not_found: 'Không tìm thấy trang' },
  },
  routes: {
    home: {
      path: '/',
      load: async (q) => ({
        featured: (await q.list('projects', { where: { featured: true } })).items,
      }),
      view: ({ ctx, data }) => {
        // Overrides the share image of the layout's `ctx.seo()`.
        ctx.seo({ image: HERO })
        return (
          <section class="home">
            {ctx.img(HERO, { sizes: '100vw', priority: true })}
            <ul>
              {(data.featured as EntryView[]).map((p) => (
                <li>
                  <a href={ctx.url('projects:item', { slug: text(p.fields.slug) })}>
                    {text(p.fields.title)}
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )
      },
    },
    services: {
      path: { en: '/services', vi: '/dich-vu' },
      view: ({ ctx }) => (
        <section class="services">
          <p class="strings">
            {ctx.t('read_more')}|{ctx.t('contact_us')}|{ctx.t('no_such_key')}
          </p>
          {ctx.img(PHOTO, { sizes: '100vw' })}
        </section>
      ),
    },
    'projects:list': {
      perPage: 2,
      view: ({ data }) => (
        <section class="list">
          <p class="page">
            Page {String(data.page)}
            {data.pageCount === null ? '' : ` of ${String(data.pageCount)}`}
            {data.total === null ? '' : ` (${String(data.total)} projects)`}
            {data.hasNext === true ? ', more' : ''}
          </p>
          <ul>
            {(data.items as EntryView[]).map((p) => (
              <li>{text(p.fields.title)}</li>
            ))}
          </ul>
        </section>
      ),
    },
    'projects:item': {
      load: async (q, ctx) => {
        const id = ctx.entry?.fields.category
        return { category: typeof id === 'string' ? await q.get('categories', { id }) : null }
      },
      view: ({ ctx, data }) => {
        const entry = data.entry as EntryView
        const category = data.category as EntryView | null
        return (
          <article>
            <h1>{text(entry.fields.title)}</h1>
            {category && <p class="category">{text(category.fields.name)}</p>}
            <div class="body">{ctx.richText(entry.fields.body)}</div>
            <a href={ctx.url('projects:list')}>{ctx.t('read_more')}</a>
          </article>
        )
      },
    },
  },
  notFound: ({ ctx }) => <h1 class="not-found">{ctx.t('not_found')}</h1>,
  gone: ({ ctx }) => <h1 class="gone">{ctx.t('gone')}</h1>,
})
