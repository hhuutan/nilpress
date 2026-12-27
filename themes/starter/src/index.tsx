import { boolean, color, defineTheme, type EntryView, image, select, text } from '@nilpress/core'
import { loadContact } from './components/contact'
import { Layout } from './components/Layout'
import { Pagination } from './components/Pagination'
import { ProjectCard } from './components/ProjectCard'
import { QuoteForm } from './components/QuoteForm'
import { strings } from './strings'
import { entries, fill, groupOf, mediaList, mediaOf, str } from './util'

/**
 * The Nilpress starter theme for a small business site: home with featured projects, a
 * paginated project list and project pages (gallery, related projects), a services page, a quote
 * form with photo upload, search, status pages and an Atom feed. Customize it from the admin
 * (theme options) or copy it into your site with `nilpress theme eject`.
 */
export default defineTheme({
  name: 'starter',
  options: {
    accent: color({ label: { en: 'Accent colour', vi: 'Màu nhấn' }, default: '#1f4fd8' }),
    logo: image({ label: { en: 'Logo', vi: 'Logo' } }),
    tagline: text({
      localized: true,
      label: { en: 'Tagline', vi: 'Khẩu hiệu' },
      help: {
        en: 'Shown under the home page heading. Empty: the theme default.',
        vi: 'Hiển thị dưới tiêu đề trang chủ. Để trống: dùng mặc định của giao diện.',
      },
    }),
    layout: select(['wide', 'narrow'], {
      label: { en: 'Page width', vi: 'Độ rộng trang' },
      optionLabels: {
        wide: { en: 'Wide', vi: 'Rộng' },
        narrow: { en: 'Narrow', vi: 'Hẹp' },
      },
      default: 'wide',
    }),
    show_hero: boolean({
      label: { en: 'Show the home page hero', vi: 'Hiện phần giới thiệu trang chủ' },
      default: true,
    }),
  },
  strings,
  layout: Layout,
  feed: { collection: 'projects', limit: 20 },
  routes: {
    home: {
      path: '/',
      load: async (q, ctx) => {
        await loadContact(q, ctx)
        const { items } = await q.summaries('projects', {
          where: { featured: true },
          limit: 3,
          count: false,
        })
        return { featured: items }
      },
      view: ({ ctx, data }) => {
        const name = str(ctx.site?.fields.name) || ctx.config.site.name
        const tagline = str(ctx.options.tagline) || ctx.t('default_tagline')
        const featured = entries(data, 'featured')
        return (
          <>
            {ctx.options.show_hero !== false ? (
              <section class="hero">
                <h1>{name}</h1>
                <p class="lead">{tagline}</p>
                <p>
                  <a class="button" href={ctx.url('quote')}>
                    {ctx.t('hero_cta')}
                  </a>
                </p>
              </section>
            ) : (
              <h1 class="visually-hidden">{name}</h1>
            )}
            <section>
              <h2>{ctx.t('featured')}</h2>
              {featured.length > 0 ? (
                <div class="grid">
                  {featured.map((project) => (
                    <ProjectCard ctx={ctx} project={project} />
                  ))}
                </div>
              ) : (
                <p>{ctx.t('no_projects')}</p>
              )}
              <p>
                <a href={ctx.url('projects:list')}>{ctx.t('view_all')}</a>
              </p>
            </section>
          </>
        )
      },
    },
    'projects:list': {
      perPage: 9,
      load: async (q, ctx) => {
        await loadContact(q, ctx)
        return {}
      },
      view: ({ ctx, data }) => {
        ctx.seo({ title: ctx.t('projects'), description: ctx.t('projects_intro') })
        const items = entries(data, 'items')
        return (
          <section>
            <h1>{ctx.t('projects')}</h1>
            <p class="lead">{ctx.t('projects_intro')}</p>
            {items.length > 0 ? (
              <div class="grid">
                {items.map((project) => (
                  <ProjectCard ctx={ctx} project={project} />
                ))}
              </div>
            ) : (
              <p>{ctx.t('no_projects')}</p>
            )}
            <Pagination ctx={ctx} page={Number(data.page)} hasNext={data.hasNext === true} />
          </section>
        )
      },
    },
    'projects:item': {
      load: async (q, ctx) => {
        await loadContact(q, ctx)
        const entry = ctx.entry
        const categoryId = entry?.fields.category
        const relatedIds = Array.isArray(entry?.fields.related)
          ? (entry.fields.related as unknown[]).filter((id): id is string => typeof id === 'string')
          : []
        const [category, related] = await Promise.all([
          typeof categoryId === 'string' ? q.get('categories', { id: categoryId }) : null,
          // One query for every related project, in the editor's order.
          relatedIds.length > 0 ? q.getMany('projects', relatedIds.slice(0, 3)) : [],
        ])
        return { category, related }
      },
      view: ({ ctx, data }) => {
        const entry = data.entry as EntryView
        const category = data.category as EntryView | null
        const related = entries(data, 'related')
        const title = str(entry.fields.title)
        const cover = mediaOf(entry.fields.cover)
        const gallery = mediaList(entry.fields.gallery)
        const summary = str(entry.fields.summary)
        if (summary !== '') ctx.seo({ description: summary })
        return (
          <article class="project">
            {ctx.jsonLd.breadcrumbs(ctx, [
              { name: ctx.t('nav_home'), url: ctx.url('home') },
              { name: ctx.t('projects'), url: ctx.url('projects:list') },
              { name: title, url: ctx.url('projects:item', { slug: str(entry.fields.slug) }) },
            ])}
            {ctx.jsonLd.fromSchema(ctx, entry)}
            <nav class="crumbs" aria-label={ctx.t('breadcrumbs')}>
              <a href={ctx.url('home')}>{ctx.t('nav_home')}</a>
              <span aria-hidden="true"> / </span>
              <a href={ctx.url('projects:list')}>{ctx.t('projects')}</a>
            </nav>
            <h1>{title}</h1>
            {category !== null ? (
              <p class="meta">
                {ctx.t('category')}: {str(category.fields.name)}
              </p>
            ) : null}
            {summary !== '' ? <p class="lead">{summary}</p> : null}
            {cover !== null ? (
              <figure class="cover">
                {ctx.img(cover, { sizes: '(min-width: 64rem) 60rem, 100vw', priority: true })}
              </figure>
            ) : null}
            <div class="prose">{ctx.richText(entry.fields.body)}</div>
            {gallery.length > 0 ? (
              <section>
                <h2>{ctx.t('gallery')}</h2>
                <div class="gallery">
                  {gallery.map((photo) => (
                    <figure>{ctx.img(photo, { sizes: '(min-width: 48rem) 33vw, 100vw' })}</figure>
                  ))}
                </div>
              </section>
            ) : null}
            {related.length > 0 ? (
              <section>
                <h2>{ctx.t('related')}</h2>
                <div class="grid">
                  {related.map((project) => (
                    <ProjectCard ctx={ctx} project={project} />
                  ))}
                </div>
              </section>
            ) : null}
          </article>
        )
      },
    },
    services: {
      path: { en: '/services', vi: '/dich-vu' },
      load: async (q, ctx) => {
        await loadContact(q, ctx)
        return {}
      },
      view: ({ ctx }) => {
        ctx.seo({ title: ctx.t('services'), description: ctx.t('services_intro') })
        return (
          <section>
            <h1>{ctx.t('services')}</h1>
            <p class="lead">{ctx.t('services_intro')}</p>
            <div class="grid">
              {[1, 2, 3].map((n) => (
                <article class="card">
                  <h3>{ctx.t(`service_${n}_title`)}</h3>
                  <p>{ctx.t(`service_${n}_text`)}</p>
                </article>
              ))}
            </div>
            <p>
              <a class="button" href={ctx.url('quote')}>
                {ctx.t('hero_cta')}
              </a>
            </p>
          </section>
        )
      },
    },
    quote: {
      path: { en: '/get-a-quote', vi: '/bao-gia' },
      load: async (q, ctx) => {
        await loadContact(q, ctx)
        return {}
      },
      view: ({ ctx }) => {
        ctx.seo({ title: ctx.t('quote_title'), description: ctx.t('quote_intro') })
        // Only this page loads the photo-compression script.
        ctx.head.add(<script src={ctx.asset('forms.js')} defer />)
        const phone = str(groupOf(ctx.site?.fields.org).phone)
        return (
          <section class="narrow">
            <h1>{ctx.t('quote_title')}</h1>
            <p class="lead">{ctx.t('quote_intro')}</p>
            {phone !== '' ? (
              <p>
                {ctx.t('phone')}: <a href={`tel:${phone.replace(/[^\d+]/g, '')}`}>{phone}</a>
              </p>
            ) : null}
            <QuoteForm ctx={ctx} />
          </section>
        )
      },
    },
    thanks: {
      path: { en: '/thanks', vi: '/cam-on' },
      sitemap: false,
      load: async (q, ctx) => {
        await loadContact(q, ctx)
        return {}
      },
      view: ({ ctx }) => {
        ctx.seo({ title: ctx.t('thanks_title'), noindex: true })
        return (
          <section class="narrow">
            <h1>{ctx.t('thanks_title')}</h1>
            <p class="lead">{ctx.t('thanks_text')}</p>
            <p>
              <a href={ctx.url('home')}>{ctx.t('back_home')}</a>
            </p>
          </section>
        )
      },
    },
    search: {
      path: { en: '/search', vi: '/tim-kiem' },
      sitemap: false,
      load: async (q, ctx) => {
        await loadContact(q, ctx)
        return {}
      },
      view: ({ ctx, data }) => {
        ctx.seo({ title: ctx.t('search_title'), noindex: true })
        const q = str(data.q)
        const results = Array.isArray(data.results)
          ? (data.results as (EntryView & { url: string })[])
          : []
        return (
          <section class="narrow">
            <h1>{ctx.t('search_title')}</h1>
            <form class="search" method="get" action={ctx.url('search')}>
              <label class="visually-hidden" for="s-q">
                {ctx.t('search_label')}
              </label>
              <input id="s-q" name="q" type="search" value={q} minlength={2} required />
              <button type="submit">{ctx.t('search_button')}</button>
            </form>
            {q !== '' ? <h2>{fill(ctx.t('search_results'), { q })}</h2> : null}
            {q !== '' && results.length === 0 ? (
              <p>{ctx.t(data.more === true ? 'search_more' : 'search_none')}</p>
            ) : null}
            <ul class="results">
              {results.map((hit) => (
                <li>
                  <a href={hit.url}>{str(hit.fields.title)}</a>
                  <p>{str(hit.fields.summary)}</p>
                </li>
              ))}
            </ul>
          </section>
        )
      },
    },
  },
  notFound: ({ ctx }) => (
    <section class="narrow status">
      <h1>{ctx.t('not_found')}</h1>
      <p class="lead">{ctx.t('not_found_text')}</p>
      <p>
        <a href={ctx.url('home')}>{ctx.t('back_home')}</a>
      </p>
    </section>
  ),
  gone: ({ ctx }) => (
    <section class="narrow status">
      <h1>{ctx.t('gone')}</h1>
      <p class="lead">{ctx.t('gone_text')}</p>
      <p>
        <a href={ctx.url('home')}>{ctx.t('back_home')}</a>
      </p>
    </section>
  ),
})
