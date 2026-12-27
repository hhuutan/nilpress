# Content types

Collections, singletons and forms are declared in `nilpress.config.ts`. `nilpress migrate
generate` turns the declarations into D1 tables; see [cli.md](cli.md#migrations).

## Collections and singletons

```ts
import { defineCollection, defineConfig, defineSingleton, slug, text } from '@nilpress/core'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en', 'vi'] },
  collections: [
    defineCollection('categories', {
      label: { en: 'Categories', vi: 'Danh mục' },
      drafts: true,
      access: { read: 'public' },
      routes: { list: '/categories', item: '/categories/:slug' },
      fields: {
        name: text({ required: true, localized: true }),
        slug: slug({ localized: true, from: 'name' }),
      },
    }),
  ],
  singletons: [
    defineSingleton('contact-info', {
      drafts: true,
      access: { read: 'public' },
      fields: { hours: text({ localized: true }) },
    }),
  ],
})
```

A collection holds many entries; a singleton holds exactly one (site settings, a contact page).

| Option | Default | Meaning |
|---|---|---|
| `label` | the name | Admin name: a string, or locale to string. |
| `fields` | required | The fields, by name. |
| `drafts` | `false` | Keep a draft version apart from the live one: see below. |
| `fallback` | `'hide'` | What a locale without a translation does: `'hide'` (404, left out of lists) or `'default'` (show the default-locale content, not indexed). |
| `routes` | none | Public URLs: `list` and `item`, each a path or a locale to path map. `:slug` is the entry's slug field. A locale missing from a map uses the default locale's path, else the first path listed. Singletons have no routes. |
| `access` | `<name>.<action>` | The permission each action needs: `read`, `create`, `update`, `delete`, `publish`. `'public'` lets anonymous visitors read live entries. |
| `schema` | none | A schema.org type and a property to field map, for JSON-LD. |

A route needs a matching theme route (`<name>:list`, `<name>:item`): see
[themes.md](themes.md). Collections with an item route get a built-in `seo` field group (title,
description, share image, canonical address, `noindex`).

The names `site`, `theme`, `media`, `audit`, `forms` and `plugins` are reserved. The built-in
`site` singleton holds the site settings, and a theme with options adds a `theme` singleton.

## Field kinds

| Builder | Stores | Options | Default |
|---|---|---|---|
| `text()` | one line | `maxLength`, `pattern` | at most 500 characters |
| `textarea()` | several lines | `maxLength` | at most 20,000 characters |
| `richText()` | a document, rendered to sanitized HTML on save | none | 2,000 nodes, 200,000 characters, depth 8 |
| `number()` | a number | `integer`, `min`, `max` | none |
| `boolean()` | yes or no | none | none |
| `date()`, `datetime()` | an ISO date or datetime | none | none |
| `select(options)` | one of the listed values | `optionLabels` | none |
| `slug()` | a URL segment | `from`: the `text` field it is made from | none |
| `image()`, `images()` | a media image, or several | `max` (images) | `images`: at most 100 |
| `file()` | a media file | none | none |
| `relation(to)` | an entry of another collection | `many: true` for several | none |
| `json()` | any JSON | none | at most 65,536 bytes |
| `color()` | `#rrggbb`, lower-cased | none | none |
| `group(fields)` | a nested object | its own fields | none |

Every field also takes `required`, `localized`, `searchable`, `label` and `help` (the last two
are a string or a locale map). Rules checked at startup:

- Field names match `^[a-z][a-z0-9_]{0,62}$`, never contain `__`, and are not generated names
  (`id`, `created_at`, `updated_at`, `locale`, `rank`, …).
- Inside a `group`, fields cannot be `localized` or `searchable`, and `richText` and
  many-relations are not allowed. A group as a whole can be localized.
- `slug({ from })` needs a `text` field; `relation` targets must exist and not be singletons.

Phone numbers are a `text` field made by `phone()` (see [Forms](#forms)).

### Filterable fields

Mark a field `filterable: true` when anonymous API clients (or a theme's `where`) filter a list on
it, for example `featured: boolean({ filterable: true })`. The live table then gets an index on
`(field, created_at, id)`, so the newest entries that match are read without scanning the others,
and with the default newest-first order the rows read by a filtered list stay the same as the
collection grows. (In a locale that few entries have, they grow with the entries that match the
filter: see [api.md](api.md#anonymous-requests).)

An anonymous API request can filter on filterable fields only. Signed-in requests and a theme's
reads can filter on the other shared fields too, without the index: such a list reads the
collection's entries to find those that match.

- It is allowed only on shared, top-level fields of a collection, of kind `text`, `number`,
  `boolean`, `select`, `slug`, `date`, `datetime` or a single `relation`. Anywhere else (a
  localized field, `richText`, a many-relation, a field inside a `group`) the config fails with
  `filterable is only supported on shared text, number, boolean, select, slug, date, datetime and single relation fields`.
- It does not apply to a singleton.
- It costs about one more row written per save, per filterable field.

Adding the option to an existing collection creates an index: run `nilpress migrate generate`
and apply the migration.

## Localization

`localized: true` stores a value per locale; a field without it is shared by every locale
(images, prices, flags). Slugs are usually localized, so each language gets its own URL.

```ts
import { defineCollection, image, richText, slug, text } from '@nilpress/core'

export const projects = defineCollection('projects', {
  fallback: 'hide',
  routes: {
    list: { en: '/projects', vi: '/du-an' },
    item: { en: '/projects/:slug', vi: '/du-an/:slug' },
  },
  fields: {
    title: text({ required: true, localized: true, searchable: true }),
    slug: slug({ localized: true, from: 'title' }),
    body: richText({ localized: true, searchable: true }),
    cover: image(),
  },
})
```

The default locale has no URL prefix; others do (`/vi/…`). A page shown through
`fallback: 'default'` is served but never indexed: it is left out of sitemaps and `hreflang`,
and its canonical URL points at the entry's page in its own locale.

### Moving a field between shared and localized

Change `localized` and run `migrate generate`:

- **Shared to localized** copies the value into every locale's row. It is not a destructive
  migration.
- **Localized to shared** keeps each entry's default-locale value and drops every other locale's, so
  it is destructive: `migrate generate` refuses until you add `--allow-destructive`, and the
  migration is marked `-- nilpress: destructive` (which also triggers the pre-apply backup).

## Drafts, review and publishing

With `drafts: true` an entry has a live version (what visitors see) and a draft version
(what editors work on). Saving writes the draft and changes nothing public. **Publish** (the
`publish` permission) copies the draft to live and purges the affected pages: on a custom
domain with a purge token, the live page updates within a few seconds (the purge reaches the
edge about 2–3 seconds after the publish response). A burst of publishes first spends the
zone's purge allowance (about 25 purges, refilled at one every 12 seconds); after that, the
purges queue and the one-minute cron sends them, so a page can lag by 1–2 minutes. **Request
review** marks a draft for someone with `publish` to look at; the review queue lists them.
Unpublish takes an entry offline.

Without `drafts`, every save is a publish. Draft previews: add `?preview=1` to a public URL while
signed in; previews bypass the cache.

## Relations

```ts
import { defineCollection, relation, text } from '@nilpress/core'

export const projects = defineCollection('projects', {
  fields: {
    title: text({ required: true }),
    category: relation('categories'),
    related: relation('projects', { many: true }),
  },
})
```

A relation stores entry ids. A many-relation keeps their order and gets its own table. A
theme reads related entries through `q.getMany`, as related views without rich text or
relations of their own, and a whole entry through `q.get`: see [themes.md](themes.md#the-loader).

## Search

Mark `text`, `textarea` and `richText` fields `searchable: true` (not inside a group) and
the collection gets a full-text index (SQLite FTS5) that is kept in step on every save. The
public `search` theme route and the API's `q` parameter query it. After a restore, after
deleting entries with SQL, or if the index ever drifts, rebuild it with `nilpress reindex` (run it while nobody is editing).

The index is kept in the order of the entries' creation dates, which is how a search page reads only
its newest matches. If you import entries with SQL, write `created_at` as
`2026-01-31T08:00:00.000Z`, give them random ids, and reindex after the import; see
[scaling.md](scaling.md#the-search-index).

## Forms

Forms take submissions from anonymous visitors, store them, and list them in the admin inbox.

```ts
import { attachments, defineConfig, defineForm, phone, select, text, textarea } from '@nilpress/core'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  forms: [
    defineForm('quote-request', {
      label: 'Quote requests',
      turnstile: true,
      redirect: 'thanks',
      fields: {
        name: text({ required: true }),
        phone: phone({ required: true }),
        service: select(['kitchen', 'bathroom', 'other']),
        message: textarea(),
        photos: attachments({ max: 3 }),
      },
      statuses: { new: 'New', contacted: 'Contacted', won: 'Won', lost: 'Lost' },
    }),
  ],
})
```

| Option | Meaning |
|---|---|
| `fields` | `text`, `textarea`, `number`, `boolean`, `date`, `select`, `phone()` and `attachments()`. |
| `statuses` | Status key to label. The first is the status a new submission starts in. |
| `turnstile` | Require a Turnstile token when `TURNSTILE_SECRET_KEY` is set. |
| `redirect` | Where a successful HTML post goes: a theme route key, or a site path. Without it, a built-in "sent" page. |
| `access` | Permissions for `read`, `update` and `delete`; default `forms.<name>.<action>`. |

Submissions go to `POST /forms/<name>`; a theme renders the HTML form (the `ctx.form(name)`
helper gives the action, the honeypot field and the Turnstile site key). The honeypot is hidden
from people and catches simple bots. Each submission is stored in a table `f_<name>`, with the
status, a note, the page it came from and the visitor's country.

### Attachments

`attachments({ accept, max, maxBytes })` lets visitors send files. Defaults: JPEG, PNG and WebP,
up to 3 files of 5 MB each; at most 10 files and 10 MB per file; never SVG; HEIC, HEIF and PDF
only when listed in `accept`. Types are checked by the file's bytes. The attachments of one form
may add up to 25 MB per submission at most (the sum of `max` times `maxBytes`).

A form post carries text fields only, at most 64 KB. Files go first, as uploads, which the forms
script does for the theme (see [themes.md](themes.md#forms-with-attachments)):

1. `POST /forms/<name>/uploads` with `{ files: [{ field, filename, size }], turnstileToken }`
   checks the files against their fields, counts on the form's rate limit, checks Turnstile, and
   answers a ticket that is valid for 15 minutes, with one URL per file.
2. Each file is sent as the raw body of a `PUT` to its URL, with the ticket in the
   `x-nilpress-ticket` header. It is streamed into R2 and refused unless its bytes are a type the
   field accepts.
3. The form is posted with the ticket in `_attachments`. The ticket stands for the rate limit
   and the Turnstile check, and works once.

Uploads that are never sent as a submission are removed when their ticket has expired.

Files are stored in the **private** `FORM_FILES` R2 bucket and served only through the API (and so the admin) to users with the form's `read` permission. Never attach a custom domain to that bucket, and consider a
rate-limit rule for `/forms/*`: see [deployment.md](deployment.md#waf-rate-limits).

### Renaming forms and fields

Rename a form with `migrations/renames.json` (`forms`): its table, permissions and submissions
follow. Form **field** renames are not supported in v1: renaming a field is a drop of the old
column and an add of the new one, and the old values are lost (the migration is destructive, so
the CLI asks for `--allow-destructive`). To keep the values, do the move by hand with
`--write-manual`. See [cli.md](cli.md#migrations).
