# The Workers Free plan contract

Nilpress is built so that a site runs on the Workers **Free** plan without a request being
stopped for using too much CPU. This page states that contract, the platform facts it rests on,
what it costs a site, the limits that follow from it, and how to measure your own theme.

## The contract

Every invocation is covered: each HTTP request and each cron tick, with all the work it hands to
`waitUntil` included, measured at the cost of a **fresh isolate**.

| | Value |
|---|---|
| CPU per invocation | 10 ms (the Free plan's limit) |
| Design target | 7 ms, on a real Free account, fresh isolates included: each endpoint class's p90, and the p99 of every request sample of a run pooled across the classes |
| Slowest sample | at most 10 ms in every endpoint class |
| Killed requests | none: zero `exceededCpu` outcomes, zero `Worker exceeded CPU time limit.` exceptions, and no growth of any isolate's cumulative overage |
| Warm JavaScript on a hot path | at most 1.5 ms, plus a bounded number of binding calls |
| Module start-up | at most 300 ms ("Worker Startup Time") |
| Buffered request data | no request buffers more than 8 MB |
| Outbound `fetch` calls | at most 40 per invocation from plugin hooks (`HookContext.fetch`); core's own add at most 5 (a cache purge with its zone lookups, a Turnstile check), so 45 of the platform's 50 at worst |

The values live in `FREE_CONTRACT`, and the per-class caps on D1, R2 and `fetch` calls and on
D1 rows read in `ENDPOINT_CLASSES` (both exported by `@nilpress/core`). Three gates enforce them:

- tests count the binding calls of every endpoint class (`packages/core/test/d1-budget.test.ts`)
  and the D1 rows the reading classes read at 1,000 entries
  (`packages/core/test/rows-budget.test.ts`);
- `pnpm budgets` runs a CPU proxy in CI: hard caps on each case's binding calls and warm
  JavaScript, and a check that no case got slower than on the base commit (see
  [scaling.md](scaling.md));
- before a release, `nilpress bench --suite free` measures the starter on a real Free account
  (see [RELEASING.md](../RELEASING.md)), and `check.mjs --tag` refuses a tag unless two passing
  gates of the same runtime sources, at least 12 hours apart, are recorded (see
  [The two-gate rule](#the-two-gate-rule)). v0.1.0 did not pass them: it is the pre-release
  0.1.0-beta.1 (see [The release gates of v0.1.0](#the-release-gates-of-v010)).

**Custom themes are outside the guarantee**, but they get the same tools: see
[Measure your theme](#measure-your-theme).

### How a run is judged

The release gate sends 25 to 50 requests of each class. At that size a percentile is read by
nearest rank, so a class's p99 is its slowest sample, and a p99 target per class would be a
target on the maximum: one sample of the platform's jitter would fail the class. The gate
therefore judges:

- **each class on its p90 and its maximum**: at most 7 ms for the p90 (1 sample in 10 may be
  over) and at most 10 ms, the CPU limit itself, for every sample;
- **the run on its pooled p99**: the p99 of every request sample of the run, about 1,000 across
  the request classes, at most 7 ms. At that size a p99 means what it says, so a tail spread
  thinly over many classes fails the run.

The two hold together: one class whose p90 is over 7 ms fails the run even when the pooled p99
passes. Cron jobs are judged like request classes, on their p90 and maximum, and stay out of
the pool. The contract's values are unchanged; only the statistic they are read on is.

## D1 daily quotas

A Free account may read **5,000,000 D1 rows** and write **100,000** a day (UTC), for all its
databases together (`FREE_D1_DAILY` in `@nilpress/core`). Past either quota, every D1 query of the
account fails (error 7500) until 00:00 UTC: every page the edge cache does not hold, the admin,
sign-in, forms and the cron stop working, on every site of the account.

D1 counts the rows a query **scans**, not the rows it returns: index entries, table rows, and the
rows a sort or a count passes over. So the contract caps the rows each invocation reads, as
`rowsReadMax` per endpoint class. Most queries read in proportion to the page they return, however
large the site. The others read, at worst, a few rows per entry or up to about 20 per match: a
signed-in search, a list that counts its total in one language, a filter that no index serves, the sitemap
index. None reads the entries once for each row it returns. The caps are measured on a reference
site of 1,000 entries in two languages, with a third of headroom:

| Class | Typical | Cap (`rowsReadMax`) | Uncached renders a day at the cap |
|---|---|---|---|
| `page.item` | 70; about 250 for a worst-case item with a category, a 12-image gallery and 20 related entries | 350 | 14,280 |
| `page.list` | 190 for page 2 at 36 entries a page, 470 for page 11, the last on Free (510 when every entry has a cover) | 500 | 10,000 |
| `page.static` | under 10 for a page that lists nothing; 470 for the test theme's home, which lists the featured entries through an index | 6,000 | 830 |
| `page.search` | 220 for any word, however many entries match; 490 in a language that falls back to the default one | 850 | 5,880 |
| `crawl.sitemap` | 500 to 1,250 for a file of 250 URLs (the first to the fourth), 2,000 for the index | 2,700 | 1,850 |
| `crawl.feed` | 160 | 250 | 20,000 |
| `api.read` | 560 for an anonymous first page of 20; for 100 entries at offset 500, the deepest an anonymous request may ask for, 4,020, 6,430 with a filter most entries pass, 9,130 in a language that falls back to the default one, and 10,650 for a search | 12,200 | 410 |
| `admin.read` | 750 for a page of the editor's list, 5,220 for 100 entries by their ids in the draft version. Some signed-in lists are not held to the cap (below) | 7,000 | 710 |
| `admin.dashboard` | 1,480 | 2,000 | 2,500 |
| `export.page` | about 260, estimated (250 rows of the CSV export) | 1,000 | 5,000 |
| `cron.tick` | 10 when idle, about 1,800 for a tick of the weekly counter recount (2,950 when every entry has a draft, and about 450 more for each language past two), 4,000 for a full audit prune | 6,000 | |

A page reads in one D1 batch, and its related entries are read as related views, a few rows each
(see [themes.md](themes.md#the-loader)): a typical item page reads about 70 rows, and the worst
case the tests seed, an item with a category, a 12-image gallery and 20 related entries that
each have a cover, a category and related entries of their own, about 250, for a theme that
shows all 20 (a theme reads only the related entries its `load` shows: the starter's 3 read
about 120 rows fewer). Its hreflang links read only each locale's slug and
`seo.noindex`, not the entry's whole view in every locale. A list page, search results and the
feed read their entries as summaries too, in one statement with each entry's locale row and no
rich-text HTML: about 10 rows an entry shown. Each entry a page reads brings the media it uses
(`np_media_usage`), about 3 rows an entry; a summary on a list page or in search results brings
only the media its own fields hold in the version and locale shown, about 1 row an item. The
class's cap of 350 is that worst case plus a third (it was 200, set on a typical item). The
other classes read a few hundred rows at most (`system.batch` about 500, `admin.save` up to 80 and
`admin.publish` up to 135 for an entry in five languages), and `page.hit` and `media.serve` read
none. What that means for a site:

- **The edge cache keeps ordinary page views inside the quota, not every request.** A cached
  page reads nothing; the quota bounds uncached renders: the first view of a page in each colo
  after it was purged or expired, search pages, previews, the API without its cache, and the
  admin.
- **Anonymous requests can bypass the cache on purpose.** Each distinct query string is a
  distinct cache entry, so a client that varies it (an API `offset` or filter, a random search
  term) makes every request an uncached read. Once such requests have spent the account's 5,000,000
  rows of the day, every D1 query fails (error 7500) for **every site on the account** until 00:00
  UTC. Nilpress bounds what one anonymous API list may read: it filters and sorts only through
  indexes, searches newest or oldest first only, has no total, and skips at most 500 entries (a
  client pages further with the cursor `next`; see [api.md](api.md#anonymous-requests)). One kind
  of request is not bounded: a filtered list in a locale that few entries have reads in proportion
  to the entries matching the filter. (A search can also cost more than below on a site with thousands
  of entries on one instant; see [scaling.md](scaling.md#the-search-index).) So this many uncached requests of one kind spend
  a day's rows (measured on local D1):

  | Anonymous request | Rows at 1,000 entries | Requests a day | Rows at 10,000 entries | Requests a day |
  |---|---|---|---|---|
  | The worst bounded list: 100 entries at `offset=500`, found by a search for a word in every entry | 10,652 | 469 | the same | 469 |
  | The same page of a list in a language that falls back to the default one | 9,132 | 547 | the same | 547 |
  | The same page with a filter most entries pass | 6,425 | 778 | 6,425 | 778 |
  | The same search, its first page of 20 | 785 | 6,369 | the same | 6,369 |
  | A filter most entries pass, in a locale few entries have | 3,577 | 1,397 | 30,037 | 166 |

  The search page of the site reads about 220 rows for any word. Until an upgraded site has run
  `nilpress reindex` once, its searches read every match instead, as before the upgrade: at 10,000
  entries, 50,000 rows a search page and up to 200,000 an API search for a word in every entry (see
  [scaling.md](scaling.md#the-search-index)). The number of requests is not bounded, so on a public site add
  a Cloudflare WAF **rate-limiting rule** for the search route (the API is left out of the Free-zone rule because the admin uses it; see
  [deployment.md](deployment.md#waf-rate-limits)).
- **The cron reads about 15,000 rows a day** when idle (a tick a minute), more while it has
  queued purges or audit rows to prune. The weekly counter recount of 10,000 entries
  reads about 180,000 rows and writes about 760, in under 2 hours (see
  [scaling.md](scaling.md#the-weekly-recount)).
- **A list page does not count the list.** It reads its entries and one entry past them, which
  tells whether a next page exists (`data.hasNext`). A theme list route that sets `count: true`
  also counts every visible entry, for `data.total` and `data.pageCount`: about 2 rows an entry,
  so about 20,000 rows at 10,000 entries (see [themes.md](themes.md)).
- **Deep list pages read in proportion to their offset.** A numbered page skips the entries before
  it through the index of its sort, about one row each, or three in a language that falls back to
  the default one. On Free the numbered pages stop at page 11, or 3 with a fallback, and a page past
  that answers 404 without reading the list (see [Limits](#limits)). So a crawler that walks a long
  list cannot go deeper. An API client pages with the cursor `next`, which skips nothing.
- **Some signed-in lists read in proportion to the collection**, outside the caps, since only people
  and tokens with access can send them. At 10,000 entries, 100 entries of a list in one language
  read about 22,500 rows with its total (`count=false` leaves it out: about 2,450) and 28,400 at
  offset 980. The admin list (`locale=*`) reads its totals from counters, but up to about 32,000
  rows with a `where` or with two filters together, about 20,000 with `missingLocale` when few
  entries miss the language, and about 91,000 for a search for a word in every entry. The counts
  of a form's inbox (`/api/v1/forms/<form>/counts`) read one row a submission.
- **A preview reads one entry**, and about 4 rows for each entry that has a draft, to find it by its
  slug: about 300 in all with 40 drafts (299 for an entry without a draft, 317 for one with a
  draft). That grows with the drafts, not with the entries.
- **A save writes about 20 to 30 rows and a publish 65 to 75** (an entry in five languages), a form
  submission or a sign-in a few: the 100,000 rows written allow a few thousand edits a day.

`nilpress bench --suite free` prints the rows each class read and the total of the run against
both quotas (see below). The suite spends quota too, and on an account that also serves a live
site it counts against that site's day.

## Measured platform facts

Measured on a Workers Free account on 2026-11-28, from **one colo**. Other colos, other times
and Cloudflare changes can differ, so treat the numbers as the design basis, not as promises.

| Fact | Measurement |
|---|---|
| Overage budget | Each isolate may exceed 10 ms for about 2,000 ms in total. Once that is spent, every invocation on that isolate is killed at about 10 ms, for minutes. |
| Fresh isolates | JavaScript costs about 5 times its warm cost on a fresh isolate. Cron runs cost 3.4 to 10 times warm. |
| First runs | The first run of a code path on an isolate is interpreted, before V8 optimises it, and costs several times its later runs. The cost belongs to the isolate and to the code path: an isolate that has served pages still pays it on its first save, and a new isolate pays it again (measured 2026-11-30). |
| Module start-up | Not charged per request. Start-up is capped at about 1 s, with no safe margin above about 500 ms. The global scope forbids random values, timers and I/O. |
| `waitUntil` | Its CPU counts. A kill there is silent: the outcome stays `ok`, with an exception. |
| Binding calls | One D1 call costs about 0.6 to 0.75 ms of CPU, an R2 call about 0.35 to 0.4 ms, a D1 batch of 120 statements about 2 ms and a `fetch` about 0.25 to 0.3 ms. `fetch` is capped at 50 per invocation; bindings are not. |
| Request bodies | `formData()` costs about 2.5 to 3 ms per MB. A streamed `R2.put` costs about 1 ms whatever the size. A stream's first read returns about 6.4 KB. |
| Crypto | HMAC about 0.03 ms, an ECDSA P-256 verify about 0.2 ms, PBKDF2 at 100,000 iterations 24 to 36 ms. |
| Cron triggers | An account has 5 in total. `* * * * *` is allowed. A schedule change takes about 7 minutes to apply. |
| Cache purge by tag | A bucket of 25 purges, refilled at 1 per 12 s. A refused purge answers 429 with error code 1134 and no `Retry-After` header. |

## The release gate of 2026-11-30

This section records that day's run as it was: before the changes listed after it, and judged by
the rule of that day, a p99 of at most 7 ms per class. It ran on a staging copy of the starter
on a Workers Free account: 25 rounds, 1,001 published projects, the worst-case project at about
4,096 bytes of rich text per locale, and `crawl.sitemap` on a sitemap file of 1,000 URLs. The
runs that followed are in [The account runs of 2026-12-01](#the-account-runs-of-2026-12-01).

- **No request was stopped, but isolates went over.** There were no `exceededCpu` outcomes and
  no kills, but 9 of 220 isolates had overage, 1 to 13 ms each, which the contract does not
  allow. The run had 23 violations: 14 class limits (a p99 over 7 ms or a max over 10 ms) and the
  overage of those 9 isolates. Start-up took 95 to 214 ms. The run read 835,745 D1 rows and wrote
  3,999.
- **11 classes were over the target**, almost all on their first run on an isolate:

  | Class | First run p50 / p99 / max (ms) |
  |---|---|
  | `crawl.sitemap` | 10 / 23 / 23 |
  | `page.item` | 9 / 12 / 12 |
  | `crawl.feed` | 5 / 11 / 11 |
  | `admin.publish` | 6 / 10 / 10 |
  | `media.complete` | 5 / 10 / 10 |
  | `system.batch` | 7 / 9 / 9 (a later run reached 10) |
  | `auth.login` | 6 / 9 / 9 |
  | `admin.read`, `admin.save`, `auth.reauth` | 4–5 / 8 / 8 |
  | `media.put` | 3 / 8 / 8 |

- **`crawl.sitemap` is over the contract.** Its 25 samples of a sitemap file of 1,000 URLs took
  8 to 23 ms (p50 10, p99 23), 16 of them 10 ms or more. Every sample was the first run of the
  class on its isolate: the suite's second request of a round is a cache hit, so no later render
  of the file was measured. This is a known open item. The CI model of that day found no size
  that passes, down to 100 URLs; `sitemapChunk` has since been cut to 250 (see
  [Limits](#limits)).
- **The other classes passed.** `page.list`, `page.search`, `admin.dashboard`, `auth.salt`,
  `export.page` and `form.submit` reached exactly 7 ms at p99, with no margin. The cron's hook
  deliveries took at most 6 ms over 35 ticks.

Read with [the current rule](#how-a-run-is-judged), the same samples still fail, with 17
violations instead of 23:

- the p90 of `crawl.sitemap` (12 ms), `page.item` (10 ms), `admin.publish` (9 ms) and
  `system.batch` (9 ms), and the maximum of `crawl.sitemap` (23 ms), `page.item` (12 ms) and
  `crawl.feed` (11 ms);
- the pooled p99, 11 ms over 945 request samples: 82 of them were over 7 ms, where 9 may be,
  and 81 of those 82 were a class's first run on its isolate;
- the overage of the same 9 isolates.

`admin.read`, `admin.save`, `auth.login`, `auth.reauth`, `media.complete` and `media.put` pass
under the current rule.

### Since that run

- **The gate statistic** is each class's p90 and maximum and the run's pooled p99 (see
  [How a run is judged](#how-a-run-is-judged)). A gate recorded without it is refused at tag
  time.
- **Repeat renders are measured.** In that run the second request of a class the edge cache
  serves was a cache hit, so no later render of a sitemap file or an item page was measured.
  The suite now sends it past the cache (see [Measure your theme](#measure-your-theme)).
- **Sitemap files hold 250 URLs** on Free, down from 1,000, and their reads use an index that
  covers them: the second file of 250 URLs reads 750 rows, where the earlier query read 3,250.
- **Related entries are lighter.** An item page reads its related entries as related views,
  without their rich text and relations: the tests' worst-case item reads about 270 rows, down
  from about 890, and the account's worst-case item 257, down from 578.
- **A reindex batch reads only the columns its search rows are made of**: 43% fewer bytes for
  entries with ten-paragraph bodies.
- **CI holds hard caps and checks each case against the base commit.** One model fitted to a
  run on a Free account, used only to choose limits, replaces that day's cost model (see
  [scaling.md](scaling.md)).

An isolate's first request still costs more than its later ones. Profiled in local `workerd`,
the extra time is mostly the platform's: a garbage collection in the first request, the first
use of the real D1 binding's own JavaScript and of the bindings' runtime, and a cold path spread
thinly over Nilpress's code with no single function worth cutting. None of it can be paid during
start-up: the warm-up performs no I/O, and no API forces a garbage collection. `admin.publish`
also pays for a zone lookup on an isolate's first purge when `CF_ZONE_ID` is unset (see below).

## The account runs of 2026-12-01

These runs came before the changes of v0.1.0, which are described in
[The release gates of v0.1.0](#the-release-gates-of-v010). On 2026-12-01 the same staging copy of the starter, with
1,001 published projects and a worst-case item of 20 related entries and about 4 KB of rich text
per locale, ran targeted A/B runs of 8 rounds each and then the gate twice, 25 rounds each.

**The warm-up, on against off** (8 rounds, every request class but the form classes):

| | Pooled p50 / p90 / p99 / max (ms) | Isolates with overage | Start-up |
|---|---|---|---|
| One pass | 4 / 7 / 12 / 15 | 4 of 30 | 120 to 157 ms |
| Off | 4 / 8 / 21 / 23 | 19 of 37, up to 57 ms | 15 to 33 ms |

Without the warm-up, `page.item` and `page.list` reached a p90 of 23 ms, `page.search` 21,
`page.notFound` 19 and `page.static` 16. The warm-up stays on, at one pass.

**Limits, each class alone** (8 rounds each):

- `crawl.sitemap`: a file of 250 URLs took 2 to 6 ms (p90 4), one of 500 URLs 3 to 7 ms (p90 7).
  In the run that mixed every request class, the 250-URL file had a p90 of 9 ms.
- `system.batch` at `maintenanceBatch` 5, 3 and 2: p90 6, 9 and 6 ms, max 7, 12 and 7 ms. They
  differ only by noise, and the spikes were an isolate's first request.
- `page.item` at `relationsPerPage` 20, 12 and 8: p90 7, 7 and 8 ms. The number of relations
  has no effect: the page's cost is its render, not its rows. It reads 257 rows, against 578
  before the related views, and its first run still has a p50 of 6 to 9 ms.

**The first gate run** failed with 5 violations: `page.item` at p90 9 ms and max 11 ms, one
isolate with 1 ms of overage, and start-up at 359 and 537 ms in 2 of the 25 rounds (111 to
220 ms in the others). The pooled p99 was 7 ms, and every other class passed. Start-ups over
300 ms showed in about 5 of the day's 80 deploys with the warm-up on, and in none without it, so
the warm-up now sends each kind of request once per pass: 35 requests in the starter, down from
52 (see [configuration.md](configuration.md#performance)).

**The second gate run**, with that warm-up, failed with 3 violations:

- `page.item`: p90 9 ms (its max, 10 ms, is within the limit);
- `form.submit`: p90 8 ms over 3 samples, where the p90 is the maximum;
- the pooled p99: 8 ms over 945 request samples (p50 3, p90 5, max 10).

Every other class stayed at a p90 of at most 6 ms and a maximum of at most 8 ms. Start-up took
87 to 277 ms, every round under 300 ms. No isolate had overage, and there was no `exceededCpu`
outcome and no kill. The run read 828,689 D1 rows and wrote 3,877.

Neither run was recorded. The open item was the render of the worst-case item page: it reads few
rows, and its first run still cost 6 to 9 ms at p50. Version 0.1.0 works on it, below.

## The release gates of v0.1.0

**Result: the Free gate was not passed.** Both runs failed, so v0.1.0 ships as the pre-release
0.1.0-beta.1, published under the npm tag `next`, and it does not meet the contract above. It
measured no kill and no `exceededCpu` outcome, but it misses the p90 and pooled p99 the contract
asks for. The rule below is unchanged for a final release.

Each run was 25 rounds on the staging site described below, with the same runtime sources, in the
early-UTC window of 2026-12-05: gate A and its rerun (01:38 to 02:26 UTC, the same night, recorded
second in `calibration.json`; under 12 hours after A, so it could not have counted as gate B). A
failed gate is recorded like a passing one.

0.1.0-beta.1 differs from the measured build (version 0.1.0) only by its version strings and a
CLI `doctor` fix, so its Release run prints "measured 0.1.0, not 0.1.0-beta.1" and "runtime
sources differ" as information.

| | Gate A (00:50 to 01:37 UTC) | Rerun of A (01:38 to 02:26 UTC, no slow burst) |
|---|---|---|
| Result | fail, 17 violations | fail, 8 violations |
| `page.item` p90 / max (ms) | 12 / 13 | 8 / 8 |
| `page.list` p90 / max (ms), 36 a page | 8 / 11 | 9 / 12 |
| `page.static` p90 / max (ms) | 8 / 11 | 5 / 7 |
| `page.search` p90 / max (ms) | 7 / 11 | 7 / 7 |
| `crawl.sitemap` p90 / max (ms) | 6 / 7 | 4 / 11 |
| Pooled p99 (ms), samples over 7 ms | 9, 38 of 970 | 8, 15 of 973 |
| Start-up over 300 ms | 382 and 403 ms, 2 of 25 rounds | 315 ms, 1 round |
| Isolates with overage | 7 of 125 (worst 7 ms over, on 36 events) | 2 of 226 |
| Kills, `exceededCpu` | 0, 0 | 0, 0 |
| D1 rows read / written | 760 k / 4.1 k | 760 k / 4.1 k (759,700 / 4,074; 1,182 invocations) |

Every other class had a p90 of at most 7 ms and a maximum of at most 10 ms in both runs. Most of
gate A's samples over 7 ms fell in rounds 18 to 20, a slow burst. `page.search` sat at a p90 of 7 ms
in both runs, which the cross-gate rule would also refuse. Visitors were not hurt: over the 2,362
invocations of the two runs nothing was killed and the worst single invocation took 15 ms of CPU.

### Why it failed

An isolate's first request costs about 5 to 7 ms of CPU for any public page on this account. It is
garbage collection, runtime work and the first use of the D1 binding, not one Nilpress function. A
36-card list page or the worst item page adds 1 to 5 ms on top. About 2 events over 10 ms fall in
every gate in any class, as jitter, and start-up passes 300 ms on about 5 to 6% of deploys. Under
the rule as written (every class at a p90 of at most 7 ms and a maximum of at most 10, every
round's start-up at most 300 ms, and two passing gates in a row), a resampling of the calm rounds
gives a passing pair a chance below 0.1% as measured, and still only about 3% (2.6%, no slow
burst assumed) if every event cost 2 ms less. So the answer is a
pre-release, not another run.

Several runs between 15:00 and 21:00 UTC showed every class 1.6 to 2 times slower, classes this
release left alone included. These are bursts and not a clock band.

Cloudflare's Worker start-up limit is 1 second on Free and Paid since October 2025 (it was 400 ms)
and is enforced at deploy (error 10021); see
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and the
[changelog entry](https://developers.cloudflare.com/changelog/post/2025-10-10-increased-startup-time/).
Nilpress keeps its own 300 ms design target.

What did improve, measured on the account: the worst item page reads 164 rows (was 281) with a CPU
p50 of 6 ms (it was 6 to 13, depending on the period), a list page of 48 reads 496 rows (was
1,229) and of 36 reads 303, the feed reads 174 rows (was 405), search reads 675 (was 2,039), and a
published page reads in one D1 batch.

### What comes next

The gate rule is not changed for a final release. It is to be rewritten in the next design, before
any run of it: a rule that an isolate's first-request floor can never pass is a rule that measures
nothing. The planned way to take the render off visitors' requests is a page store. Until a final
release exists, `npm create nilpress@next` installs the beta and `@latest` stays on a placeholder.

### The two-gate rule

One passing run can be luck, so `check.mjs --tag` wants two. `scripts/budgets/calibration.json`
holds `gates: [A, B]`, and every gate run is recorded, a failed one included, so a rerun starts a
new pair. A tag is allowed only when:

- A and B are both complete and passing, of the tagged version, judged on each class's p90 and the
  pooled p99;
- the SHA-256 of the runtime sources (`packages/*/src`, `themes/*/src`, `plugins/*/src`, tests
  left out; `scripts/release/source-hash.mjs`) is the same in A, in B and in the tagged tree, and
  the tree has no uncommitted runtime sources, so a change to the code restarts the pair;
- B ran at least 12 hours after A (we run it on the next UTC day, for the D1 quota; the check
  enforces the 12 hours), and less than 30 days before the tag;
- the two together have at most 10 pooled samples over 7 ms (`pooledOver7`), and no class has a
  p90 of 7 ms in both.

No threshold changed. The rule only asks for the result twice.

### The staging site

Both runs were on a copy of the starter on a Workers Free account, built from the commit the gates
recorded (version 0.1.0, after the bump), and measured the worst case of what a theme can show:

- at least 1,000 published projects in the default locale; the 100 newest have distinct covers
  and about 4 KB of rich text per locale, in 2 locales;
- the projects list at the Free cap, `limits.listPageSize` (36 entries a page), through
  `extendTheme`;
- a worst-case item with 20 related entries (each with a cover and a body), a category, a
  12-image gallery and about 4 KB of rich text per locale;
- a search term that matches at least 30 entries with real bodies, and the first sitemap file of
  the biggest collection, full at 250 URLs.

### The suite's rules

- Form sends are paced to at most 9 in any 10 minutes across `form.ticket`, `form.put` and
  `form.submit`, because the server throttles a form to 10 a window per address. A run spans
  about 45 to 50 minutes at 25 rounds.
- A request class with fewer than 10 judged samples makes the gate incomplete.
- A sitemap file of fewer than 250 URLs, or a search with fewer than `searchResults` hits, is
  listed as lighter than the worst case and makes the gate incomplete. Measuring less cannot pass.
- Both `page.search` requests of a round are judged.

### What changed since the runs of 2026-12-01

- **A published page reads in one D1 batch.** It used to read in two rounds. Media come inline,
  and hreflang alternates read only each locale's slug and `seo.noindex`.
- **Lists, search results and the feed read summaries**, without rich-text bodies or relations
  (the feed keeps the document of its description field). The caps came down with them:
  `page.list` 500 rows (was 1,850), `page.search` 850 (was 2,500), `crawl.feed` 250 (was 1,000),
  and `page.item` and `page.list` make at most 2 D1 calls (was 3). `page.item` is the one cap
  raised, to 350 rows, because its old value was set on a typical item.
- **An item page reads only the related entries its theme's `load` reads**, so the starter reads
  3 related projects, not 20.
- **`listPageSize` is 36**, down from 48, because 48 entries a page failed the p90 on an
  isolate's first request. 36 also failed `page.list` in both gates (p90 8 and 9) and is kept as
  the owner's choice.

### Known limits of the measurement

- On this account, an isolate's very first request costs about 5 to 7 ms of CPU for any public
  page. It is a floor: no change in Nilpress goes under it.
- During busy hours (observed between 15:00 and 21:00 UTC), every class ran about 1.6 to 2 times
  slower in some runs, classes this release did not touch included, and these are bursts, not a
  fixed time of day. The gates run in the early-UTC window; a visitor's daytime p90 can be
  higher.
- `@nilpress/core` declares `hono` at `^4.13.23`. The gates measured the staging site's resolved
  version, 4.13.23.

## What the contract costs a site

- **JavaScript is required to sign in, upload media and attach files to forms.** PBKDF2 at 600,000
  iterations is far beyond 10 ms of CPU, so the browser (and the CLI) derives the key and the
  Worker only checks an HMAC of it. Uploads stream from the browser straight to R2 under a ticket,
  because parsing a multipart body in the Worker would not fit. See
  [security.md](security.md#passwords).
- **A form without JavaScript sends its text fields only**, in a post of at most 64 KB. A visitor
  without JavaScript cannot attach a file.
- **Purge lag is about 1 to 2 minutes under bursts.** The zone allows 25 tag purges and then one
  per 12 s. A publish sends its own purge when the bucket allows it; otherwise the tags are queued
  and the cron sends them, coalescing a long queue into one purge of the whole site.
- **Hooks run within about a minute.** On the Free plan, plugin hooks other than
  `entry.beforeSave` are queued and delivered by the cron (see [plugins.md](plugins.md)).
- **One cron trigger per site, so at most 5 sites per Free account.** The trigger is
  `* * * * *`: one job per tick, in turn (the purge queue, hook deliveries, expired-session
  cleanup, audit pruning, and the sweep of abandoned uploads). Queued purges go first, then hook
  deliveries, except that a maintenance job overdue by its own measure (session cleanup not run
  for 2 hours, the upload sweep for 1 hour, audit pruning for 2 days) goes before the
  deliveries, so a steady stream of hook events cannot starve it.
- **Set `CF_ZONE_ID`.** Without it, each isolate's first cache purge looks the zone up by name
  first: 1 to 3 more `fetch` calls, and their CPU, on that request. `nilpress doctor` warns when
  it is unset on `platform: 'free'`.
- **Smaller sizes.** Lists, pages, rich text and batches are bounded by the limits below.
- **A longer start-up.** A fresh isolate would otherwise spend its first request of each kind
  compiling and interpreting that request's code, which can take a page past 10 ms on its own.
  The Worker sends its hot requests while it starts, to in-memory stand-ins of its bindings, so
  that start-up pays for the compiling instead, which no request is charged for. It sends them
  once by default; `performance: { warmUp: { passes: n } }` sends each one `n` times, so V8
  optimises more of the code before the first request, but each pass makes start-up longer. On
  the Free account, start-up with one pass took at most 167 ms in an 8-round run on 2026-11-30
  (95 to 214 ms over that day's release gate of 25 rounds), and 4 passes took it past 600 ms
  without a better first run. On 2026-12-01 one pass took 111 to 220 ms in most deploys, with
  spikes of 359 and 537 ms: about 5 of the day's 80 deploys went over 300 ms. Since the warm-up
  was trimmed to each kind of request once per pass, start-up took 87 to 277 ms over the second
  gate run's 25 rounds, none over 300 ms. `performance: { warmUp: false }` turns it off (see
  [configuration.md](configuration.md#performance)). The warm-up does not remove the first-run
  cost: in the [release gate of 2026-11-30](#the-release-gate-of-2026-11-30), every invocation
  over 7 ms but one was a class's first run on its isolate. It still pays for itself: without it,
  8 rounds on the account had a pooled p99 of 21 ms against 12 ms, and overage on 19 of 37
  isolates against 4 of 30 (see
  [The account runs of 2026-12-01](#the-account-runs-of-2026-12-01)).

## Limits

`platform: 'free'` (the default) sets these. They are set from runs on a Free account, and a
limit is raised only after an account run at the new value.

The limit sweep (`node --max-semi-space-size=64 scripts/budgets/sweep.mjs`) is advisory. It
proposes for each limit the largest candidate whose cases pass CI's hard gates, keep their warm
JavaScript within 90% of its budget, and have a predicted first-run p50 of at most 3.6 ms, 90%
of a 4 ms design p50, under a model fitted to a run on a Free account (see
[scaling.md](scaling.md)). The proxy subtracts SQLite's time, so it cannot see work that grows
with the rows a request reads. On 2026-12-01 the sweep proposed `sitemapChunk` 1,000,
`relationsPerPage` 100 and `csvChunkRows` 1,000, and none was taken: the account had measured
sitemap files of 1,000 URLs at 8 to 23 ms. Its `--write` only lowers a limit: a raise is
printed as a candidate that needs an account run.

The values below were kept after the account runs of 2026-12-01 (see
[The account runs of 2026-12-01](#the-account-runs-of-2026-12-01)), or by the limit sweep and the
rulings of 2026-11-30:

- `sitemapChunk` is 250, down from 1,000. Measured alone, a file of 250 URLs took 2 to 6 ms
  (p90 4) and one of 500 URLs 3 to 7 ms (p90 7), but among the other classes the 250-URL file
  reached a p90 of 9 ms: a value that only just passes alone fails in mixed rounds. A file of
  1,000 URLs took 8 to 23 ms in the release gate of 2026-11-30.
- `maintenanceBatch` stays 5: `system.batch` at 5, 3 and 2 differed only by noise.
- `relationsPerPage` stays 20: `page.item` at 20, 12 and 8 relations had the same p90.
- `richTextBytes` keeps its earlier value: no candidate passed the limit sweep of 2026-11-30, the
  smallest included.
- `listPageSize` is 36, down from 48. Measured alone over 8 rounds, the first request of page 2
  on a fresh isolate took 7 to 9 ms (median 8, one outlier at 19) at 48 entries a page and 6 to
  8 ms (median 7) at 36; in mixed rounds, 48 entries a page reached a p90 of 8 ms. Smaller pages
  (24 and 12) were not faster at their first request, which an isolate's start-up cost
  dominates. 36 also failed `page.list` in both gates of 0.1.0 (p90 8 and 9) and is kept as the
  owner's choice.

`platform: 'paid'` raises the limits; `limits` overrides any of them (see
[configuration.md](configuration.md#platform-and-limits)).

| Limit | Free | Sizes |
|---|---|---|
| `listPageSize` | 36 | items on a list page |
| `relationsPerPage` | 20 | related entries rendered on a page |
| `searchResults` | 30 | results of the search page |
| `sitemapChunk` | 250 | URLs in one sitemap file |
| `maintenanceBatch` | 5 | entries per `reindex`, `paths reconcile` or `counters recount` call |
| `maintenanceBytes` | 20,000 | bytes of search text per maintenance call |
| `csvChunkRows` | 250 | rows per request of the form CSV export |
| `richTextBytes` | 4,096 | one rich text value, in one language |
| `jsonBodyBytes` | 16,384 | one JSON request body (four times `richTextBytes`) |
| `deliveriesPerTick` | 5 | hook deliveries per cron tick |
| `auditPruneBatch` | 1,000 | audit rows deleted per call |
| `cleanupBatch` | 1,000 | expired rows deleted per table per call |
| `FREE_LIST_MAX_PAGE` | 11 | the highest numbered page of a theme list route |
| `FREE_FALLBACK_LIST_MAX_PAGE` | 3 | the same, in a locale that falls back to the default one |

The two page caps are fixed, not `limits` keys, and apply on Free only. A list page selects its
page through an index before it reads any row, and a deeper page reads more rows for each entry
it skips. Each cap is the deepest page within `page.list`'s cap of 500 rows, at 36 entries a
page, measured at 10,000 entries on local D1:

- `FREE_LIST_MAX_PAGE` applies to a list of the entries that have the page's locale: any list in
  the default locale, and any list of a collection without `fallback: 'default'`. A deeper page
  reads one more row for each entry it skips: page 1 reads 112 rows, page 2 148 and page 11 472
  (the same at 1,000 entries).
- `FREE_FALLBACK_LIST_MAX_PAGE` applies to a list in another locale of a collection with
  `fallback: 'default'`. That list shows every entry and checks each entry it skips for a row in
  the locale or the default one, so a deeper page reads three more rows for each entry it skips:
  page 1 reads 150 rows, page 2 295, page 3 403 and page 4 511.

A page past its cap answers 404 without reading the list, and the page at the cap has no next
page (`data.hasNext` is `false`, and `data.pageCount` goes no higher). Link deep archives by
category or date instead, or run on the paid platform, where numbered pages have no cap.

`richTextBytes` is 4,096 on Free because none of the larger candidates the limit sweep of 2026-11-30 tried kept the
rich text pages within the margin. A site with longer text moves it to a second field, or to the
paid plan.

`csvChunkRows` went from 500 to 250 on 2026-11-30: the limit sweep predicted an export page of
500 rows at 6.43 and 7.51 ms in its two runs, over its 6.3 ms margin. The release gate had measured
one at p99 7 ms, with no margin.

`jsonBodyBytes` is four times `richTextBytes`, so a write whose JSON body holds rich text at the
cap in four or more locales, or several rich text fields near the cap, is over 16,384 bytes and
answers `413`. A write changes only the locales it names, so send such an entry one or two
locales at a time, or raise `jsonBodyBytes` (and measure the save against the contract).

## Paid-only

A few features are not offered on the Free plan, because one request cannot read that much
within 10 ms of CPU. They answer `409 paid_plan_required` and need `platform: 'paid'`:

- the single-request CSV export, `GET /api/v1/forms/<name>/export.csv?all=1`. The admin and the
  CLI export in pages on both plans.

Raising a limit above its Free value while `platform` is `'free'` is allowed, and logs once that
requests may exceed the Workers Free CPU limit.

## Measure your theme

A custom theme, or extra plugins, can cost more CPU than the starter. To check a site against the
contract, deploy a **staging copy** of it to a Workers Free account and run, from the site's
directory:

```sh
NILPRESS_TOKEN=<token> npx nilpress bench --suite free --remote --url https://<staging host> \
  --form <form name> --login --email <owner email> --password-stdin --out bench-free.json
```

The suite deploys a new version before each round, so each round starts on fresh isolates, sends
every endpoint class at least twice, records `wrangler tail`, and prints one row per class:

- `n`: how many requests of the class were seen.
- `p90`: the p90 CPU of the class's samples, in milliseconds, which the contract holds to 7 ms.
- `cold`, `first` and `warm`: p50, p99 and max CPU in milliseconds, for the first request of an
  isolate, the first request of the class on its isolate, and the later ones. No sample may be
  over 10 ms, and the first runs are usually the highest.
- `exceeded` and `killed`: requests the platform stopped, and requests it killed after the response.
- `rows read`: p50 and max of the D1 rows a request of the class read, after-response work
  included.

Below the table it prints the pooled request samples (n and p50, p90, p99 and max, the p99 held
to 7 ms), the number of bypassed requests no stat counts (see below), the D1 rows the run read
and wrote against the
[daily quotas](#d1-daily-quotas), then lists the isolates with overage, the start-up times, the
violations and a final `Result:` line (exit code 1 when there is a violation). A class the site
has nothing for (no search route, no feed) is skipped, with the reason. A class whose request
answers an error (other than `page.notFound`'s 404, and the form throttle's 429, which is left
out with a warning) fails, and a run that sees fewer than 3 cron ticks fails too.

A class the edge cache serves (a page, a crawl document, an API read) would be a cache hit on
its second request. (Not `page.search`: its second request searches the term twice, which finds
the same results under another cache key, so both requests are judged renders.) The suite
sends that request with `x-nilpress-bench-bypass: 1` and the API
token, so the Worker renders it past the cache, as anonymous, and its `repeat` samples measure a
real render. Such a request also pays for resolving the token, which no visitor does, so it
counts in the class's `repeat` only, not in its p90, its max or the pooled p99; a bypassed
render over the CPU limit still shows as an `exceededCpu` outcome or a kill. One that lands on an
isolate that has not run its class before is no repeat, so it counts in no stat, and the suite
prints how many did. The Worker
honours the header only on a `GET` or `HEAD` that carries the bench marker and a token with
`settings.manage`, so an anonymous request cannot skip the cache with it.

Choose the page that `page.item` measures with `--item <path>` and give it the heaviest content
your theme renders, and the sitemap file that `crawl.sitemap` measures with `--sitemap <path>`:
a full one, of `sitemapChunk` URLs (the suite lists a shorter one as lighter than the worst
case, and a release gate of that run is incomplete). See
[cli.md](cli.md#the-free-plan-suite) for every option, and [themes.md](themes.md#budget) for what
a theme can do to stay within its budget.
