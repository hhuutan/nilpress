# Changelog

## 0.1.0-beta.1 (unreleased)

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
