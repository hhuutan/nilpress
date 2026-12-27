# Configuration

A site is configured by the default export of `nilpress.config.ts`, built with `defineConfig`.
Nilpress validates it when the Worker starts and in every CLI command that reads it; an invalid
config stops with a list of problems.

A complete example is [`examples/starter/nilpress.config.ts`](../examples/starter/nilpress.config.ts).
This page lists every option and its default.

```ts
import { defineConfig } from '@nilpress/core'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
})
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `site.url` | required | The public origin: `https:`, no path, no port. |
| `site.name` | required | The site name, used in titles and structured data. |
| `site.trailingSlash` | `'never'` | `'never'` or `'always'`: the canonical form of public URLs. |
| `site.indexable` | `true` | `false` keeps the site out of search engines, for staging: `/robots.txt` disallows everything and links no sitemap, and every response the Worker serves carries `X-Robots-Tag: noindex`. Static files served directly by the assets layer (`public/`, theme assets, the admin bundle) do not carry it; `Disallow: /` still applies to them. The IndexNow plugin sends no pings. See [deployment.md](deployment.md#staging-and-preview-deployments). |
| `locales.default` | required | The default locale, like `en` or `en-US`. It has no URL prefix. |
| `locales.available` | required | Every locale of the site, including the default. Other locales are prefixed (`/vi/…`). |
| `collections` | `[]` | Collections: see [content-types.md](content-types.md). |
| `singletons` | `[]` | Singletons: one entry each. |
| `forms` | `[]` | Public forms, posted to `/forms/<name>`. |
| `theme` | none | A theme: see [themes.md](themes.md). |
| `plugins` | `[]` | Plugins, in order: see [plugins.md](plugins.md). |
| `cache.maxAgeSeconds` | `86400` | How long the CDN keeps a page (60 to 31,536,000). Browsers always revalidate. |
| `audit.retentionDays` | `180` | How long audit rows are kept (1 to 3650). |
| `media.publicBaseUrl` | none | The origin of the R2 custom domain serving `MEDIA`. Without it, the Worker serves media. |
| `media.fileTypes` | `['application/pdf']` | Content types accepted for non-image uploads. Markup types are never accepted. |
| `auth.sessionIdleDays` | `7` | A session ends after this many idle days. |
| `auth.sessionMaxDays` | `30` | A session ends this many days after sign-in, however active. Not below `sessionIdleDays`. |
| `platform` | `'free'` | `'free'` or `'paid'`: the Workers plan, which selects the default `limits`. |
| `limits` | the platform's | Overrides of the platform limits. |
| `auxDatabase` | `false` | Keep anonymous, high-churn tables in a second D1 database (`DB_AUX`). |
| `performance.warmUp` | `true` | Run the site's hot code paths when the Worker starts, so a fresh isolate's first requests are not slowed by compiling them: `true`, `false` or `{ passes }`. See [`performance`](#performance). |

Three notes on the table:

- `site.url` must not carry a port. IndexNow also needs the hostname to match, so a port is a
  config error.
- Locale codes are `xx` or `xx-XX`.
- Names of collections, singletons and forms match `^[a-z][a-z0-9-]{0,62}$`; field names match
  `^[a-z][a-z0-9_]{0,62}$` and never contain `__`.

## `auth`

```ts
import { defineConfig } from '@nilpress/core'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  auth: { sessionIdleDays: 7, sessionMaxDays: 30 },
})
```

Passwords have no settings. The browser and the CLI derive a key from the password with
PBKDF2-SHA256 at 600,000 iterations, and the Worker stores and checks an HMAC of that key, so
a sign-in never runs PBKDF2 on the server. Set the optional `NILPRESS_PASSWORD_PEPPER` secret to
key that HMAC: stored passwords written without it are rewritten at their next sign-in. Keep
it once set: a password stored with it cannot be checked without it.

A password stored by a pre-release version cannot be checked this way: its sign-in answers
`password_reset_required`, and `nilpress user set-password` (see [cli.md](cli.md)) resets it.
`auth.passwordIterations` was removed: a config that still sets it fails to load.

## `platform` and `limits`

Some limits depend on the Workers plan: queries and CPU per invocation. `platform` selects the
defaults for the sizes below; `limits` overrides any of them with an integer from 1 up to the
paid value.

The Free values are set from runs on a Workers Free account, and one is raised only after an
account run at the new value; see [free-plan.md](free-plan.md#limits) for how each was chosen.
The project's limit sweep (`node --max-semi-space-size=64 scripts/budgets/sweep.mjs`) proposes
candidates from the CPU proxy, and is advisory: the proxy cannot see work that grows with the
rows a request reads. A `limits` override above the Free value while `platform` is `'free'`
is allowed, and logs once that requests may exceed the Workers Free CPU limit.

| Limit | Free | Paid | What it sizes |
|---|---|---|---|
| `listPageSize` | 36 | 100 | Most items a theme list route shows per page. A theme route whose `perPage` is higher fails the config check. A route without `perPage` shows 20, or this limit when it is lower. |
| `relationsPerPage` | 20 | 500 | Most related entries a page renders. Further ones are cut, in field order, with a one-time warning in the Worker's log; the content itself stays valid. |
| `searchResults` | 30 | 50 | Results the search page shows, and reads from each collection. |
| `sitemapChunk` | 250 | 50,000 | URLs in one sitemap file; more are split into several files. |
| `maintenanceBatch` | 5 | 500 | Entries one `reindex`, `paths reconcile` or `counters recount` call processes. |
| `maintenanceBytes` | 20,000 | 2,000,000 | Bytes of search text one call processes. |
| `csvChunkRows` | 250 | 20,000 | Rows in one request of the form CSV export; the admin joins the pages into one download. |
| `richTextBytes` | 4,096 | 1,000,000 | Largest rich text value (its JSON) in one language of an entry. A larger one is refused with a `too_large` validation issue on its field. |
| `jsonBodyBytes` | 16,384 | 8,388,608 | Largest JSON request body. A larger one is refused with a 413 before it is parsed. On Free it is four times `richTextBytes`: a write with rich text at the cap in four or more locales (or several rich text fields near the cap) gets a 413, so send such an entry a few locales at a time (a write changes only the locales it names). |
| `deliveriesPerTick` | 5 | 20 | Hook deliveries one scheduled tick sends. |
| `auditPruneBatch` | 1,000 | 5,000 | Audit rows one prune call deletes. |
| `cleanupBatch` | 1,000 | 5,000 | Expired sessions, challenges and login attempts one cleanup call deletes, per table. |

Some features need `platform: 'paid'`, whatever the limits: the single-request CSV export
(`GET /api/v1/forms/<name>/export.csv?all=1`) answers `409 paid_plan_required` on Free. The
admin exports in pages on both plans.

```ts
import { defineConfig } from '@nilpress/core'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  platform: 'paid',
  limits: { sitemapChunk: 10_000 },
})
```

Purge limits depend on the zone plan, not the Workers plan, and do not change with `platform`.
See [scaling.md](scaling.md) for when to switch.

## `auxDatabase`

With `auxDatabase: true`, these tables live in a second D1 database bound as `DB_AUX`:
every form-submission table (`f_*`), `np_login_attempts`, `np_webauthn_challenges`,
`np_purge_queue`, `np_form_uploads_pending`, `np_jobs` and `np_deliveries`. Everything else,
including the audit log, sessions and media usage, stays in `DB`. Migrations for the second database go to `migrations-aux/`. The starter turns it on.
Choose before launch: see [scaling.md](scaling.md#auxdatabase-and-why-it-cannot-be-switched-later).

```ts
import { defineConfig } from '@nilpress/core'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  auxDatabase: true,
})
```

`wrangler.jsonc` then needs a second D1 binding named `DB_AUX` with
`"migrations_dir": "migrations-aux"`. `nilpress doctor` checks it.

## `media`

```ts
import { defineConfig } from '@nilpress/core'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  media: {
    publicBaseUrl: 'https://media.example.com',
    fileTypes: ['application/pdf'],
  },
})
```

Without `publicBaseUrl`, media URLs are root-relative and every image costs a Worker request.
With it, images come from the R2 bucket's custom domain and cost none: see
[deployment.md](deployment.md#3-media-bucket-and-domain). Uploads are checked by their content,
not their file name, and SVG and other markup are never accepted.

## `cache`

```ts
import { defineConfig } from '@nilpress/core'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  cache: { maxAgeSeconds: 3600 },
  audit: { retentionDays: 90 },
})
```

Pages are cached by tag and purged when content changes, so a long `maxAgeSeconds` is safe. If
no Cache Purge token is configured, pages on a custom domain are cached for about a minute and
the admin warns that they may lag. On `*.workers.dev`, do not count on any edge caching: every
view may be rendered and read D1. Use it for previews.

## `performance`

A Worker compiles each function the first time it runs, so on a fresh isolate the first page,
the first save and the first sign-in each pay for compiling their code: on Workers Free that
alone can pass the 10 ms CPU limit. With `performance.warmUp` (on by default), the Worker sends
a request of each kind it serves while it starts, to in-memory stand-ins of D1, R2, the cache and
the Cloudflare purge API: in the default locale, one page of each kind of theme route (the first
static page, item page, list and search page), and the item page again in each other locale
(at most 48 pages and crawl documents); the 404 page, the sitemaps, the feed, an anonymous API
read, the first form's submission and attachment upload; the admin's read, save, publish, media
upload, CSV export and reindex, signed in with an API token, and an entry read signed in with a
session; a sign-in and a password change; then a scheduled run of each cron job. Each kind is
sent once, as its first request compiles its code and a second one would mostly add to the
startup. The warm-up makes startup longer, which no request is charged for.

Of the admin's requests, only the entry read (`admin.read`) is warmed with a session. Saves and
publishes are warmed with an API token, which skips the CSRF check, but the admin app signs them
with a session. On an isolate's first one, that session-signed path, CSRF check included, runs
unwarmed as a whole, though its parts run in other warmed requests (the session in the entry
read and the password change, the `Origin` check in the form submission). The bench suite signs
its admin requests with an API token, so it does not measure that path.

`true` sends each request `DEFAULT_WARM_UP_PASSES` times (one pass; the number is exported from
`@nilpress/core`). `{ passes: n }` sends each one `n` times, an integer from 1 to 20: a function
called more often is optimised sooner, and each pass makes startup longer. `{}` is the same as
`true`. On `platform: 'free'`, more than one pass logs a warning once: measured on a Workers
Free account, 4 passes put the Worker Startup Time at 626 ms, over the 300 ms the Free contract
allows, without a better first request. One pass stays the default: on a Workers Free account
on 2026-12-01, 8 rounds without the warm-up had a pooled p99 of 21 ms against 12 ms with it, and
overage on 19 of 37 isolates against 4 of 30, for a startup of 15 to 33 ms against 120 to 157 ms
(see [free-plan.md](free-plan.md#the-account-runs-of-2026-12-01)).

The stand-ins hold made-up entries, never your data, and none of them is kept: they reach no
cache, no binding, no plugin and no log line (plugin hooks and routes are left out of the
warm-up). A custom theme runs with those entries too; its errors
there are silenced, and it is warmed only as far as it renders. In a test,
`await warmUpOf(createWorker(config))` lists each request and scheduled run the warm-up sent,
the endpoint class it stands for, its pass and its status. Turn it off to debug startup:

```ts
import { defineConfig } from '@nilpress/core'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  performance: { warmUp: false },
})
```

## Environment

These are not `defineConfig` options; they are Worker bindings, set in `wrangler.jsonc` or with
`wrangler secret put`. See [deployment.md](deployment.md).

| Name | Kind | Meaning |
|---|---|---|
| `DB`, `DB_AUX` | D1 bindings | Content database; second database with `auxDatabase`. |
| `MEDIA`, `FORM_FILES` | R2 bindings | Media; private form attachments. |
| `ASSETS` | assets binding | The static assets (admin, theme assets, `public/`). |
| `NILPRESS_PURGE_TOKEN` | secret | Cache Purge token. |
| `CF_ZONE_ID` | var | Zone id; with it the token needs only Cache Purge. |
| `TURNSTILE_SITE_KEY` | var | Public Turnstile key. |
| `TURNSTILE_SECRET_KEY` | secret | Turnstile secret. Set both keys or neither. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | secrets | [Telegram plugin](plugins.md#first-party-plugins). |
| `INDEXNOW_KEY` | secret | [IndexNow plugin](plugins.md#first-party-plugins). |
