# Scaling

Nilpress is built to run a small business site on the Workers Free plan, and to move to the paid
plan without a rewrite. This page explains what each action costs, where the limits are, and
what to do as a site grows. The CPU side of the Free plan is a contract of its own: see
[free-plan.md](free-plan.md).

## What each action costs

| Action | Worker requests | D1 | Other |
|---|---|---|---|
| A page view, cache hit | 1 | no reads | The Worker runs **before** the cache, so a hit is still one request. |
| A page view, cache miss | 1 | a few reads, by what the theme loads | The page is stored in the cache afterwards. |
| An image from the R2 media domain | 0 | 0 | An R2 read, no Worker. See [deployment.md](deployment.md#3-media-bucket-and-domain). |
| An image served by the Worker (no media domain) | 1 per image | 0 | One reason to set `media.publicBaseUrl`. |
| Admin app and theme assets (`/admin/**`, `/assets/**`, `public/`) | 0 | 0 | Static assets are not Worker requests. |
| An admin or API call | 1 | reads, or writes | Sessions are checked in D1. |
| A save or publish | 1 | a batch of writes (content, search index, audit row, media usage) | A publish then purges the affected tags, after the response. |
| A form submission | 1 | one write (in `DB_AUX` with `auxDatabase`) | Plus R2 writes for attachments and hook calls. |
| Cron run (every minute) | 1 | small, one job per run | 1,440 runs a day; they count against the request quota. |

The consequences: cached page views cost a request but no database work, so reads scale with the
request quota rather than with D1; and moving images to the media domain and leaving everything
else static removes most requests that are not page views.

## Admin totals

The admin keeps a few counters for each collection, moved in the same batch as every content
write. These read the counters, so their cost does not grow with the collection:

- the total of the admin list (`locale=*`), alone or with one of `status`, `review`, `hasLocale`
  or `missingLocale`;
- the numbers of the quick view (`/collections/<collection>/counts`);
- the number of review requests on the dashboard.

A total for two or more of those filters together, a `where` filter, a search (`q`) or `ids` is
counted from the matches, and reads the entries it has to look through. That is about the total
only: the list reads its page on top of it.

The page of `status=unpublished` alone, in the admin's sorts (last edit, creation), reads its own
entries, however many are published or unpublished (measured on local D1).

Under any other filter a page reads entries in its order until it is full, so a filter that few
entries pass (`hasLocale` for a new language, say) can read the whole collection. A list of `ids`
reads the entries it names, with or without other filters.

The rows caps of the API and the admin (`rowsReadMax` of `api.read`, `admin.read` and
`admin.dashboard`) hold at 1,000 and at 10,000 entries for the requests that do not grow with the
site. The ones that do, and what they read, are in
[free-plan.md](free-plan.md#d1-daily-quotas).

### The weekly recount

A write that does not go through the site leaves the counters wrong, so the cron counts every
collection again once a week. One tick counts 90 entries of one collection, on Free and Paid, and
runs only when no other job is due, so deliveries, purges and upload sweeps are not held up.
Entries can be written while it runs; the old numbers show until a collection is finished.

| Entries | Ticks | Time, at a tick a minute | Rows read | Rows written |
|---|---|---|---|---|
| 1,000 | 12 | 12 minutes | about 18,000 | about 130 |
| 10,000 | 112 | 1 hour 52 minutes | about 180,000 | about 760 |

The rows are for entries in two languages, measured on local D1 at 10,000 entries (the first row is
estimated from it). With a draft on every entry, 10,000 entries read about 330,000. Ticks other
jobs take come on top (about 120 a day on a quiet site), and a site whose hook deliveries never
run out does not get to it.

Run `npx nilpress counters recount` yourself, without waiting for the week to pass, after

- changing entries in the database by hand (`wrangler d1 execute`), or with a script;
- restoring a database another way than with `nilpress restore`, which runs it for you;
- deploying a version some time after its migration was applied, when entries were written in between.

It sends one request per `maintenanceBatch` entries, one right after the other: 2,000 requests for
10,000 entries on Free. Each writes a row for its place and one for each number it adds to, so by
hand a recount writes far more than the cron's: about 10,000 rows for 10,000 published entries in
two languages (8,300 in one), and up to 14,000 (estimated) when drafts and review requests are
spread among them. It reads about 280,000. The cron's writes 760, so on a large site leave it to the cron unless
the numbers must be right at once.

**After the upgrade that adds the counters, the cron starts a recount by itself**, in the first
minutes after the deploy that no other job needs: the job has never run, so it is due.

## Upgrading to row-scaling indexes

The version that adds the counters also adds the indexes the lists read through, and copies each
entry's dates into its live language rows. An existing site gets them, with its data, from one
migration.

1. Update the packages and run `npx nilpress migrate generate`. Commit the new file in
   `migrations/` with the snapshot.
2. Read its warnings: how many indexes it creates on tables that hold rows, and which tables it
   fills. Rehearse it with `npx nilpress migrate apply --local`.
3. On a day with room in the D1 write quota, tell everyone to stop editing and run
   `npx nilpress deploy`. It builds, applies the migration, then deploys the new Worker.
   (`npx nilpress migrate apply --remote` applies the migration alone: then deploy right after.)
   The migration goes first: the new Worker cannot list or save entries without it.
4. If anyone may have edited in between, fill in the missing copied dates (below), count the
   entries again with `npx nilpress counters recount`, then run `npx nilpress cache purge`. None of
   them does harm otherwise. The two `nilpress` commands need `NILPRESS_TOKEN` (see
   [cli.md](cli.md#maintenance)). On a large site skip the recount by hand: the cron starts one by
   itself soon after the deploy, for a tenth of the writes or less.
5. Run `npx nilpress reindex` once, in any case, and on another day if the write quota is short: see
   the sum below and [The search index](#the-search-index).

**Rows written.** About one per entry for each new index on its table, and one per live language
row for the copies, whose two indexes write one more each. That is about 3 rows per entry, one
more for each `filterable` field, 3 per live language row and 4 per draft. Measured on local D1,
for a collection with drafts, 40 drafts and one `filterable` field:

| Entries | Rows written | Of a day's 100,000 on Workers Free |
|---|---|---|
| 1,000 in one language, 50 of them in a second one too | 7,383 | 7% |
| 10,000 in one language | 70,231 | 70% |
| 10,000 in two languages | 100,233 | more than a day |

**The whole upgrade.** The recount and the reindex write too. In rows written, for the same three
sites:

| | 1,000 entries | 10,000 in one language | 10,000 in two languages |
|---|---|---|---|
| The migration | 7,383 | 70,231 | 100,233 |
| The cron's recount, which starts by itself | about 130 | about 620 | about 760 |
| The reindex | about 2,200 | about 21,500 | about 40,000 |
| Together | about 9,700 (10% of a day) | about 92,000 (92%) | about 141,000 (141%) |
| A recount by hand, if you run one | about 900 more | about 8,300 more | about 10,000 more |

(Measured on local D1, but for the cron's recount of the first two sites and the reindex of 10,000
entries in one language, which are estimated from the others.) So at 1,000 entries do it all on one
day. From a few thousand on, **put the reindex on another day**: searches give the same results until
then, at their old cost, while the migration cannot wait once the new version is deployed. Do not
add a recount by hand on the day of the migration. Rows read are no obstacle: at 10,000 entries in
two languages, a recount by hand and the reindex read about 825,000 of the day's 5 million.

The quota is for the whole account and a UTC day, and every other write of the day counts too:
saves, forms, sign-ins and the cron, on every site of the account. Past it, every D1 query of the
account fails until 00:00 UTC (see [free-plan.md](free-plan.md#d1-daily-quotas)). So add up your
collections with the formula, and look at the rows written on an ordinary day in the Cloudflare
dashboard. If the migration fits in a day beside them, run it on a quiet one, soon after 00:00 UTC. If the
migration alone comes near 100,000, no day is quiet enough: move the account to Workers Paid
before the upgrade.

The migration contains `UPDATE` statements, so a backup is taken first (unless `--skip-backup`),
which reads every row of the database.

**If the migration fails**, `nilpress deploy` stops and does not deploy the new Worker: the old one
keeps running. Keep the Time Travel bookmark the command printed before it started. Fix the cause
(past the quota, wait for 00:00 UTC), then run `npx nilpress deploy` again: it applies the
migration if the database does not list it as applied, then deploys. The file cannot run twice: if
the second run fails with `duplicate column name`, a part of it is in the database already.
Restore the database with the bookmark of the **first** run (this also undoes every other write
since then), then deploy again.

**Editing between the migration and the deploy.** The old Worker still runs then. The public site
works, but for editors:

- Taking a published entry offline fails with a server error when the language has no draft, and
  changes nothing. It works again once the new Worker is deployed.
- Other writes succeed without moving the counters, so the admin's totals are wrong until a
  recount: `npx nilpress counters recount`, or the weekly one.
- A language that goes live gets no copied dates, so lists in that language place the entry last:
  one published for the first time, one taken offline and published again, or one saved for the
  first time in a collection without drafts. The new Worker's next publish of the entry with a
  change fills them in (without drafts, its next save). To fill them all at once, run each `UPDATE`
  line of the migration again, with a condition that keeps it to the rows without copies, then
  `npx nilpress cache purge`. For a collection `projects`:

  ```sh
  npx wrangler d1 execute <DB database name> --remote --command "UPDATE c_projects_locales SET main__created_at = (SELECT created_at FROM c_projects WHERE id = c_projects_locales.entry_id), main__published_at = (SELECT published_at FROM c_projects WHERE id = c_projects_locales.entry_id) WHERE main__published_at IS NULL"
  ```

## The search index

A search reads its page from the search index in the order of the entries' creation dates, newest
first, and stops there: about 160 rows for a search page at 1,000 and at 10,000 entries, whatever
the word (measured on local D1). The date is part of each index row's number, so **an existing site
must run `npx nilpress reindex` once after the upgrade**. There is no migration for it.

**Until the reindex has finished**, searches give the same results and cost what they did: every
match is read, about 50,000 rows for a word in all of 10,000 entries. Saves and publishes go on, and
write their rows in the new form. The cheap read starts by itself, collection by collection, once a
collection has no old row left; the command then says `The search index is complete.`

**What a reindex costs** on Workers Free, measured on local D1 for entries in two languages:

| Entries | Requests | Rows read | Rows written | Of a day's 100,000 written |
|---|---|---|---|---|
| 1,000 | 213 | about 55,000 | about 4,100 | 4% |
| 10,000 | 2,103 | about 545,000 | about 40,000 | 40% |

That is about 4 rows written and 55 read an entry, one request for every 5 entries (more requests
when the texts are long) and one for every 200 index rows at the end. So a day's write quota holds
about 25,000 such entries, if nothing else writes; plan for half of that, and count 2 more rows
written an entry for each further language. If the quota
runs out, the command stops and prints the command that goes on from there
(`nilpress reindex --cursor …`): run it after 00:00 UTC. Without that cursor, run the command from
the beginning, which is safe but writes the finished entries again.

**Entries deleted with SQL, and rollbacks.** An entry deleted with `wrangler d1 execute` leaves its
index rows behind. So does one that is deleted while an older version is deployed after a rollback:
that version does not know the new row numbers. Such a row shows no entry, but takes a place, so a
page may show fewer entries than it has room for; the pages after it still lead to every match. A
reindex removes these rows, and replaces those an older version left out of date: run
`npx nilpress reindex` after deleting entries with SQL, and again when you go forward after a
rollback.

**Imports.** Entries may share a creation date to the millisecond, by the thousand: none is lost.
Rows of one instant are kept apart by the first characters of the id, and those that find no free
place go to a part of the index that has no order, where a search reads every match, about two rows
each. With random ids, as Nilpress makes them, about 40 of 10,000 entries of one instant end there
for each language. With ids that start alike (`import-0001`), all but three do, and so do entries
whose `created_at` is not of the form `2026-01-31T08:00:00.000Z` or not between 1990 and 2059:
results are right, but a search costs in proportion to them. A `created_at` changed by hand moves no
index row: empty the collection's search table, then reindex (the commands are in
[deployment.md](deployment.md), under "Rebuild the search index").

**Languages.** A language's place depends on its code alone, so adding, removing or reordering
languages needs no reindex. Rows of one instant that find their first place taken go to parts of the
index that hold only 31 places for languages, and some languages share one: English and Swedish,
Portuguese and Chinese, Spanish and Polish, and others. Results are right all the same. But on a site
with both languages of such a pair and thousands of entries on one instant, a search in one also reads
the other's rows: 10,473 rows measured for a first page, and 16,073 for 100 entries at offset 500,
where the reference site, without such a pair, reads 10,652. A collection whose fields are not localized is the exception for cost:
while it holds rows in a language that is no longer configured, its searches read every match, so
that those entries are still found.

## Limits

**Verify current numbers.** Cloudflare changes its limits and prices. The figures below are the
design basis at the time of writing; check Cloudflare's documentation (Workers limits, D1 limits,
R2 limits, Cache purge) before you rely on them.

| Resource | Workers Free (approx.) | Workers Paid | Where it bites |
|---|---|---|---|
| Worker requests | about 100,000 per day | billed by usage, no daily cap | The hard ceiling of the free plan: see below. |
| CPU per invocation | 10 ms, enforced per isolate: each isolate may exceed it for about 2,000 ms in total, then every invocation on it is killed at about 10 ms | much higher | Every request and cron tick, at fresh-isolate cost (about 5 times warm JavaScript). See [free-plan.md](free-plan.md). |
| D1 queries per invocation | 50 | 1,000 | Maintenance batches, big pages: these are what `platform` sizes. |
| Subrequests per invocation | 50 `fetch` calls (bindings are not counted); Nilpress stops at 40 | higher | Hooks calling other services. |
| Cron triggers | 5 per account; `* * * * *` is allowed | more | Nilpress uses one per site: at most 5 sites per Free account. |
| D1 rows read per day | 5 million per account; past it every query fails until 00:00 UTC | very high | Uncached pages, search, admin lists. See [free-plan.md](free-plan.md#d1-daily-quotas). |
| D1 rows written per day | 100,000 per account, likewise | very high | Saves, form submissions, login attempts. |
| D1 database size | about 500 MB per database | 10 GB per database | Form submissions grow fastest: this is a reason for `auxDatabase`. |
| R2 storage and operations | 10 GB-month, 1 million writes and 10 million reads a month | billed by usage | Media and attachments. No egress fees. |
| Cache purge by tag | a bucket of 25, refilled at 1 per 12 s (error 1134 when empty) | the zone plan sets it | A busy editing session. Nilpress paces purges to the bucket, and queues and collapses the rest for the cron. |
| Worker size | 64 MiB uncompressed on both plans; no compressed limit; the global scope must start within 1 second | the same | The starter Worker is kept under 1 MB gzip. |

Nilpress keeps its own work inside the free numbers. Two budgets are enforced in CI: the bundle
size, and a **CPU proxy** (`pnpm budgets` in the repository), which runs the request paths in
Node against an in-memory database. Each case is measured twice:

- `jsWarmP95`, its warm JavaScript time: the p95 of many runs in one process, after the code has
  been compiled and optimised;
- `jsFirstMs`, its first run (request cases only): the case's first request in a fresh Node
  process, after the startup warm-up, as on an isolate that serves the class for the first time.
  It is the fastest raw time of 5 processes (`scripts/budgets/first-run.mjs`): they run side by
  side on half the cores, and interference from the others can only add time. The case runs on a
  new app, so its first run also pays the app's one-time setup, as the first request on a fresh
  isolate does.

Both are normalised to a reference host by one host factor: the proxy times a fixed reference
workload once, and scales the warm and the first-run times by the same factor, so a slower CI
runner gets the same verdicts. A factor per first-run process would not do: timed under the
other processes' load, it varied twofold, and the fastest normalised time came from the process
whose reference was the most disturbed.

`pnpm budgets` fails on two kinds of check, and no case is exempt from either:

- **Hard gates.** Each case's D1, R2 and fetch calls stay within the caps of its class, its warm
  JavaScript within 1.5 ms, and the Worker's startup within 300 ms (the median import time of
  the bundled Worker in fresh Node processes, times `startupFactor`, about 5).
- **No regression against the base commit.** The check builds the proxy bundle of the base
  commit from `git archive` (`BUDGETS_BASE`, else the merge base of HEAD and `origin/develop`,
  else `develop`; without one it is skipped and says why), and runs this checkout's cases against
  both bundles in one process, alternating batch by batch. A case fails when its warm JavaScript
  is more than 15% and more than 0.05 ms over the base's. A case that does not run on the base (a
  route or an option the base lacks) is reported as new, not as a regression. The check compares
  warm times only: first runs land on cores of different speeds on a laptop with performance and
  efficiency cores, and the same commit measured against itself differed by up to half. CI fetches
  the whole history for it. A base that cannot be built skips the check, said in the output and,
  on CI, as a warning annotation of the run.

The regression check is relative, so a base that is already slow does not show in it. The hard
gates apply whatever the base measured.

The Free `limits` are set from runs on a real Free account, and a limit is raised only after an
account run at the new value. The limit sweep proposes candidates from a **model** of each
request's first run on a fresh isolate, fitted by least squares to the first-run p50 of every
request class on a real Free account:

```
p50 = a + b × jsFirstMs + c × (Σ D1 calls (d1CallMs + statements × d1StatementMs)
                               + R2 calls × r2CallMs + fetch calls × fetchMs)
```

The constant `a` is each invocation's fixed overhead, which does not scale with its JavaScript.
The limit sweep (`scripts/budgets/sweep.mjs`) proposes for each limit the largest candidate whose
cases pass the hard gates, keep their warm JavaScript within 90% of its budget, and have a
predicted p50 of at most 3.6 ms (90% of a 4 ms design p50). A cron case has no first run, so the
hard gates and the warm margin alone judge it. A limit for which no candidate passes keeps its
value and is reported. The model does not gate `pnpm budgets`: the proxy prints each case's
predicted p50 for information.
`scripts/budgets/calibration.json` holds the reference time, the startup factor, the binding
costs and the model (`a`, `b`, `c` and the fit's RMSE). The binding costs come from the
measurements in [free-plan.md](free-plan.md#measured-platform-facts); the release gate refits the
model from a `nilpress bench --suite free` report (`scripts/budgets/calibrate.mjs`). The suite
sends one request per class, its worst, so each class is read against its costliest proxy case:
the one whose first run and binding calls cost the most together. The calibration prints the
RMSE and each class's residual.

The model in the repository is fitted from the rerun of 2026-12-05, the second run recorded for
the release gates of 0.1.0-beta.1 (see
[free-plan.md](free-plan.md#the-release-gates-of-v010)):
`p50 = 1.405 + 0.405 × jsFirstMs + 0.66 × bindings`, with an RMSE of 1.285 ms.

The sweep is advisory. Under this model it proposes `listPageSize` 48, `sitemapChunk` 1,000,
`relationsPerPage` 100 and `csvChunkRows` 1,000, and the account contradicts it (48 entries a
page failed the gate's p90 on an isolate's first request, and 36 still failed `page.list` in both
runs): sitemap files of 1,000 URLs took
8 to 23 ms in [the release gate of 2026-11-30](free-plan.md#the-release-gate-of-2026-11-30). The proxy runs D1 on `node:sqlite` and subtracts SQLite's time,
so work that grows with the rows a request reads or returns is invisible to it. A limit is
therefore raised only after a run on a Free account at the new value; the sweep's proposals are
a list of candidates to measure, not values to write.

`scripts/budgets/isolate-first.mjs` profiles an isolate's first request in local `workerd`
(`wrangler dev --local`, never the account): it starts a fresh Worker for each run, sends ten
requests of a class, optionally after one of another class (`--after`), profiles the first and
the last, and prints the functions with the most self time in each. It is a tool for finding
where an isolate's first-request premium goes, not a gate.

The proxy is a proxy: Node on a CI runner is not the Workers runtime. The real check is
`nilpress bench --suite free` against a staging deployment (see [cli.md](cli.md#bench)).

## The free plan's hard ceiling

The daily request quota is the hard ceiling of the Free plan. When it is used up, Worker
requests fail until the quota resets (midnight UTC). A site with a few hundred human visitors a
day is far below it, and **bots count**: crawlers, scanners and AI scrapers can use thousands of
requests a day.

Turn these on for the zone before launch:

- Security, Bots: **Bot Fight Mode**, and the setting that blocks AI scrapers and crawlers if you
  do not want them.
- A **WAF custom rule** that blocks or challenges requests for paths a Nilpress site never serves
  (`/wp-login.php`, `/xmlrpc.php`, `/.env`, …), which scanners probe all day. Blocked requests
  stop at the edge.
- The [rate limiting rules](deployment.md#waf-rate-limits).
- Keep the sitemap and `robots.txt` as they are: they are cached like pages.

Read usage in the Cloudflare dashboard: Workers & Pages, your Worker, Metrics (requests over
time, with errors), and the account's Workers overview for the daily total. Analytics for the
zone (Analytics & Logs, Traffic) shows bot share. If the total is near the quota on ordinary
days, see the next section.

## Signs a site needs the paid plan

- Requests regularly above about 70% of the daily quota, after the bot settings above.
- The admin or a form submission fails with errors that mention CPU or query limits, or
  `nilpress bench --suite free` reports a violation you cannot fix in your theme.
- `nilpress reindex`, `paths reconcile` or `counters recount` fails or needs many runs.
- The content database nears its size limit.
- Sitemaps list so many URLs that they are split into many files.

## Switching to the paid plan

1. Subscribe to Workers Paid in the Cloudflare dashboard.
2. Measure first: `npx nilpress bench --remote` (see [cli.md](cli.md#bench)) and keep the numbers.
3. Set `platform: 'paid'` in `nilpress.config.ts`. That raises the maintenance batch, the sitemap
   chunk and the CSV chunk (see [configuration.md](configuration.md#platform-and-limits)). Override
   any of them with `limits` if you need an in-between value.
4. `npx nilpress deploy`, then run `bench --remote` again and compare.

Passwords are derived in the browser and the CLI at 600,000 iterations on both plans (see
[security.md](security.md#passwords)). Cache purge limits belong to the zone plan, not the Workers
plan. Some features are paid-only: see [free-plan.md](free-plan.md#paid-only).

## `auxDatabase` and why it cannot be switched later

With `auxDatabase: true` the anonymous, high-churn tables live in a second D1 database, bound as
`DB_AUX`:

- every form-submission table (`f_*`),
- `np_login_attempts`,
- `np_webauthn_challenges`,
- `np_purge_queue`,
- `np_form_uploads_pending`, `np_jobs` and `np_deliveries` (the cron's bookkeeping and the queue
  of hook deliveries).

Everything else stays in `DB`: content, `np_audit_log`, `np_sessions`, `np_media_usage`, users
and roles.

**Why.** D1 has a single writer per database. Form spam and login floods write to the database
all day; kept in `DB`, they would queue ahead of editors' saves. Kept in `DB_AUX`, they never
compete. Form submissions are also the fastest-growing table class, so they stay out of the
content database's size limit. The starter turns this on.

**Choose before launch.** Moving tables between databases is **not supported in v1**. Switching
`auxDatabase` on or off for an existing database is refused by `migrate generate`:

> moving tables between databases is not supported in v1; see https://github.com/hhuutan/nilpress/blob/main/docs/scaling.md#auxdatabase-and-why-it-cannot-be-switched-later

A `nilpress db move-aux` command is on the roadmap. Until then, decide on day one. If you
already launched without it, you can keep running as you are: nothing requires it.

To start a new site without it, before the first `migrate apply --remote`: set
`auxDatabase: false`, remove the `DB_AUX` binding from `wrangler.jsonc`, delete `migrations/` and
`migrations-aux/` (including `_snapshot.json`) and run `nilpress migrate generate`.

**What it means in practice.**

- There are two migration folders, `migrations/` and `migrations-aux/`, and `migrate apply` runs
  `DB` first, then `DB_AUX`, each with its own Time Travel bookmark and confirmation.
- `nilpress backup` writes two files, and `restore --db main|aux` restores each.
- A change that spans both databases is **not atomic**. Renaming a form, for example, changes the
  tables in `DB_AUX` and the permissions and system rows in `DB`. If the second step fails, you
  have to finish it by hand or return to the first database's bookmark.

## Smart Placement

Smart Placement can run the Worker closer to the database instead of closer to the visitor. For a
site where nearly every request is a cache hit, that is the wrong trade: it can move the Worker
away from the visitor's cache. It is an option to **measure with `nilpress bench`**, not a
default. If you enable it, compare `bench --remote` and your analytics before and after, and
turn it off if cached pages get slower.

## After v1

These are not in v1; they are the direction for paid-plan sites:

- **D1 read replication** (the Sessions API) for anonymous reads.
- **Cloudflare Queues** for hook delivery and purges, when `platform: 'paid'`, for retries.
- **`nilpress db move-aux`**, to adopt `DB_AUX` on an existing site.
- **One database per module** for ERP-sized sites.
