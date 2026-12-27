# Themes

A theme turns content into HTML. It is a `Theme` made with `defineTheme`, written in Hono JSX
(components that return HTML strings, escaped by default). The starter site uses the
first-party theme [`@nilpress/theme-starter`](../themes/starter/README.md); copy it into your
site with `nilpress theme eject` and edit it, or write your own.

## A minimal theme

```tsx
import { defineTheme } from '@nilpress/core'

export default defineTheme({
  layout: ({ ctx, children }) => (
    <html lang={ctx.locale}>
      <head>
        <meta charset="utf-8" />
        {ctx.head.render()}
        {ctx.seo()}
        <link rel="stylesheet" href={ctx.asset('site.css')} />
      </head>
      <body>
        <main>{children as never}</main>
      </body>
    </html>
  ),
  notFound: ({ ctx }) => <h1>{ctx.t('not_found')}</h1>,
  strings: { en: { not_found: 'Page not found' } },
  routes: {
    home: {
      path: '/',
      view: ({ ctx }) => <h1>{ctx.config.site.name}</h1>,
    },
  },
})
```

Put the stylesheet at `theme/assets/site.css` (see [Assets](#assets)). A theme is a plain object:
`layout` wraps every page, `routes` renders URLs, `notFound` and `gone` render the 404 and 410
pages (`gone` defaults to `notFound`), and `strings` holds the text, by locale.

## Routes

`routes` is keyed by route key:

| Key | Renders | `path` |
|---|---|---|
| any name, like `home` or `services` | a static page | required, a string or a locale map |
| `<collection>:list` | the collection's list route | the collection's `routes.list` |
| `<collection>:item` | the collection's item route | the collection's `routes.item` |
| `search` | the search page | required |

Each collection route declared in the config needs its theme route, and the other way round;
startup fails with a message otherwise. A route has:

| Option | Default | Meaning |
|---|---|---|
| `path` | | Static routes and `search`: `'/'`, or `{ en: '/services', vi: '/dich-vu' }`. |
| `perPage` | `20` | List routes: entries per page (1 to 100). |
| `count` | `false` | List routes: `true` counts every entry, for `data.total` and `data.pageCount`. |
| `sitemap` | `true` | Static routes: `false` keeps the page out of the sitemap (thank-you and search pages). |
| `load(q, ctx)` | none | Reads content for the page: see [The loader](#the-loader). |
| `view({ ctx, data })` | required | The page. |

`data` is what `load` returned, plus what the route provides: item routes get `data.entry`,
list routes `data.items`, `data.page`, `data.hasNext`, `data.total` and `data.pageCount`, and the
search route `data.q`, `data.results` and `data.more`. The entry is whole; `data.items` and `data.results` are
related views, what a card shows: no `richText` and no `relation` fields (see
[The loader](#the-loader)). `data.more` is `true` when there are, or may be, matches that the page does
not show: past `limits.searchResults`, or, in a language that falls back to the default one, past
the newest matches the search looked at. In such a language the results may also have gaps: an entry
that shows in the default language can be missing between two others that have the language
themselves. So with no results and `data.more`, do not say that
nothing matches.

A list page reads its entries and one entry past them: `data.hasNext` tells whether a next page
exists. `data.total` and `data.pageCount` are `null` unless the route sets `count: true`, which
counts every entry of the list on every page render. That count reads about two rows per entry,
so it grows with the site; leave it off and link "Previous" and "Next" pages instead. A page
after the first with no entries is a 404.

On Workers Free a list route's numbered pages stop at a cap, because a deeper page reads more
rows for each entry before it. Past the cap a page answers 404 (the `notFound` page) without
reading the list. The page at the cap has `data.hasNext` `false`, and `data.pageCount` goes no
higher (`data.total` stays the true count), so pagination links stop there. There are two caps,
both exported by `@nilpress/core`:

- `FREE_LIST_MAX_PAGE` (11): a list of the entries that have the page's locale, that is any list
  in the default locale, and any list of a collection without `fallback: 'default'`. A skipped
  entry costs about one row.
- `FREE_FALLBACK_LIST_MAX_PAGE` (3): a list in another locale of a collection with
  `fallback: 'default'`. It shows every entry, in that locale or the default one, and checks
  each entry it skips for a row in either: about three rows a skipped entry.

Link a deep archive by category or date rather than by page number; on `platform: 'paid'`
numbered pages have no cap (see [free-plan.md](free-plan.md#limits)).

```tsx
import { defineTheme } from '@nilpress/core'

export default defineTheme({
  layout: ({ children }) => <main>{children as never}</main>,
  notFound: () => <h1>Not found</h1>,
  routes: {
    'projects:list': {
      perPage: 12,
      view: ({ ctx, data }) => {
        const page = Number(data.page)
        const base = ctx.url(ctx.route.key)
        const href = (n: number) => (n <= 1 ? base : `${base}?page=${n}`)
        return (
          <nav>
            {page > 1 ? <a href={href(page - 1)}>Previous</a> : null}
            {data.hasNext === true ? <a href={href(page + 1)}>Next</a> : null}
          </nav>
        )
      },
    },
  },
})
```

Two things to know about URLs:

- A static route beats a collection item pattern, so an entry whose slug equals a static path
  (an entry with slug `search` next to a `/search` route) is **unreachable**. Pick other slugs.
- Pages are served at one canonical form. `site.trailingSlash` decides it, and the other
  form redirects.

Translate a route by giving a path per locale. Link to routes with `ctx.url(key, params, locale)`
instead of writing paths, so links follow the language. A locale missing from the map uses the
default locale's path (else the first path listed), still behind its own prefix: `fr` gets
`/fr/services`. A theme can therefore serve any locale a site lists.

## The loader

`load` receives `q`, the data loader, and `ctx`:

```tsx
import { defineTheme, type EntryView } from '@nilpress/core'

export default defineTheme({
  layout: ({ children }) => <main>{children as never}</main>,
  notFound: () => <h1>Not found</h1>,
  routes: {
    home: {
      path: '/',
      load: async (q) => {
        const { items } = await q.list('projects', {
          // `featured` is marked `filterable: true` in the config: see "What a read costs".
          where: { featured: true },
          limit: 3,
          count: false,
        })
        const settings = await q.singleton('contact-info')
        return { featured: items, settings }
      },
      view: ({ data }) => {
        const featured = data.featured as EntryView[]
        return (
          <ul>
            {featured.map((p) => (
              <li>{String(p.fields.title)}</li>
            ))}
          </ul>
        )
      },
    },
  },
})
```

- `q.list(collection, { where, sort, limit, offset, q, ids, count })` returns
  `{ items, total, hasNext }` (`total` is `null` with `count: false`, which saves a query; the
  list then reads one entry past the page for `hasNext`). `sort` is `created_at`,
  `updated_at`, `published_at` or a shared scalar field, with a `-` prefix for descending (default
  `-created_at`); `limit` is 1 to 100 (default 20); `where` filters on shared scalar fields.
- `q.get(collection, { id } or { slug })` returns one entry or `null`, with every field.
- `q.getMany(collection, ids)` returns up to 100 entries in one query, in the order you give, as
  related views (see below). An id `q.get` would answer `null` for is left out.
- `q.singleton(name)` returns a singleton.
- `q.liveLocales(collection, id)` returns an entry's live view in each locale it is published in,
  with one query per locale. The page's batch does not serve it: a theme that calls it on an item
  page pays those queries. hreflang links don't use it; they read only each locale's slug and
  `seo.noindex`.
- `q.liveLocaleRows(collection, id)` returns a `Map` from locale to `{ slug, noindex }` for each
  locale the entry is published in itself (no fallback), in the order of the available locales.
  Use it when a theme only needs the slugs of the other languages, for its own language links.
  On an item route it is already in the page's batch for the route's entry; for any other entry it
  costs one query.
- `q.summaries(collection, query, summary?)` takes the same query as `q.list` and returns the
  same `{ items, total, hasNext }`, with the entries as related views (below). `summary` is
  `'related'` (the default) or `'described'`, which adds the rich-text fields' documents (never
  their HTML), for a theme that describes an entry from its body. Use it for a list the route's
  own `items` does not cover, a second list of cards on a page, say, where `q.list` would read
  every body.

Images come resolved: an `image` field holds a media reference (`url`, `width`, `height`, `alt`,
`variants`), `images` a list of them. Pass one to `ctx.img(media)`.

**Lists and related entries are related views.** A list route's `data.items`, the search
route's `data.results` and `q.getMany` (how a page lists the entries it relates to: a category,
related projects) read only what a card or a link needs. The feed reads its entries the same
way, plus the rich text it may describe an entry with. A related view has the entry's `id`,
`locale`, `updatedAt` and `publishedAt`, and in `fields`:

- every field except `richText` fields and `relation` fields, in the render locale (the default
  locale where the collection falls back to it): text, textarea, number, boolean, date,
  datetime, select, color, json and group values as stored, and the slug, which `ctx.url` turns
  into the entry's path;
- `image`, `images` and `file` fields, resolved as above;
- no `richText` field and no `relation` field (single or many): those keys are absent from
  `fields`, not `null`. A group keeps everything it holds: a single `relation` inside a group
  stays there as the target's id (a string), not a view.

A theme that needs more of a related entry (its body, or the entries it relates to in turn)
reads that entry in `load` with `q.get`, which returns it with every field.
`q.list(collection, { ids })` returns whole entries for many ids in one query, in the order you
give: use it rather than one `q.get` per entry when a page needs several of them in full.
`q.list` always returns whole entries, so a list page whose view shows more than a card (each
entry's body, say) reads its page in `load` with `q.list`, by the same `limit` and `offset`
(see the example below), and a page that knows the ids it needs in full reads them with
`q.list(collection, { ids })`.

```tsx
import { defineTheme, type EntryView } from '@nilpress/core'

export default defineTheme({
  layout: ({ children }) => <main>{children as never}</main>,
  notFound: () => <h1>Not found</h1>,
  routes: {
    'projects:item': {
      load: async (q, ctx) => {
        const ids = (ctx.entry?.fields.related ?? []) as string[]
        // Cards for every related project: title, slug, summary, cover.
        const related = await q.getMany('projects', ids)
        // The first related project in full, body included.
        const first = ids[0] === undefined ? null : await q.get('projects', { id: ids[0] })
        return { related, first }
      },
      view: ({ data }) => {
        const related = data.related as EntryView[]
        return (
          <ul>
            {related.map((p) => (
              <li>{String(p.fields.title)}</li>
            ))}
          </ul>
        )
      },
    },
  },
})
```

Each such `q.get` costs a query of its own, after the page's batch. On an item page, `q.get`
of an entry the item relates to in a collection with no `richText` and no `relation` field (its
category, say) does not: its related view, already read, holds every field.

A list route that shows each entry in full reads its own page in `load`, in the page's batch:

```tsx
import { defineTheme, type EntryView } from '@nilpress/core'

const PER_PAGE = 10

export default defineTheme({
  layout: ({ children }) => <main>{children as never}</main>,
  notFound: () => <h1>Not found</h1>,
  routes: {
    'posts:list': {
      perPage: PER_PAGE,
      load: async (q, ctx) => {
        // The entries of `data.items`, whole: the same page, bodies included.
        const { items } = await q.list('posts', {
          limit: PER_PAGE,
          offset: (ctx.page - 1) * PER_PAGE,
          count: false,
        })
        return { posts: items }
      },
      view: ({ ctx, data }) => (
        <>
          {(data.posts as EntryView[]).map((post) => (
            <article>
              <h2>{String(post.fields.title)}</h2>
              {ctx.richText(post.fields.body)}
            </article>
          ))}
        </>
      ),
    },
  },
})
```

It reads the page twice, once as related views and once whole: on the Free plan, prefer a view
that shows cards and links to each entry's page.

**A page reads in one D1 batch.** Before a page renders, Nilpress runs `load` once against a
loader that records each call and answers it with nothing (no entries, empty lists). It then
reads those calls with the page's own reads (the site settings, the theme options, the entry,
the list page or the search results) in one batch, together with the media they use and the
related views of the entries an item route's entry relates to (cut to
`limits.relationsPerPage`, in field order). A preview reads in two batches: the related views
and the media come in the second. When `load` runs for real, those calls are answered without a
query. A call that depends on data read first (an id taken from another entry) is not known in
advance and costs a query of its own; `q.getMany` of the item's relation ids in the render
locale is already in the batch, and so is `q.get` of one of them in a collection without
`richText` or `relation` fields. Keep `load` free of side effects: it runs twice, and up to three
times on an item route whose collection has relation fields (see below).

**An item page reads the related entries its `load` reads.** On an item route whose collection has
relation fields, `load` runs once more before the batch (two passes in process, then the render
itself: up to three runs in all), with `ctx.entry` an entry whose relation fields hold placeholder ids
(`limits.relationsPerPage` in a many-relation, one in a single one). The ids it passes to
`q.getMany` and `q.get` tell the batch how many related entries to read: a page that shows
`q.getMany('projects', ids.slice(0, 3))` reads those three, not twenty. The cut is in field
order, as above, so a field's first entries come after every entry of the relation fields
declared before it: to read only the first few of a field, declare it before the many-relations
the page does not show. The batch reads `limits.relationsPerPage` of them, as if the page read
them all, when `load`:

- throws, or reads none of the ids;
- reads ids of a field other than its first ones (`ids.slice(1)`, a sorted or shuffled copy);
- passes an id that is not one of the entry's to `q.get` or `q.getMany` in a collection the
  entry relates to, or passes the entry's ids any other way (`q.list` with `ids`, say);
- reads something it may depend on that is not known before the batch: a field of the entry
  other than a relation field, the entry's own data other than its `id`, or `ctx.site`,
  `ctx.options` or `ctx.alternates`.

A page that still reads an entry outside the batch (its count depends on what another read
returned, say) gets it with a query of its own: the page is the same, at one more D1 call.

**A theme's reads bypass collection permissions.** The loader reads what the theme asks for,
whatever the collection's `access.read` says, because a theme renders public pages from content
that may not be exposed through the API. Only the live version is read on public requests (the
draft version in a signed-in preview). Never put something in a theme's output that should not
be public.

## What a read costs

D1 counts the rows a query reads, not only the rows it returns, and Workers Free allows a fixed
number a day. A `q.list` or `q.summaries` call with `count: false` that goes through an index
reads rows in proportion to the entries it shows, however large the collection:

- no `where`, with the default sort (`-created_at`), or by `created_at` or `published_at` either
  way;
- one `where` on a field marked `filterable: true`, with the default sort.

An `offset` adds rows in proportion to it, not to the collection: every skipped entry is read
before the first one shown, so a deep page costs more than the first one. A list route's
numbered pages stop at a cap on Workers Free (see [Routes](#routes)).

These read in proportion to the collection instead (O(entries)):

- `where` on a field that is not filterable, on two or more fields, or together with a sort
  other than `-created_at`;
- `sort` by `updated_at` or by a field;
- counting. `count: true` reads every matching entry, and so does a `q.list` or `q.summaries`
  that leaves `count` out, because it counts by default. Pass `count: false` unless the page
  shows the total.

A filtered list in a locale that few entries have reads in proportion to the entries matching
the filter. A search (`q`, and the search route) reads the entries it shows when it is by
`created_at`, without a `where`, `ids` or a total; otherwise it reads every match. In a language that
falls back to the default one, such a search looks at a bounded number of default-language matches
and misses the others. Those can be newer than entries it does show, found by their own text in the
language: the page may have gaps, not only end early. `hasNext` is then `true`; do not page such a
search by `offset`. A list of `ids` is
bounded by the ids.

Theme reads are never refused. Under `nilpress dev`, a read that filters on a field that is not
filterable, combines filters or a filter with another sort, combines a search with a filter, `ids` or
another sort than `created_at`, sorts without an index, passes
`count: true`, or has an `offset` over 500 logs a warning once, which starts with
`Nilpress (dev):` and names the collection and the reasons. A `count` left out logs nothing,
and neither does a list route's own `count: true`.

## Caching and tags

A page is cached at the CDN after it renders. While it renders, the loader records a tag for
everything read: `c:<collection>` for lists, `e:<collection>:<id>` for entries and `s:<name>` for
singletons. A publish purges the tags it touches, so an edit to one project refreshes that
project's page, the lists that include it, and nothing else. You do not manage tags yourself;
the rule for themes is to read through `q`, and to read only what the page shows. A page that
reads a singleton (a header or footer) is purged whenever the singleton changes.

Pages are cached per URL with meaningful query parameters (`?page=`, `?q=`) and junk ones
(`utm_*`, `fbclid`) stripped. A deploy that changes the theme starts from an empty cache by
itself, because the build id is part of every cache key.

## Budget

On the Workers Free plan every request must fit 10 ms of CPU, at the cost of a fresh isolate
(see [free-plan.md](free-plan.md)). The starter theme is measured against that; **a custom theme
is outside the guarantee**, but the same tools measure it. What a theme controls:

- **Reads.** A page makes one D1 batch, however many `q` calls `load` makes (see
  [The loader](#the-loader)). Read what the page shows and nothing else, and keep `load` free of
  side effects, because it runs as a dry run first (twice on an item route). An item page reads
  the related entries `load` shows, cut in field order (see the loader).
- **Size.** Render at most `limits.listPageSize` items per list (a route with a higher `perPage`
  fails the config check), and expect relations beyond `limits.relationsPerPage` to be cut.
  List related entries with `q.getMany`: a related view costs a few rows, where a whole entry
  costs its rich text and its own relations. A list page and search results are related views
  already; reading them whole in `load` costs that again. Rich text is at most
  `limits.richTextBytes` per language, so a page's worst case is bounded; test the heaviest
  content you will publish, not the typical one.
- **Work in the view.** The JavaScript of `view` and `layout` is the warm budget: keep a hot path
  to about 1.5 ms. Avoid loops over every entry, large string building, sorting or filtering in
  the view that a query could do, and anything that runs a regular expression over a whole body.
- **Pages are cached.** A cache hit costs no D1 and no rendering, so the budget bites only on a
  miss: the first view after a publish, a purge, or a deploy.

To measure a theme, deploy a staging copy and run `nilpress bench --suite free` (see
[free-plan.md](free-plan.md#measure-your-theme) and [cli.md](cli.md#the-free-plan-suite)); pass
`--item` with the path of your heaviest page. A class whose p90 is over 7 ms, or with a sample
over 10 ms, names the page to fix.

## Helpers on `ctx`

| Helper | Use |
|---|---|
| `ctx.t(key)` | A theme string: the render locale, then the default locale, then the theme's first language, then the key itself. |
| `ctx.url(key, params, locale)` | The path of a route. |
| `ctx.img(media, { sizes, priority, alt })` | An `<img>` with `srcset`; `priority` preloads it. |
| `ctx.richText(value)` | The HTML of a `richText` field read through the loader. |
| `ctx.head.add(node)`, `ctx.head.render()` | Add elements to `<head>` from a view; the layout renders them. |
| `ctx.seo(input)` | See [SEO](#seo). |
| `ctx.jsonLd` | `website`, `organization`, `breadcrumbs`, `article`, `fromSchema` structured data. |
| `ctx.form(name)` | `{ action, honeypot, turnstileSiteKey, script, attachments }` for a public form. |
| `ctx.asset(path)` | The URL of a theme asset. |
| `ctx.options`, `ctx.cssVars` | Theme options and CSS variables. |
| `ctx.site` | The site settings in the render locale. |
| `ctx.alternates` | locale to path of this page in each locale it exists in (for a language switcher). |
| `ctx.entry`, `ctx.params`, `ctx.page`, `ctx.query`, `ctx.preview`, `ctx.status`, `ctx.config` | The page being rendered. |

A form in a theme (see [content-types.md](content-types.md#forms)):

```tsx
import type { RenderContext } from '@nilpress/core'

export function ContactForm({ ctx }: { ctx: RenderContext }) {
  const form = ctx.form('contact')
  return (
    <form method="post" action={form.action}>
      <input type="text" name="name" required />
      <input type="email" name="email" required />
      {/* Hidden from people; bots fill it in. */}
      <input type="text" name={form.honeypot} tabindex={-1} autocomplete="off" />
      {form.turnstileSiteKey !== null ? (
        <div class="cf-turnstile" data-sitekey={form.turnstileSiteKey} />
      ) : null}
      <button type="submit">{ctx.t('send')}</button>
    </form>
  )
}
```

`turnstileSiteKey` is set only when the form uses Turnstile and both Turnstile keys are set. The
theme must load Cloudflare's Turnstile script for the widget to render.

A form post carries text fields only and is at most 64 KB. A larger post is refused before it is
read: an HTML post gets a page that says files need JavaScript (the theme string
`form.files_need_js`), a JSON post a 413.

### Forms with attachments

Files never travel in the form post. For a form with `attachments()` fields, `ctx.form(name)`
gives `script`, the URL of the forms script that Nilpress builds, and `attachments`, each field's
`{ field, max, maxBytes, accept }`. Load the script with `defer` and mark the form with
`data-nilpress-form`. On submit, when files are chosen, the script asks for an upload ticket,
sends each file straight to R2, then posts the other fields as JSON with the ticket. It follows the
form's `redirect`, or replaces the form with `data-nilpress-sent` (default "Sent. Thank you!").
When the send fails it shows `data-nilpress-error` (default: the server's message), enables the
submit button again and fires `nilpress:error` on the form. A retry with the same files reuses the
ticket and the files already sent, and posts only the fields again: the Turnstile token was spent
on that ticket. Choosing other files, or a ticket the server refused or that is about to expire,
drops the ticket and resets the Turnstile widget (`turnstile.reset()`) for the next one. Without
chosen files it does nothing, and the browser posts the form itself.

Post the form urlencoded, so that a visitor without JavaScript can still send the text fields.
Hide the file input until the script runs (it shows every `data-nilpress-files` element of the
form), and say in `<noscript>` why it is missing:

```tsx
import type { RenderContext } from '@nilpress/core'

export function QuoteForm({ ctx }: { ctx: RenderContext }) {
  const form = ctx.form('quote-request')
  const photos = form.attachments.find((a) => a.field === 'photos')
  return (
    <form
      method="post"
      action={form.action}
      enctype="application/x-www-form-urlencoded"
      data-nilpress-form=""
      data-nilpress-sent={ctx.t('form.sent')}
    >
      <input type="text" name="name" required />
      {photos !== undefined ? (
        <>
          <p data-nilpress-files="" hidden>
            <input type="file" name={photos.field} accept={photos.accept.join(',')} multiple />
          </p>
          <noscript>{ctx.t('photos_need_js')}</noscript>
        </>
      ) : null}
      <input type="text" name={form.honeypot} tabindex={-1} autocomplete="off" />
      <button type="submit">{ctx.t('send')}</button>
      {form.script !== null ? <script src={form.script} defer /> : null}
    </form>
  )
}
```

A theme script of its own that listens for `submit` runs first when it is loaded first; it can
cancel the submit (`preventDefault()`) to stop the forms script, for example while it is still
shrinking photos.

## SEO

The layout calls `ctx.seo()` inside `<head>`; views call `ctx.seo({ title, description, image,
type, noindex })` to set values. The first value set wins, and a view runs before the layout, so
a view overrides what the layout would use. Nilpress resolves the rest: the title template, the
canonical URL, `hreflang` alternates, Open Graph and Twitter tags, and `noindex` (from the
entry's `seo` group). Status pages (404, 410) get no canonical URL or hreflang.

Nilpress also serves `/robots.txt`, `/sitemap.xml` (an index of per-collection and per-locale
files of at most `limits.sitemapChunk` URLs each, 250 on Free, plus `/sitemap-pages.xml` for
static routes), and an Atom feed when the theme sets
`feed: { collection, path, limit }` (default path `/feed.xml`, 20 entries). Add `sitemap: false`
to a static route that should not be listed. Entries with `seo.noindex`, and pages shown through
locale fallback, are left out of sitemaps.

## Assets

Files in `theme/assets/` (or a theme package's `assets/`) are copied by `nilpress build` to
`/assets/<theme name>/…` with a content hash in the file name, and served as static files with a
year-long immutable cache: no Worker request, no purge. Use `ctx.asset('site.css')` to get the
hashed URL; it looks in the active theme's assets, then in `theme/assets/` of the site, and
throws on an unknown path.

Because names are hashed and files are copied as they are:

- Nilpress does not rewrite `url()` references inside CSS. A `url(logo.png)` in `site.css` points
  at the unhashed path and breaks. Reference files from templates through `ctx.asset`, or from
  CSS with a stable path you serve from `public/`.
- Files in `public/` are copied to the site root as they are (`favicon.ico`,
  `site.webmanifest`, `og-default.png`). The names `admin/`, `assets/`, `api/`, `media/`,
  `forms/`, `_headers`, `_redirects`, `robots.txt`, `index.html`, `sitemap*.xml` and the feed
  path are reserved, and the build refuses them. `index.html` is reserved because a static file
  for `/` is served before the Worker runs and would shadow the home page the Worker renders
  (and its cache and purge).

## Theme options

`options` declares settings editors change in the admin, under Settings, without touching code.
Nilpress adds a `theme` singleton for them:

```tsx
import { boolean, color, defineTheme, select, text } from '@nilpress/core'

export default defineTheme({
  name: 'brand',
  options: {
    accent: color({ default: '#1f4fd8' }),
    tagline: text({ localized: true }),
    layout: select(['wide', 'narrow'], { default: 'wide' }),
    show_hero: boolean({ default: true }),
  },
  layout: ({ ctx, children }) => (
    <html lang={ctx.locale}>
      <head>{ctx.cssVars({ accent: String(ctx.options.accent) })}</head>
      <body data-layout={String(ctx.options.layout)}>{children as never}</body>
    </html>
  ),
  notFound: () => <h1>Not found</h1>,
  routes: { home: { path: '/', view: () => <h1>Hello</h1> } },
})
```

Option kinds: `text`, `textarea`, `number`, `boolean`, `select`, `color`, `image` and `group`;
only `text` and `textarea` can be localized. `default` is used until a value is saved. Read
values with `ctx.options` (defaults applied). `ctx.cssVars({ name: value })` writes a
`<style>:root{--name:value}</style>` for colours, numbers with a unit and plain keywords only.

## Theme packages

A theme can be an npm package, shared by many sites. The convention:

- `package.json` has `"nilpress": { "type": "theme", "name": "<theme name>", "assets": "assets" }`.
  The default export is a `Theme` whose `name` equals `nilpress.name`.
- Name it `nilpress-theme-<name>` or `@<scope>/nilpress-theme-<name>`. The theme name matches
  `^[a-z][a-z0-9-]{0,40}$`; `local` is reserved for the site's own `theme/`.
- It ships `dist/` (what sites import), `src/` (so `nilpress theme eject` can copy it) and
  `assets/`. `@nilpress/core` and `hono` are peer dependencies.
- Its assets are served at `/assets/<name>/…`.

A site uses one with `theme` in its config:

```ts
import { defineConfig } from '@nilpress/core'
import theme from '@nilpress/theme-starter'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  theme,
})
```

### Change a theme without copying it: `extendTheme`

`extendTheme(base, overrides)` returns a new theme with routes, strings, options, layout,
`notFound`, `gone` or `feed` changed. Routes merge per key (a partial route merges into the
base route; `null` removes it), strings merge per locale, options merge per key (`null` removes).
The result keeps the base theme's name, so its assets keep resolving, and files in your
`theme/assets/` are found through the `local/` fallback of `ctx.asset`.

```tsx
import { defineConfig, extendTheme } from '@nilpress/core'
import theme from '@nilpress/theme-starter'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  theme: extendTheme(theme, {
    strings: { en: { hero_cta: 'Book a visit' } },
    routes: { services: null },
  }),
})
```

### Take full control: `nilpress theme eject`

`nilpress theme eject` copies the theme package's `src/` to `theme/`, its assets to
`theme/assets/`, makes the theme `local` and points your config at `./theme`. It prints the
dependency to remove. Use `--force` to overwrite an existing `theme/`.

### Publish your own theme

Build `dist/` with your bundler, and publish `dist/`, `src/` and `assets/` with the
`nilpress` field above. Keep `@nilpress/core` a peer dependency so the site's single copy is
used. The first-party theme is a working example: [`themes/starter`](../themes/starter).
