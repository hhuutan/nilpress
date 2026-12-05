import { color, defineTheme, type EntryView, text } from '@nilpress/core'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/**
 * The playground theme: the home page with the latest projects, the project list and the
 * project page. Its options are an accent colour and a tagline per language.
 */
export const theme = defineTheme({
  options: {
    accent: color({ label: { en: 'Accent colour', vi: 'Màu nhấn' }, default: '#b4532a' }),
    tagline: text({
      localized: true,
      label: { en: 'Tagline', vi: 'Khẩu hiệu' },
      default: 'Kitchens, bathrooms and whole-home renovations',
    }),
  },
  strings: {
    en: { projects: 'Projects', latest: 'Latest projects', not_found: 'Page not found' },
    vi: { projects: 'Dự án', latest: 'Dự án mới', not_found: 'Không tìm thấy trang' },
  },
  layout: ({ ctx, children }) => (
    <html lang={ctx.locale}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {ctx.head.render()}
        {ctx.seo()}
        {ctx.cssVars({ accent: str(ctx.options.accent) })}
      </head>
      <body>
        <header>
          <a href={ctx.url('home')}>{str(ctx.site?.fields.name)}</a>
          <p class="tagline">{str(ctx.options.tagline)}</p>
          <nav>
            <a href={ctx.url('projects:list')}>{ctx.t('projects')}</a>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  ),
  routes: {
    home: {
      path: '/',
      load: async (q) => ({
        home: await q.singleton('home'),
        latest: (await q.list('projects', { limit: 3 })).items,
      }),
      view: ({ ctx, data }) => {
        const home = data.home as EntryView | null
        return (
          <section class="home">
            <h1>{str(home?.fields.headline)}</h1>
            <p>{str(home?.fields.intro)}</p>
            <h2>{ctx.t('latest')}</h2>
            <ul>
              {(data.latest as EntryView[]).map((p) => (
                <li>
                  <a href={ctx.url('projects:item', { slug: str(p.fields.slug) })}>
                    {str(p.fields.title)}
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )
      },
    },
    'projects:list': {
      perPage: 12,
      view: ({ ctx, data }) => (
        <section class="projects">
          <h1>{ctx.t('projects')}</h1>
          <ul>
            {(data.items as EntryView[]).map((p) => (
              <li>
                <a href={ctx.url('projects:item', { slug: str(p.fields.slug) })}>
                  {str(p.fields.title)}
                </a>
                <p>{str(p.fields.summary)}</p>
              </li>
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
            <h1>{str(entry.fields.title)}</h1>
            {category && <p class="category">{str(category.fields.name)}</p>}
            <p class="summary">{str(entry.fields.summary)}</p>
            <div class="body">{ctx.richText(entry.fields.body)}</div>
          </article>
        )
      },
    },
  },
  notFound: ({ ctx }) => <h1>{ctx.t('not_found')}</h1>,
})
