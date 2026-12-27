# Changelog

## Unreleased

- **Upgrading an existing site.** The new indexes, the copied dates and the counters below come in
  one migration, which keeps and counts the site's data. Run `npx nilpress migrate generate`, read
  its warnings, then run `npx nilpress deploy` on a day with room in the D1 write quota: it applies
  the migration, then deploys. The migration goes first (the new Worker cannot list or save entries
  without it), and nobody should edit until the deploy is done. Afterwards, in this order:
  1. if anyone may have edited, run `npx nilpress counters recount` (the cron also starts a recount by
     itself soon after the deploy);
  2. in any case, run `npx nilpress reindex` once, on another day if the write quota is short.

  The migration writes about one row per entry for each new index, plus one per live language row
  for the copies: 7,383 rows for 1,000 entries, 50 of them in a second language, with 40 drafts
  (measured on local D1). At 10,000 entries in two languages, with one `filterable` field, it writes
  about 100,000 rows, a whole day's quota on Workers Free. What the whole upgrade writes, what an
  edit in between breaks and how to repair it are in
  [docs/scaling.md](docs/scaling.md#upgrading-to-row-scaling-indexes).

- **Breaking:** anonymous lists of the content API (`GET /api/v1/collections/<collection>`
  without a session or a token) select their page through an index only, on every platform. A
  request that breaks a rule answers 400 with the reason; signed-in requests are not affected.
  See [docs/api.md](docs/api.md#anonymous-requests). Migration notes, per change:
  - Filters: at most one `where`, on a field marked `filterable: true`, in the default order.
    Mark the field `filterable: true`, then run `nilpress migrate generate` and apply the
    migration; combine filters, or a filter with another sort, with an API token.
  - Sorts: `created_at` and `published_at` only, either way. Use an API token to sort by
    another field.
  - Offset: at most 500. Page further with `after=<next>`.
  - The answer is `{ items, hasNext, next }`, without `total`, and `count=true` is refused. Read
    `hasNext` to know whether a page follows, or use an API token for `total`.

  At 1,000 and at 10,000 entries, a first page, a page at the offset cap, a page after a cursor,
  a filtered page and a page in a locale few entries have each read the same number of rows
  (measured on local D1). A filtered list in a locale that few entries have is the exception: it
  reads in proportion to the entries matching the filter, about three rows each.

- **Upgrade step: run `nilpress reindex` once**, the last step of the upgrade above: after the
  migration, the deploy and the recount, if there is one. A search now reads its page from the search index
  in the order of creation dates, and stops there: a search page reads 161 rows for a word in every
  entry, at 1,000 and at 10,000 entries (5,032 and 50,032 before), and the API's first page of 20 476
  (measured on local D1). An existing site gets this after one `npx nilpress reindex`; until then its
  searches give the same results at the old cost. It writes about 4 rows an entry in two languages,
  so 10,000 entries take about 40% of a day's write quota on Workers Free. It also removes the rows of
  entries deleted with SQL, or while an older version was deployed after a rollback. No table changes. See
  [docs/scaling.md](docs/scaling.md#the-search-index).

- **Breaking:** anonymous searches of the content API (`q`) go newest or oldest first only.
  - `q` with a `where`, with `ids`, or with a `sort` other than `created_at` answers 400: use an API
    token.
  - In another language of a collection with `fallback: 'default'`, a page may have fewer than `limit`
    items, or none, with `hasNext: true`: follow `next` until it is `null`. `offset` with such a
    search answers 400.
  - A theme's `q.list` and `q.summaries` with `q` are cut the same way in such a language, and
    `hasNext` is then `true`. Search routes get `data.more`, `true` when there are, or may be, matches
    the page does not show; the starter theme says so instead of "Nothing found."

- **Breaking:** on Workers Free (`platform: 'free'`, the default), a theme list route's numbered
  pages stop at a cap, both exported by `@nilpress/core`: `FREE_LIST_MAX_PAGE` (11) for a list
  in the default locale or of a collection without `fallback: 'default'`, and
  `FREE_FALLBACK_LIST_MAX_PAGE` (3) for a list in another locale of a collection with
  `fallback: 'default'`, which checks each entry it skips for a row in either locale and reads
  about three rows for it instead of one. A page past its cap answers 404 without reading the
  list; the page at the cap has `data.hasNext` `false` and `data.pageCount` goes no higher.
  A list page with an offset now selects its page through the index of its sort before it reads
  any row, so a list in one locale reads about one more row for each entry it skips (two
  before): at 36 entries a page, its page 11 reads 472 rows at 1,000 and at 10,000 entries (832
  before), within `page.list`'s cap of 500; a list falling back to the default locale reads 403
  rows at its page 3. Measured on local D1. An ascending sort by `created_at`, or by
  `published_at` of live entries, reads its order from the index too.
  `nilpress bench --suite free`, which reads the default locale's list, counts its pages up to
  `FREE_LIST_MAX_PAGE`. Migration note: link deep
  archives by category or date instead of page numbers past the cap, or run on the paid
  platform.

- Collection lists page by cursor. `GET /api/v1/collections/<collection>` takes `after`, the
  `next` of the previous page, and a signed-in request now answers
  `{ items, total, hasNext, next }`: `next` is the cursor of the page's last entry while entries
  follow it, else `null`, and `hasNext` is known with `count=false` too (the list reads one entry
  past the page). In the default order or by a date, a page after a cursor is read through the
  index of the sort from the cursor's entry on, so it costs no more for the entries before it:
  at 1,000 and at 10,000 entries, a page of 100 after the middle entry reads the same number of
  rows (measured on local D1), where an offset reads at least one row for each entry it skips.
  A cursor is at most 512 characters: when the last entry's sort value does not fit (a long text
  field), the cursor holds its id alone, and such a cursor answers 400 once that entry is
  deleted or unpublished. `after` is refused (400) with `ids` or an `offset` other than 0, with
  another `sort` than the one it was made in, when malformed, and on the admin list
  (`locale=*`), which pages by `offset`. `ContentRepo.list` takes the same `after`
  (`ListQuery.after`) and returns `next`; a theme's `q.list` keeps numbered pages. An anonymous
  request gets `hasNext` and `next` too, without `total` (above), and the edge cache keeps each
  cursor's page apart. See [docs/api.md](docs/api.md), new.

- A collection with localized fields copies each entry's `created_at` and `published_at` into its
  live locale rows (`main__created_at`, `main__published_at`), indexed with the locale, in the
  same write batch. A list in a locale that few entries have (by either date, without a filter)
  then reads the rows of the entries it shows, not those of the whole collection: at 10,000
  entries, a `vi` list where 50 entries have `vi` reads 320 rows instead of 30,236, and a locale
  without entries reads 5 instead of 30,008 (measured on local D1). A publish writes up to two
  more rows (index entries) per locale it publishes.
  Migration note: run `nilpress migrate generate` and apply the migration. Right after adding the
  columns, before indexing them, it fills the copies from the main rows with an `UPDATE`: one row
  written per locale row, then one per locale row for each of the two new indexes: about 30,000
  rows written for 10,000 entries in one locale, and about 70,000 for the whole migration with
  its other indexes (measured on local D1). Apply and deploy together
  (`nilpress deploy` applies the migrations, then deploys): a Worker of the previous version
  writes live locale rows without the copies, and lists in one locale then place those entries
  last. That Worker also fails to unpublish an entry in a locale without a draft (nothing is
  changed). An entry's next live write (a publish, an unpublish of some of its locales, or a save
  in a collection without drafts) fills its own rows in; to fill them all after a late deploy, see
  [docs/scaling.md](docs/scaling.md#upgrading-to-row-scaling-indexes).

- Each collection keeps counters of its entries in `np_counters`: all of them, those not live,
  in review and published, and those with each locale. Every content write moves them in its own
  batch, by what it changes, so they stay equal to a count of the entries. A create writes two
  rows more plus one per locale; a publish or an unpublish writes two more, and a save that
  changes none of the numbers writes none (measured on local D1). The batch fails, and nothing is
  written, when the entry no longer counts as it did when the write read it. So in a collection,
  any write that races a review request now answers `stale_entry` (409), and so does a review
  request that races a write which changes what the entry counts as: a publish, an unpublish, a
  discard, a delete, a save that adds a language, or another review request.
  Migration note: run `nilpress migrate generate` and apply the migration, which creates
  `np_counters` and `np_counter_recounts` and counts the existing entries. Apply and deploy
  together: a Worker of the previous version does not move the counters. After a late deploy,
  run `nilpress counters recount`.

- A list of `ids` keeps the order of the ids without reading the ids again for each entry: 100 ids
  read 2,500 rows instead of 17,350, and 2,527 instead of 7,477 in the admin list (`locale=*`), at
  1,000 and at 10,000 entries (measured on local D1). With a `where` too, the list reads the entries
  it names, not every entry the filter matches: 2,468 rows at 10,000 entries instead of 45,971.

- One entry in the draft version (`?locale=<code>&version=draft`), a page preview, and a list of
  `ids` in the draft version read the rows of the entries they name, not those of the whole
  collection. At 10,000 entries, an entry reads 46 rows instead of 20,136, a preview of an item
  page 239 instead of 161,127, and a list of 100 ids 4,617 instead of 58,197 (measured on local
  D1). A preview finds its entry by slug, so it also reads about 4 rows for each entry that has a
  draft. Two drafts with the same slug could make a preview of it answer 404: now the entry
  with the lower id is shown.

- The rows caps (`rowsReadMax`) of `api.read`, `admin.read` and `admin.dashboard` go down to 12,200,
  7,000 and 2,000 (from 20,000, 20,000 and 12,000). They hold at 1,000 and at 10,000 entries for
  every request that does not grow with the site. A signed-in search, some signed-in lists and a filter in a
  locale few entries have still grow with it, outside the caps: see
  [docs/free-plan.md](docs/free-plan.md#d1-daily-quotas).

- Counters can be counted again. The cron does it every week, 90 entries a tick, in the ticks no
  other job needs; `nilpress counters recount` (`POST /api/v1/system/counters/recount`, with
  `settings.manage`) does it at once, for example after an edit of the database by hand, and
  `nilpress restore` runs it after its reindex. Entries can be written meanwhile. The weekly run
  takes just under 2 hours at 10,000 entries, and reads about 180,000 rows and writes about 760 in
  all with every entry in two languages (measured on local D1). See
  [docs/scaling.md](docs/scaling.md#the-weekly-recount).

- Fixed: when an entry with an unpublished draft was taken offline, in one language or in all, at
  the same moment as someone else published it or discarded its draft, both could succeed. A
  language could then keep a draft that the admin's list of unpublished entries did not show, and
  an entry taken offline in every language could disappear with its content. The later of the two
  now answers `stale_entry` (409), as other racing writes do. For that, taking an entry offline
  now always changes its `updatedAt` and `updatedBy`, also when it already had a draft. The same
  fix covers two writes of an entry in one millisecond, and a singleton's writes racing a discard
  or a review request.

- Fields take `filterable: true`: the live main table indexes `(field, created_at, id)`, so an
  anonymous filter on that field, with the default newest-first order, reads the same rows at
  1,000 and 10,000 entries (in a locale few entries have, it reads in proportion to the entries
  that match). Unmarked fields can still be filtered, without the index, by signed-in requests
  and theme reads. It is allowed on
  shared, top-level text, number, boolean, select, slug, date, datetime and single relation
  fields of a collection, and costs about one more row written per save. The starter marks
  `featured`. Migration note: mark the fields anonymous API clients filter on, then run
  `nilpress migrate generate` and apply the migration.

- Every collection's main tables (live and draft) index their default sorts: `created_at`,
  `published_at` and `updated_at`, each with `id` as a tie-breaker, and the draft table also
  indexes `review_requested_at`. These replace the single-column `created_at` and `published_at`
  indexes, and a singleton's main tables no longer have a sort index. Migration note: run
  `nilpress migrate generate` and apply the migration (the starter's is
  `0007_row-scaling.sql`). It warns that creating an index writes about one row per row of its
  table, so on Workers Free (100,000 rows written a day) apply it on a day with room.

## 0.1.0-beta.1 (2026-12-05)

The first release of Nilpress, an open-source CMS that runs on Cloudflare Workers, D1 and R2, on
the free plan.

Status: the Workers Free plan gate was not passed. Both runs of this release failed: gate A with
17 violations (the p90 of `page.item` at 12 ms and of `page.list` and `page.static` at 8 ms, a
pooled p99 of 9 ms, and a start-up over 300 ms in 2 of 25 rounds) and its rerun (01:38 to 02:26
UTC, the same night, recorded second in `calibration.json`; under 12 hours after A, so it could
not have counted as gate B) with 8 (the p90 of `page.list` at 9 ms and of `page.item` at 8 ms, a
pooled p99 of 8 ms, and one start-up over 300 ms). No request was killed in either run. So this is a pre-release, published under the npm
tag `next`, and not a release that meets its own contract. The numbers and the reasons are in
[docs/free-plan.md](https://github.com/hhuutan/nilpress/blob/main/docs/free-plan.md#the-release-gates-of-v010).

Highlights:

- `@nilpress/core`: collections and fields, drafts and localization, roles and API tokens,
  password and passkey sign-in, an edge cache with purge on publish, search, public forms with
  uploads, a theme engine and a plugin host.
- `@nilpress/admin`: the prebuilt admin app, served at `/admin/`.
- `nilpress`: the CLI (`dev`, `build`, `migrate`, `deploy`, `doctor`, `user`, `backup`, `restore`,
  `reindex`, `paths reconcile`, `cache purge`, `theme eject`, `bench`).
- `create-nilpress`: scaffolds a small-business site from the starter.
- `@nilpress/theme-starter`, `@nilpress/plugin-telegram` and `@nilpress/plugin-indexnow`.

The Workers Free plan contract: every request and cron tick fits 10 ms of CPU at fresh-isolate
cost (each endpoint class's p90 at most 7 ms and no sample over 10 ms, the p99 of a run's
request samples pooled across the classes at most 7 ms, start-up under 300 ms, at most 40 outbound
`fetch` calls, no request buffering more than 8 MB). The contract, its measured platform facts
and its three gates (tests, the CPU proxy in CI, and `nilpress bench --suite free` on a real Free
account before each release) are in [docs/free-plan.md](https://github.com/hhuutan/nilpress/blob/main/docs/free-plan.md).

Also new:

- `nilpress bench --suite free` (with `--item` and `--sitemap`), the Free-plan limits table, and
  the paid-only single-request CSV export.
- The suite splits each class into its first run on an isolate and its later runs (`first` and
  `repeat`), and its JSON report lists every measured invocation (`events[]`). It judges each
  class on its p90 and maximum and the run on its pooled p99, and prints both.
- The suite's second request of a class the edge cache serves is rendered past the cache
  (`x-nilpress-bench-bypass: 1`, exported as `BENCH_BYPASS_HEADER`), so its `repeat` samples
  measure a real render. The Worker honours the header only on a marked `GET` or `HEAD` with an
  API token that has `settings.manage`, and then serves the request as anonymous.
- The Worker warms every endpoint class of the suite while it starts, one request of each kind
  per pass, and `performance.warmUp` also takes `{ passes: n }` (1 to 20) to repeat that
  warm-up. On a Free account, 8 rounds without it had a pooled p99 of 21 ms against 12 ms with
  it, so it stays on by default, at one pass.
- Sitemap files hold at most 250 URLs on Free (`sitemapChunk`, down from 1,000) and are read
  through a new index on the path table, so a file reads a few rows per URL. A file of 250 URLs
  took 2 to 6 ms on a Free account.
- Item pages read their related entries as related views (see below), and a reindex batch reads
  only the columns its search rows are made of.
- A published page reads in one D1 batch (a preview reads in two rounds). Media come inline, a
  page's hreflang alternates read only each locale's slug and `seo.noindex`, and an item page
  reads only the related entries its theme's `load` reads: `load` runs once more before the
  batch, with placeholder relation ids, so on an item route whose collection has relation fields
  it runs up to three times (two discovery passes in process, then the render). Keep `load` free
  of side effects. When the plan is unsure, it falls back to `relationsPerPage`; a read outside
  the plan costs one more query and never changes the output. The starter's project page reads 3
  related projects, not 20, with the same output.
- `q.summaries(collection, query, summary?)` and `q.liveLocaleRows(collection, id)` are public on
  the loader (see [docs/themes.md](https://github.com/hhuutan/nilpress/blob/main/docs/themes.md#the-loader)).
- The release tooling records what it measured: the bench marker carries the Worker's version,
  and a suite report records `nilpressVersion` (the deployed Worker), `workerVersions` and
  `cliVersion`. `scripts/release/source-hash.mjs` hashes the runtime sources (`packages/*/src`,
  `themes/*/src`, `plugins/*/src`, tests left out); `calibrate.mjs` records the hash with each
  gate and refuses to record from an uncommitted runtime tree. A bench marker that names no Worker
  version (or more than one) counts as a suite violation. `calibrate.mjs --append` records a second run after the first (the
  pair's B).
- The Free-plan gate is two gates now. `scripts/budgets/calibration.json` holds `gates: [A, B]`
  (the old `gate` key is refused), and every gate run is recorded, a failed one included, so a
  rerun starts a new pair. `check.mjs --tag` refuses a tag unless both are complete and passing,
  of the tagged version and of the tagged tree's runtime sources (same `sourceHash`), at least 12
  hours apart, with at most 10 pooled samples over 7 ms in the two together, no class at a p90 of
  7 ms in both, and the later one less than 30 days old, and refuses a tag whose runtime sources
  have uncommitted changes. No threshold changed.
- The suite paces its form sends to at most 9 in any 10 minutes across `form.ticket`,
  `form.put` and `form.submit` (the server throttles 10 per 10 minutes per form and address),
  needs at least 10 judged samples of every request class, and takes `--search <term>`. Both
  `page.search` requests of a round are judged. A sitemap chunk of fewer than `sitemapChunk` URLs
  or a search with fewer than `searchResults` hits goes to the report's `lighter` list and makes
  the gate incomplete.
- CI (`pnpm budgets`) holds hard caps on each case's binding calls and warm JavaScript, and
  checks each case's warm JavaScript against the base commit's. A single model fitted to a run
  on a Free account (`a + b × first run + c × binding costs`) proposes Free limits; a limit is
  raised only after a run on the account at the new value.
- `nilpress doctor` reads pre-release peer ranges (for example `0.1.0-beta.1`) instead of
  refusing them.
- Release tooling for a pre-release: `pnpm release:version` takes a pre-release version, and
  [RELEASING.md](https://github.com/hhuutan/nilpress/blob/main/RELEASING.md) describes how it is
  tagged and published under `next`, so `npm create nilpress@next` installs it while `@latest`
  stays on the placeholder until a final release exists.

Breaking changes from the pre-release builds:

- Passwords are derived in the browser and the CLI (PBKDF2-SHA256, 600,000 iterations); the
  Worker stores an HMAC of the derived key, optionally keyed with `NILPRESS_PASSWORD_PEPPER`.
  `auth.passwordIterations` is removed: a config that sets it fails to load.
- **Passwords set by a pre-release build must be reset**: sign-in answers `password_reset_required`
  until `nilpress user set-password` is run for the user. Creating a user or resetting a password
  with `users.manage` now asks for the caller's current password.
- Signing in needs JavaScript, and so do media uploads and form attachments.
- The upload API changed: the multipart `POST /api/v1/media` is removed. Media uploads use tickets
  (`POST /api/v1/media/uploads`, a `PUT` per file, `POST /api/v1/media/uploads/:id/complete`), and
  form attachments use `POST /forms/:name/uploads` with a `PUT` per file. A form without
  JavaScript sends its text fields only, in a post of at most 64 KB.
- The cron trigger is `* * * * *` (it was every 10 minutes), one job per tick, so a Free account
  holds at most 5 sites. `nilpress doctor` refuses the old expression.
- On the Free plan, plugin hooks other than `entry.beforeSave` are queued and delivered by the
  cron: they run within about a minute of the request, not after the response.
- `PurgeService.purge` and `flushPurgeQueue` have new signatures (purges are paced to the zone's
  token bucket and queued for the cron).
- `createApp` no longer accepts routes added after the app is created.
- `site.pathsChanged` is emitted once per write, and a changed entry's path rows commit in the
  write's batch (a path failure now fails the write).
- Free-plan limits changed: see the table in [docs/free-plan.md](https://github.com/hhuutan/nilpress/blob/main/docs/free-plan.md#limits)
  (for example rich text is at most 4,096 bytes per language, a JSON body at most 16,384 bytes
  and a CSV export page 250 rows, on Free).
- Theme list routes no longer count their entries: `data.total` and `data.pageCount` are `null`
  unless the route sets `count: true`. A list page reads one entry past its page and sets
  `data.hasNext`; use it for a next-page link. A page after the first with no entries is a 404.
  The starter's pagination links newer and older pages and no longer shows "Page N of M".
- Public list routes, search results and the feed read summary fields only. A list route's
  `data.items`, the search route's `data.results` and the feed's entries have the shape of a
  related view: no rich-text bodies and no relations of their own (the feed keeps the document of
  the field it renders as the entry's description). A theme whose `load` needs whole entries
  reads them with `q.list(collection, { ids })`, which still returns every field (see
  [docs/themes.md](https://github.com/hhuutan/nilpress/blob/main/docs/themes.md#the-loader)).
- The Free `listPageSize` is 36, down from 48 (on the account, 48 entries a page failed the gate's
  p90 on an isolate's first request). On Free, a theme list route whose `perPage` is over 36 now
  fails the config check. 36 also failed `page.list` in both gates (p90 8 and 9) and is kept as
  the owner's choice.
- The starter theme's home route reads its featured projects with `q.summaries`, so
  `data.featured` items are related views (no rich text, no relations). A site extending the
  starter that renders them in full reads them with `q.list(collection, { ids })`.
- `load` runs up to three times on an item route whose collection has relation fields (two
  discovery passes in process, then the render). Keep `load` free of side effects.
- Tighter caps on Free: `page.item` and `page.list` make at most 2 D1 calls (was 3), and the D1
  rows a request may read are at most 500 for `page.list` (was 1,850), 850 for `page.search` (was
  2,500) and 250 for `crawl.feed` (was 1,000). `page.item` is the one raised cap, 350 rows (was
  200, set on a typical item rather than the worst case).
- `q.liveLocales` is no longer served from the page's batch: a theme that calls it on an item page
  pays one query per locale. hreflang alternates use a narrower internal read.
- Related entries are related views. `q.getMany` returns, for each entry, its `id`, `locale`,
  `updatedAt`, `publishedAt` and every field except `richText` and `relation` fields, which are
  absent from `fields`. A theme that needs more reads the entry with `q.get`, or several with
  `q.list(collection, { ids })`, which still return whole entries (see
  [docs/themes.md](https://github.com/hhuutan/nilpress/blob/main/docs/themes.md#the-loader)).
  The starter renders as before.
- `PathIndex#listAlternateRows` returns one row per path, with an `alt_<i>` column for each
  configured locale (`null` where the entry has no indexable path in that locale), instead of a
  row per path and locale. Its parameters are unchanged.
- The Free-plan gate is judged on each class's p90 and maximum and on the run's pooled p99, not
  on each class's p99. `check.mjs --tag` refuses a gate recorded without that statistic, so a
  gate recorded before this change must be run again. The suite's `--out` report gains `p90` in
  each stats block, `pooled` and `events[].bypassed`.
- New system tables and indexes: run `nilpress migrate generate`, commit the files in
  `migrations/` and `migrations-aux/`, and apply them.

Known issues:

- **The Free plan gate failed, twice.** Each run was 25 rounds on a copy of the starter on a
  Workers Free account, run on 2026-12-05 in the early-UTC window with the same runtime sources.
  Gate A (00:50 to 01:37 UTC) had 17 violations: `page.item` p90 12 ms and max 13, `page.list`
  (36 entries a page) p90 8 and max 11, `page.static` p90 8 and max 11, `page.search` max 11, a
  pooled p99 of 9 ms over 970 samples (38 over 7 ms), start-up of 382 and 403 ms in 2 of 25
  rounds (over 300), and 7 of 125 isolates with overage (the worst 7 ms over, on 36 events). The
  rerun of A (01:38 to 02:26 UTC, the same night, recorded second in `calibration.json`; under 12
  hours after A, so it could not have counted as gate B; no slow burst) had 8: `page.list` p90 9 and max 12, `page.item` p90
  8, `crawl.sitemap` max 11, a pooled p99 of 8 ms over 973 samples (15 over 7 ms), start-up of
  315 ms in 1 round, and 2 of 226 isolates with overage. Every other class had a p90 of at most
  7 ms and a maximum of at most 10 in both, and `page.search` sat at a p90 of 7 in both.
- No gate run had a kill or an `exceededCpu` outcome. Over the 2,362 invocations of the two runs
  the worst single invocation took 15 ms of CPU.
- Why: an isolate's first request costs about 5 to 7 ms of CPU for any public page on the
  account (garbage collection, runtime work and the first use of the D1 binding, not one Nilpress
  function). A 36-card list page or the worst item page adds 1 to 5 ms on top, about 2 events over
  10 ms fall in every gate in any class, and start-up passes 300 ms on about 5 to 6% of deploys.
  Under the rule as written, the chance of a passing pair is below 0.1% as measured, and still
  only about 3% (2.6%, no slow burst assumed) if every event cost 2 ms less. The gate rule is not changed for a final release; it is to be rewritten in the next
  design, before any run of it, and the planned way to take the render off visitors' requests is a
  page store.
- During busy hours every class ran about 1.6 to 2 times slower in some runs, classes this
  release did not touch included. Several runs between 15:00 and 21:00 UTC showed it. These are
  bursts and not a fixed time of day, and the release gates ran in the early-UTC window, so the
  p90 you see in the daytime can be higher.
- Cloudflare's Worker start-up limit is 1 second on Free and Paid (it was 400 ms until October
  2025) and is enforced at deploy. Nilpress keeps its own 300 ms start-up target, which is what the
  gates judged.
- `@nilpress/core` declares `hono` at `^4.13.23`. The gates measured the staging site's resolved
  version, 4.13.23 (the starter's lockfile), and a later 4.x is not measured.

What did improve in this release, measured on the account: the worst item page reads 164 rows
(was 281) with a CPU p50 of 6 ms, a list page of 48 reads 496 rows (was 1,229) and of 36 reads 303,
the feed reads 174 rows (was 405), search reads 675 (was 2,039), and a published page reads in one
D1 batch.

Upgrading from a pre-release build:

- Follow [Upgrading a pre-release database](https://github.com/hhuutan/nilpress/blob/main/docs/deployment.md#upgrading-a-pre-release-database):
  rebuild the search index and upgrade a version-1 schema snapshot.
- The session cookie is now `__Host-np_session`, so anyone signed in to a pre-release build is
  signed out once after upgrading.
- The purge token variable is now `NILPRESS_PURGE_TOKEN`, and `CF_API_TOKEN` is no longer read.
  Set the secret again (for example `npx wrangler secret put NILPRESS_PURGE_TOKEN`); until you do,
  pages fall back to the short cache lifetime.
