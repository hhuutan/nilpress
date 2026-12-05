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
- `nilpress reindex` or `paths reconcile` fails or needs many runs.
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
