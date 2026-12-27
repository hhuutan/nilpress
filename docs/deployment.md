# Deployment

Nilpress runs on Cloudflare: one Worker, two D1 databases, two R2 buckets, the CDN cache and a
cron trigger. This page creates them and deploys. Commands that touch your Cloudflare account
are `wrangler` commands you run yourself; Nilpress never creates cloud resources for you.

You need a Cloudflare account, a domain on it (CDN caching of pages works only on a custom
domain, not on `*.workers.dev`), and `npx wrangler login`. The Workers Free plan is enough to
start: see [scaling.md](scaling.md) for what it limits.

## 1. Databases and buckets

`create-nilpress` prints these commands with your names filled in:

```sh
npx wrangler d1 create my-site-db --location apac
npx wrangler d1 create my-site-aux --location apac
npx wrangler r2 bucket create my-site-media
npx wrangler r2 bucket create my-site-form-files
```

- **D1 location.** `--location` is a hint for where the database lives; `apac` is the default
  here, and `wnam`, `enam`, `weur`, `eeur` and `oc` are the others. Pick the region closest to
  most of your visitors and editors. It cannot be changed after creation.
- **`my-site-aux`** is the second database for anonymous, high-churn tables (`auxDatabase`): see
  [scaling.md](scaling.md#auxdatabase-and-why-it-cannot-be-switched-later). Choose before launch.
- Paste the two `database_id` values the first two commands print into `wrangler.jsonc`,
  replacing `TODO-db-id` and `TODO-aux-id`. The bucket names are already there; create them with
  exactly those names. `npx nilpress doctor` fails until the ids are real.
- Leave the `preview_database_id` values (`my-site-db-local`, `my-site-aux-local`) as they are.
  `wrangler dev` and `--local` commands name the local database after them, not after
  `database_id`, so replacing the TODO ids does not lose the data you made locally.

`wrangler.jsonc` is yours: Nilpress reads it and `nilpress doctor` checks it (bindings `DB`,
`DB_AUX`, `MEDIA`, `FORM_FILES` and `ASSETS`, the cron trigger, placeholder ids, versions of the
installed packages), but never rewrites it.

## 2. The site domain

Attach your domain to the Worker: in the Cloudflare dashboard, Workers & Pages, your Worker,
Settings, Domains & Routes, add a Custom Domain (or add a `routes` entry with
`"custom_domain": true` to `wrangler.jsonc`). Make `site.url` in `nilpress.config.ts` match it.
Until then a site on `workers.dev` works, but do not count on any edge caching there: every view may be rendered and read D1. Use it for previews.

Do not open or look up the site hostname before its Custom Domain exists: DNS resolvers cache
the "no such name" answer (NXDOMAIN) for about 30 minutes, so the site then stays unreachable
from those resolvers for that long, even after the domain is attached.

## 3. Media bucket and domain

By default the Worker serves media from `/media/…`, and every image costs a Worker request.
Serve them from the bucket instead:

1. In R2, open the `MEDIA` bucket, Settings, Custom Domains, and connect a hostname in the same
   zone, such as `media.example.com`.
2. Set `media.publicBaseUrl: 'https://media.example.com'` in `nilpress.config.ts`.
3. Add a **Transform Rule** that sets the response header `X-Content-Type-Options: nosniff` for
   that hostname. The Worker sets it when it serves media; the R2 domain does not.
4. Media files are uploaded with a year-long immutable `Cache-Control`. When a file must stop
   being served at once (a deleted private photo), purge it from the CDN cache of that zone.

Test one image and a range request (`curl -r 0-99 -I`) on the production domain after the first
deploy. Images from the custom domain cost no Worker request.

**The form-files bucket is private. Never attach a custom domain to it.** It holds the files
visitors send with forms; the Worker reads it through the binding and serves a file only to a
user with the form's `read` permission. `nilpress doctor` fails when both bindings point to the
same bucket, but it cannot see custom domains: checking is on you. If you ever connected one,
disconnect it.

## 4. Purge token

Pages are cached at the edge and purged by tag when content changes. That needs an API token:

1. Dashboard, My Profile, API Tokens, create a token with **Zone, Cache Purge** and **Zone, Zone
   Read** for your zone. (Wrangler's own login token cannot purge.) Alternatively give it only
   Cache Purge and set `CF_ZONE_ID` in `vars` (the zone id, a public value, on the zone's
   Overview page), so Nilpress does not look the zone up.
2. Store it: `npx wrangler secret put NILPRESS_PURGE_TOKEN`.

The name is deliberately not one of wrangler's own token variables: wrangler reads
`CLOUDFLARE_API_TOKEN` and a legacy alias of it as its login token, so a purge token exported
under such a name in your shell breaks every wrangler command (`Authentication error [code:
10000]`). `CF_ZONE_ID` is not read by wrangler.

Without a token, pages are cached for about a minute and the
admin warns that public pages may lag. `nilpress dev` never purges and needs no token.

## 5. Turnstile

Forms use Cloudflare Turnstile against spam. Create a widget for your domain in the dashboard,
then set **both keys or neither**:

- the site key, a public value: `"vars": { "TURNSTILE_SITE_KEY": "…" }` in `wrangler.jsonc`;
- the secret key: `npx wrangler secret put TURNSTILE_SECRET_KEY`.

`.dev.vars.example` lists empty values for local use; Cloudflare publishes always-pass test
keys for it. With only one key set, the form widget is not rendered and `doctor` reports it.

## 6. Secrets

Production secrets are set with `wrangler secret put <NAME>` and are never in `wrangler.jsonc`
or the database: `NILPRESS_PURGE_TOKEN`, `TURNSTILE_SECRET_KEY` and, for the first-party plugins,
`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` and `INDEXNOW_KEY`.

**Optional: `NILPRESS_PASSWORD_PEPPER`.** A random secret (for example `openssl rand -base64 32`)
that keys the HMAC of every stored password verifier, so a copy of the database alone is of no
use for guessing passwords. Set it **before** creating users, then never change or lose it:
doing so invalidates every password, and each user must be reset with `nilpress user
set-password` (see [security.md](security.md#passwords)). Passwords stored before you set it are
rewritten with it at their next sign-in.

## 7. Cron

`wrangler.jsonc` has one trigger, `* * * * *`: every minute. Each run does **one** job, in turn:
it sends queued cache purges, delivers queued plugin hooks, deletes expired sessions, passkey
challenges and login attempts, prunes the audit log, or sweeps abandoned uploads. A run stays
within the Workers Free plan's 10 ms of CPU. Keep it as it is.

A Cloudflare account has **5 cron triggers in total**, and each Nilpress site uses one, so a Free
account holds at most 5 sites. A change to the schedule takes about 7 minutes to apply. See
[free-plan.md](free-plan.md).

## 8. Deploy

**A brand-new account first needs a `workers.dev` subdomain.** An account that has never opened
Workers & Pages has none, and Cloudflare refuses cron triggers without one (error 10063); the
deploy is then only partially applied. Open Workers & Pages in the dashboard once (or create the
subdomain there) before the first deploy. This is about the account: `"workers_dev": false` in
`wrangler.jsonc` still keeps the Worker itself off `workers.dev`.

```sh
npx nilpress migrate apply --local        # optional: rehearse locally first
npx nilpress deploy
```

`nilpress deploy` builds, runs `doctor` (a failed check stops it), applies pending migrations
to the remote database (then to `DB_AUX`), and runs `wrangler deploy`. For each remote database
it prints the **Time Travel bookmark** and the command that restores it, then asks to confirm
(`--yes` skips the question). Migrations run **before** the new Worker is uploaded, so the old
Worker briefly runs against the new schema; write migrations that way (add before you remove).
Nobody should edit in that moment when a release adds counters or copied columns: see
[scaling.md](scaling.md#upgrading-to-row-scaling-indexes).
Migrations that can drop or move data are preceded by a backup in `backups/` (`--skip-backup`
skips it).

The printed bookmark is your rollback for data: restore it with the printed
`wrangler d1 time-travel restore` command if a migration goes wrong. Code is rolled back by
deploying the previous commit.

Then create the owner and an API token:

```sh
npx nilpress user create --email you@example.com --role owner --remote
```

Sign in at `https://www.example.com/admin/`, register a passkey for the owner (recommended), and
create an API token with `settings.manage` for `NILPRESS_TOKEN` (used by `nilpress reindex`,
`paths reconcile`, `counters recount` and `cache purge`; `bench` also needs update rights on the
measured collection).

## Staging and preview deployments

Keep a staging or preview copy of a site out of search engines with `indexable: false` in its
`site` config:

```ts
site: { url: 'https://staging.example.com', name: 'Example Co.', indexable: false },
```

`/robots.txt` is then `User-agent: *` and `Disallow: /`, with no sitemap link, and every response
the Worker serves (pages, sitemaps, feeds, redirects, 404s, the API) carries `X-Robots-Tag: noindex`.
Static files served directly by the assets layer (`public/`, theme assets, the admin bundle) do not
carry it; `Disallow: /` still applies to them. The IndexNow plugin sends no pings while
`indexable` is `false`. Give the copy
its own Worker name, databases, buckets and hostname, and leave `indexable` out (it defaults to
`true`) in the production config. Requests to any host other than the one in `site.url`, such as
`*.workers.dev`, already get `noindex` and a disallow-everything `robots.txt` on every site.

## Backups

**Time Travel first.** D1 keeps point-in-time history (7 days on the Free plan): you can
restore a database to any minute. Every remote `migrate apply` that has pending migrations prints the current bookmark.
Use `wrangler d1 time-travel info <database>` any time to read the current one.

**Portable copies with `nilpress backup`.** For a copy you hold yourself:

```sh
npx nilpress backup --remote
```

This writes `backups/<database>-<YYYYMMDD-HHmmss>.sql`, the stamp in UTC (and
`<aux database name>-<stamp>.sql` for `DB_AUX`, so **two files** with `auxDatabase`). `wrangler d1 export` cannot be used: D1 refuses to export
databases with virtual tables, and Nilpress's search index is an FTS5 table. The Nilpress backup
writes the schema and rows, writes search tables empty, and skips transient tables (sessions,
login attempts, passkey challenges, purge queue; `--include-transient` keeps them).

- **R2 is not included.** Media and form attachments live in the buckets: copy them separately
  (for example with `rclone` or R2's own tools).
- **Keep the files private.** Each is created with mode 0600 and holds password hashes, API
  token hashes, passkey public keys, user emails and form submissions. `backups/` is gitignored;
  keep it out of shared drives.
- **Back up while the site is quiet.** The dump reads many statements in turn. Inserts and
  deletes that happen meanwhile (edits, but also form submissions) are detected, and the command
  exits with 1 and keeps the file; in-place updates are not detected. Run it again at a quiet
  moment.

**Restore.**

```sh
npx nilpress restore backups/my-site-db-20261128-090000.sql --remote
npx nilpress restore backups/my-site-aux-20261128-090000.sql --remote
```

A backup is restored into an **empty** database, the one whose binding it names (`--db main|aux`
overrides the choice). To replace a non-empty one, `--force` drops the Nilpress tables first and
asks for the database name (`--confirm-db <name>` answers it without a terminal). For `DB`, the
command then runs `nilpress reindex`, `nilpress counters recount` and `nilpress cache purge` when
`NILPRESS_TOKEN` and a site URL are available, and prints them otherwise. **A restore is not atomic**: it runs the file with
`wrangler d1 execute`. On `--remote` it prints a Time Travel bookmark first: if the restore fails
half-way, use that bookmark to put the database back.

**A backup taken before an upgrade** brings back the schema of its day, with its list of applied
migrations, and the deployed Worker may need a newer one. A backup from before the release that added
the counters has no `np_counters` table, so creating or publishing an entry fails, and so do most
saves, until the migrations are applied:

```sh
npx nilpress restore backups/my-site-db-20261128-090000.sql --remote
npx nilpress migrate apply --remote
npx nilpress reindex
npx nilpress counters recount
npx nilpress cache purge
```

`migrate apply` applies what the restored database does not list as applied. `restore` itself does
not: it prints a reminder, then goes on. So with `NILPRESS_TOKEN` set, it reindexes such a backup,
then stops at the recount with an error and exit code 1. The backup is restored all the same: go on
with `migrate apply`, and run the last three commands after it. Tell editors to stop until then.

## Upgrading a pre-release database

Sites created from a Nilpress build before the first release need the one-time steps below. New
sites need none of them.

- **Reset every password.** Passwords are now derived in the browser and the CLI, so a hash
  stored by a pre-release build cannot be checked: signing in answers `password_reset_required`.
  Each user's password is reset with `npx nilpress user set-password --email <email> --remote`
  (an owner or admin can also reset other users in the admin once signed in; the first owner
  needs the CLI). Resetting ends the user's sessions and keeps their tokens and passkeys.
- **Change the cron expression.** In `wrangler.jsonc`, set `"triggers": { "crons": ["* * * * *"] }`
  (it used to run every 10 minutes); `nilpress doctor` refuses the old one. The change takes about 7
  minutes to apply.
- **Regenerate and apply migrations.** The release adds system tables (purge state, hook
  deliveries, cron jobs, pending uploads). Run `npx nilpress migrate generate`, commit the new
  files in `migrations/` and `migrations-aux/`, then `npx nilpress migrate apply --remote`.

- **Rebuild the search index.** Search rows now use rowids derived from the entry, locale and
  version, and saves remove only those. Rows written by an older build are never removed, so
  search keeps matching text an entry no longer contains. For each search table
  (`c_<collection>_fts`, one per collection with searchable fields), empty it, then reindex:

  ```sh
  npx wrangler d1 execute <DB database name> --remote --command "DELETE FROM c_<collection>_fts"
  NILPRESS_TOKEN=<token> npx nilpress reindex --url https://www.example.com
  ```

  Search returns fewer results until the reindex has finished.
- **Upgrade the schema snapshot.** If `migrations/_snapshot.json` has `"version": 1`, run
  `npx nilpress migrate generate` once with no `migrations/renames.json` and no other change to
  `nilpress.config.ts`: it rewrites the snapshot as version 2 (apply any migration it also
  writes, as usual). Renames and removals that need system-data cleanup only work from a
  version-2 snapshot.
- **`auxDatabase` stays as it is.** It cannot be switched on for an existing site (`migrate
  generate` refuses; see [scaling.md](scaling.md#auxdatabase-and-why-it-cannot-be-switched-later)).
  A site created without it keeps every table in `DB`.

## WAF rate limits

Anonymous endpoints are protected by Nilpress's own throttles, but the first line of defence is a
Cloudflare **rate limiting rule** at the edge, which stops a flood before it costs a Worker
request or CPU. In the dashboard, Security, WAF, Rate limiting rules.

**On a Free zone** you get one rule, a 10-second counting period, counting by IP, and Path as
the only request field. Create it with this expression:

```
(http.request.uri.path eq "/api/v1/auth/login") or (http.request.uri.path wildcard "/api/v1/auth/passkeys/login/*") or (http.request.uri.path wildcard "/forms/*")
```

Set 5 requests per 10 seconds per IP, action Block, duration 10 seconds. It caps the request
volume of sign-in and form submissions (one submission can be up to 25 MB, and a burst can
exhaust the Worker isolate's 128 MB of memory). It does not replace Nilpress's own login
throttle, the per-account backoff or Turnstile, which cover the rest (see below).

The same rule can also cover the anonymous reads that bypass the edge cache with a new query
string each time, and so read D1 rows on every request (see
[free-plan.md](free-plan.md#d1-daily-quotas)): add
`or (http.request.uri.path eq "/search")` (your search route's path). Leave
`/api/v1/collections/*` out on a Free zone: the admin reads and writes through it, the single
rule cannot filter by method or cookie, and 5 requests per 10 seconds would block editors (and
a headless front end that reads it from one address). To limit the API, use a Pro zone rule
restricted to `GET` and to requests without the session cookie (below), or leave it unlimited.

**On Pro and above** you can add separate rules with their own periods:

| Path | Why | Starting point |
|---|---|---|
| `/forms/*` (POST) | One submission can be up to 25 MB; a burst can exhaust the Worker isolate's 128 MB of memory. | 5 requests per minute per IP |
| `/api/v1/auth/*` | Sign-in and passkey endpoints. | 20 per minute per IP |
| `/search` | An uncached query reads D1 (about 220 rows on the reference site for any word, once the [search index](scaling.md#the-search-index) is in date order). | 30 per minute per IP |
| `/api/v1/collections/*` (GET, and no `__Host-np_session` cookie) | Each new `offset` or query string is a cache miss that reads D1 (about 560 rows for a first page of 20 and 4,000 for 100 entries at offset 500, the deepest an anonymous request may ask for, on the reference site; up to 10,700 for a search once the [search index](scaling.md#the-search-index) is in date order, and more on a site with thousands of entries on one instant). Restrict the rule to `GET` and to requests without the admin's session cookie (`not http.cookie contains "__Host-np_session"`), or it counts the admin's own requests and blocks editors. | 60 per minute per IP |

The numbers are examples to tune. The periods, counting options and the number of rules depend on
your zone plan: see Cloudflare's current limits for rate limiting rules.

**The login throttle and shared addresses.** Nilpress counts sign-in attempts before it checks the
password. An (email, address) pair, and an address alone, are locked for 15 minutes after 10
attempts in 15 minutes. Everyone behind one address shares that count (an office or a mobile
carrier's NAT), and an IPv6 address counts as its /64 network. The email alone never locks an
account for good (so nobody can lock the owner out permanently from elsewhere). After 5 failures
it asks for Turnstile when Turnstile is configured; without Turnstile it backs off instead, from
30 seconds after 10 attempts, doubling up to 15 minutes (see
[security.md](security.md#authentication)). Every attempt counts, even one a lock refuses. Each
backoff lasts at most 15 minutes, but guessing, even from a single address and well below the
rate limits above, can keep the owner's password sign-in backed off for as long as it continues.
These rate limiting rules do not prevent that; configuring Turnstile does. Passkey sign-in is
never slowed. The owner's own retries during a backoff also count against their address's limit,
so retrying again and again can lock that address for 15 minutes: sign in with a passkey instead.
`nilpress doctor` warns when a public site has no Turnstile. A locked owner can always run
`nilpress user set-password` from the CLI.

## Other notes

- **Zones that inject scripts into HTML.** Cloudflare features that rewrite pages at the edge
  (bot-detection JavaScript, Rocket Loader, email address obfuscation) change the
  served HTML. The admin has a strict content security policy and scripts added there may be
  blocked; if pages or the admin misbehave, switch these features off for the zone or add
  exceptions for `/admin/*`.
- **Bot management and the daily quota.** See [scaling.md](scaling.md#the-free-plans-hard-ceiling).
- **Security headers and CSP.** See [security.md](security.md#content-security-policy-and-headers).
