# CLI

The `nilpress` package provides the command line. In a site, run it as `npx nilpress <command>`
(or `pnpm exec nilpress`). `nilpress --help` lists the commands and `nilpress <command> --help`
shows a command's options. Exit codes: 0 success, 1 a problem (a failed check, a refused
migration, an error), 2 a usage mistake.

Commands read `nilpress.config.ts` and `wrangler.jsonc` of the current directory. `wrangler.jsonc`
is **yours**: Nilpress never writes it, and [`nilpress doctor`](#doctor) checks it. The CLI runs
the `wrangler` installed in your project, never through a shell.

**Passwords are never arguments.** Commands that need one read it from a hidden prompt (asked
twice) or, with `--password-stdin`, from stdin.

| Command | Purpose |
|---|---|
| [`dev`](#dev) | Build and run the site locally |
| [`build`](#build) | Build the Worker and static assets |
| [`migrate generate`](#migrations) | Write a migration for config changes |
| [`migrate apply`](#migrations) | Apply pending migrations |
| [`user create`](#users) | Create a user |
| [`user set-password`](#users) | Set a user's password |
| [`reindex`](#maintenance) | Rebuild the search index |
| [`counters recount`](#maintenance) | Count every collection's entries into its counters again |
| [`paths reconcile`](#maintenance) | Rebuild the path index |
| [`cache purge`](#maintenance) | Purge the whole site from the CDN cache |
| [`backup`](#backup-and-restore) | Write a logical backup |
| [`restore`](#backup-and-restore) | Restore a backup |
| [`theme eject`](#theme-eject) | Copy the theme package into `theme/` |
| [`deploy`](#deploy) | Build, migrate and deploy |
| [`doctor`](#doctor) | Check the project setup |
| [`bench`](#bench) | Measure a deployed site |

`create-nilpress` is a separate package (`npm create nilpress`): see
[getting-started.md](getting-started.md).

## dev

`nilpress dev [--port <n>]` builds, writes `.nilpress/dev-worker.ts` and runs `wrangler dev`. It
rebuilds when `theme/`, `public/` or `nilpress.config.ts` change; a failed rebuild is printed and
watching continues. Pages are never cached (every response is a MISS) and nothing is purged. The
admin is copied once: there is no admin dev server. Passkeys and the admin from another device
do not work locally (see [getting-started.md](getting-started.md#what-does-not-work-in-nilpress-dev)).

## build

`nilpress build` writes `.nilpress/worker.ts` and `.nilpress/public/` (the admin app, hashed
theme assets, `public/` files and the `_headers` file for the admin). It prints the build id, the
Worker bundle size (gzip), the admin size and the asset count. It refuses files in `public/` that
use reserved names (see [themes.md](themes.md#assets)).

It also prints a startup estimate: the Worker's module scope imported in Node, times 5, and warns
above 300 ms. The estimate stops at the startup warm-up's first `await` (Node runs the rest of
the warm-up after the import; Workers run it within startup), so it is a lower bound. The
Worker Startup Time that `wrangler deploy` prints is the figure the contract holds you to.
`NILPRESS_STARTUP_PROBE=off` skips the estimate (no timing, no warning); it exists for tests
that must not depend on machine speed.

## Migrations

`nilpress migrate generate [--name <slug>] [--allow-destructive] [--write-manual]` compares the
config with `migrations/_snapshot.json` and writes `migrations/<NNNN>_<name>.sql` and the new
snapshot (`No schema changes` when there is nothing to do). With `auxDatabase: true`, the
changes to the `DB_AUX` tables go to `migrations-aux/`, numbered on their own. Switching
`auxDatabase` for an existing database is refused: see
[scaling.md](scaling.md#auxdatabase-and-why-it-cannot-be-switched-later).

`nilpress migrate apply [--local | --remote] [--yes] [--skip-backup] [--backup]` applies the
migrations the database has not applied yet with `wrangler d1 migrations apply`, `DB` first
and then `DB_AUX`.

- `--local` (the default) is your development database. `--remote` is production: it prints the
  Time Travel bookmark and the restore command **for each database**, then asks to confirm.
  `--yes` skips the question and is needed without a terminal.
- A migration that can drop or move data (marked `-- nilpress: destructive` or
  `-- nilpress: renames`, or containing `DROP`, `RENAME`, `DELETE FROM` or `UPDATE`) is preceded,
  on `--remote`, by a backup in `backups/`. A failed backup stops the apply, and so do rows
  that change while it runs, except new form submissions (`f_*` tables), which only print a
  warning. `--skip-backup` applies without it (Time Travel stays the way back); `--backup` also
  backs up a `--local` database.
- Files that still contain `-- MANUAL:` lines are refused.
- A migration that creates indexes on tables that already exist prints a warning
  (`new indexes on existing tables (<n>)`) and writes it into the file: creating an index writes
  about one row per row of its table, and Workers Free allows 100,000 rows written a day. Apply
  such a migration on a day with room, especially on a site with many entries.
- A migration that adds columns copied from other rows fills them with `UPDATE` statements right
  after adding them, before creating their indexes, for example a live locale table's copy of
  its entry's `created_at` and `published_at`. It warns (`fills copied columns`): such an
  `UPDATE` writes one row per row of its table.
- The migration that creates the entry counters (`np_counters`) counts the entries of every
  existing collection into them. So does one that adds or drops a collection's draft tables, or
  gives it its first localized field. It reads every entry of the collection and writes a few
  rows.
- The two databases are separate steps: a change that spans both is not atomic.

### Destructive changes

`migrate generate` refuses a change that drops columns or tables, because their data would be
lost, and tells you why. Rerun it with `--allow-destructive` once you accept the loss. Moving a
field from `localized` to shared drops every non-default locale's values, so it is destructive;
moving shared to `localized` is not.

Some changes cannot be written automatically (a field changing kind, a rename inside a `group`).
`--write-manual` writes the migration with a `-- MANUAL:` comment per step instead of refusing:
edit the file to do each step, delete the comments, then apply.

### Renames: `migrations/renames.json`

The generator cannot tell a rename from "drop one thing, add another", so a rename is declared
in an optional file, which you write **before** running `migrate generate`:

```json
{
  "collections": { "articles": "posts" },
  "fields": { "posts.name": "posts.title" },
  "forms": { "contact": "quote-request" }
}
```

- `collections` covers collections and singletons (old name to new name); `fields` uses
  `<collection>.<field>`; `forms` renames forms.
- Field keys use the **new** collection name when both are renamed in the same run (above:
  `posts.name`, not `articles.name`).
- An entry applies only when its old name exists in the previous snapshot and its new name
  exists in the config. Any entry that does not match, such as a typo, is an error, and nothing is
  written.
- Applied entries are removed from the file, and the file is deleted when empty.
- A renamed or removed collection or form also gets its paths, redirects, permissions and cache
  cleaned up in the same migration.
- Renaming a field inside a `group`, or changing a field's kind in the same run, is refused with a
  "migrate manually" message. A form's **field** cannot be renamed in v1: it is a drop and an
  add, and the old values are lost.

**Rename a field.** In the config rename `name` to `title` in `posts`, then:

```json
{ "fields": { "posts.name": "posts.title" } }
```

```sh
npx nilpress migrate generate --name rename-post-title
npx nilpress migrate apply --local
```

**Rename a collection.** Rename it in the config and in every theme route key
(`articles:list` to `posts:list`), declare it, generate:

```json
{ "collections": { "articles": "posts" } }
```

**Remove a collection safely.** Delete it from the config, run `migrate generate`: it refuses,
as the table would be dropped. Back up (`nilpress backup --remote`), then run
`npx nilpress migrate generate --allow-destructive`. The migration is marked
`-- nilpress: destructive`, so `migrate apply --remote` backs up again before it runs, and it
removes the collection's paths, redirects, permissions and cached pages.

## Users

- `nilpress user create --email <e> --role <ids> [--name <n>] [--password-stdin] [--local | --remote] [--yes]`.
  `--role` takes built-in role ids (`owner`, `admin`, `editor`, `viewer`), comma separated.
  The first owner of a site is created this way.
- `nilpress user set-password --email <e> [--password-stdin] [--local | --remote] [--yes]`
  sets a new password: the CLI derives its key (PBKDF2-SHA256 at 600,000 iterations, as the
  browser does; the server never sees the password) and stores it, ends every place the user is
  signed in, and keeps API tokens and passkeys. The password needs 12 to 256 characters. It
  is also how you recover a locked-out owner, reset an account that a pre-release version
  created (it answers `password_reset_required`), and recover after changing or losing
  `NILPRESS_PASSWORD_PEPPER` (see [security.md](security.md#passwords)).

Remote changes ask for confirmation unless `--yes` is given.

## Maintenance

`nilpress reindex`, `nilpress paths reconcile`, `nilpress counters recount` and
`nilpress cache purge` call the site over HTTP and need `NILPRESS_TOKEN`, an API token with `settings.manage` (created in the admin).

```sh
export NILPRESS_TOKEN=…
npx nilpress reindex --url https://www.example.com
```

Options: `--url <origin>` (default `site.url`; the CLI refuses a `site.url` that is still a
placeholder such as `www.example.com`, so pass `--url` with the real origin until you set it), and for all but `cache purge`
`--collection <c>` and `--cursor <c>`. A run processes entries in batches sized by
[`limits`](configuration.md#platform-and-limits) until all are done; on a network error it
prints the command that resumes it. `paths reconcile` ends with a cache purge.

The token is never sent over `http:` except to `localhost`, `127.0.0.1` or `[::1]`, and the CLI
does not follow redirects on these calls: a 3xx is an error naming its `Location`.

`reindex` rewrites the search text of every entry and removes that of entries that no longer exist
(deleted with SQL, or by an older version after a rollback), so run it **while nobody is editing**. It ends with
`The search index is complete.` once no row of an older version is left. If it stops before that,
run the command it prints, or start it again from the beginning: both are safe. When something keeps
writing such rows while it runs (a Worker of an older version, or a script), it gives up with a 409
after going over them 20 times. Stop the writer, then start again from the beginning, without
`--cursor`, as the command it prints does: a cursor of that run passes over rows that are left.
An upgraded site runs it once: see [scaling.md](scaling.md#the-search-index).

`counters recount` counts the entries of each collection into the numbers the admin shows (totals,
unpublished, in review, by language). Editors can go on working while it runs, and it can run
beside the cron's weekly recount: the two finish it together. See
[scaling.md](scaling.md#the-weekly-recount) for when to run it by hand.

## Backup and restore

`nilpress backup [--local | --remote] [--output <file>] [--include-transient]` and
`nilpress restore <file> [--local | --remote] [--db main|aux] [--yes] [--force]
[--confirm-db <name>] [--url <origin>]`. What they write, what they leave out and the cautions
are in [deployment.md](deployment.md#backups). `restore` needs an empty database unless
`--force` is given, and is not atomic. After the import, `restore` sends `NILPRESS_TOKEN` for its last step (`reindex`, `counters recount`, then `cache purge`), under the same placeholder and plain-`http:` rule as `reindex`, and it refuses before changing anything if that rule would stop it.

## theme eject

`nilpress theme eject [--force]` copies the active theme package's `src/` to `theme/`, its assets
to `theme/assets/`, makes the theme `local` and points your config at `./theme`. It prints the
dependency you can remove. `--force` overwrites an existing `theme/`.

## deploy

`nilpress deploy [--yes] [--skip-backup]` builds, runs `doctor` (a ✗ stops it), applies pending
migrations to the remote database (then `DB_AUX`), and runs `wrangler deploy`. Migrations run
first, so the old Worker briefly runs on the new schema. The Time Travel bookmark of each
database is printed first; it is the rollback for data. See
[deployment.md](deployment.md#8-deploy).

## doctor

`nilpress doctor [--local]` checks `wrangler.jsonc` (bindings, the cron trigger, placeholder
D1 database ids and empty bucket names, `MEDIA` and `FORM_FILES` not being the same bucket,
`main`, `assets.directory`, `minify`, `compatibility_date`, the site route,
`media.publicBaseUrl`, `limits.cpu_ms` against `platform`, `vars.CF_ZONE_ID` on
`platform: 'free'`, the theme's peer range, Turnstile keys), `.gitignore`, the installed packages (matching versions) and the build output
(including the `_headers` file). It prints `✓`, `✗` (a problem) or `!` (a warning) per check and
exits 1 on any `✗`. It never uses the network, so it cannot see custom domains on buckets: never
attach one to `FORM_FILES`. `--local` also reads the local database and reports roles that
grant permissions of collections or forms that no longer exist.

## bench

`nilpress bench --remote [--url <origin>] [--path <p>] [--runs <n>] [--login --email <e>
[--password-stdin]] [--tail-file <f>]` measures a **deployed** site, owner-run. It needs
`NILPRESS_TOKEN` (update rights on the measured collection). It requests `<path>?preview=1` (an
uncached render) `--runs` times (default 50) and prints wall times; with `--login` it also times
five logins, a password change and a logout. CPU time comes from `wrangler tail --format json >
tail.json`, recorded in another terminal while it runs. `nilpress bench --tail-file tail.json`
alone (no `--runs` or `--login`) only reads the recording: it sends no request and needs no
token or `--remote`; with `--runs` or `--login` it runs those requests first and reads the file afterwards. It
reports p50, p95 and max CPU per request kind with each request's `outcome` (`ok`, or
`exceededCpu` when Cloudflare stopped the request), and lists every request whose outcome is not
`ok`. On Workers Free the 10 ms CPU limit is enforced per isolate: an isolate may exceed it for
about 2,000 ms in total, after which every invocation on it is stopped at about 10 ms (see
[free-plan.md](free-plan.md#measured-platform-facts)). So a request over 10 ms with outcome `ok`
is still a problem, because it spends that budget. `wrangler tail` samples bursts of requests, so record CPU times from
sequential runs only. This is the authoritative check; `pnpm budgets` in the repository is only a
CPU proxy. See [scaling.md](scaling.md).

### The Free-plan suite

`nilpress bench --suite free --remote --url <origin> [--rounds <n>] [--fresh deploy|none]
[--classes <a,b>] [--collection <c>] [--item <path>] [--sitemap <path>] [--search <term>] [--form <f>]
[--login --email <e> --password-stdin] [--out <file.json>] [--yes]` checks the Workers Free
plan contract on a **staging** copy of the site, run from its project directory. It needs
`NILPRESS_TOKEN` (an API token with `settings.manage` and the rights of the measured
collection). Every endpoint class (`page.item`, `api.read`, `admin.publish`, …) and every
cron job must stay at p90 ≤ 7 ms and max ≤ 10 ms of CPU, fresh isolates included, and the
p99 of every request sample of the run, pooled across the request classes (cron ticks aside),
at most 7 ms. The run also needs no `exceededCpu` outcome, no `Worker exceeded CPU
time limit.` exception (a `waitUntil` stopped after the response keeps outcome `ok`), no
overage on any isolate and a Worker Startup Time of at most 300 ms.

- Percentiles are nearest-rank, and a class or cron job has at most about 50 samples, so its
  p99 is its slowest sample. The p90 judges each class's tail, the 10 ms limit its slowest
  sample, and the pooled p99 the tail of the whole run: one class whose p90 is over 7 ms fails
  the run even when the pooled p99 passes, and a tail spread thinly over many classes fails the
  pooled p99.

- It starts one `wrangler tail --format json` of its own and stops it at the end. Each request
  carries an `x-nilpress-bench: <class>` header; the Worker logs the class, the isolate and how
  many marked requests the isolate has served (`n`) and how many runs of its class (`classN`),
  so the first request (`n = 1`) is the cold sample and the first run of a class (`classN = 1`)
  its `first` sample, even when the isolate served another class before. Once the request's
  work is done, the Worker also logs the D1 rows it read and wrote. Scheduled runs seen
  meanwhile are reported as `cron.tick:<job>`, with their rows too, and counted apart from the
  requests (a cron run never makes an isolate's first request look warm). A run that sees fewer
  than 3 cron ticks is a violation.
- Each round purges the whole cache, runs `wrangler deploy` (no rebuild, a new version) and
  waits, then sends every class twice, one request at a time, the round's focus class first.
  `--rounds` defaults to one round per class, so each class is first on a fresh isolate once.
  `--fresh none` deploys nothing. Deploying and purging ask for confirmation unless `--yes`.
- The second request of a class the edge cache serves (`page.static`, `page.item`,
  `page.list`, `crawl.sitemap`, `crawl.feed`, `api.read`) carries `x-nilpress-bench-bypass: 1`
  and `NILPRESS_TOKEN`, so that it is a render rather than a cache hit, and the class's `repeat`
  samples measure its cost per render. Such a sample also pays for resolving the token (a D1
  batch and a SHA-256), which no visitor does, so it counts in the class's `repeat` only, never
  in its `all`, its p90, its max or the pooled p99; a bypassed render over the CPU limit still
  counts in `exceeded` and `killed`. One that lands on an isolate that has not run its class
  before is no repeat, so no stat counts it; the output says how many there were. The Worker honours the header only on a `GET` or `HEAD`
  that also carries `x-nilpress-bench` and an API token with `settings.manage`: it then skips
  the edge lookup and stores nothing, serves the request as anonymous (the same body and
  `Cache-Control` as a `MISS`, no drafts, no preview) and marks it `x-nilpress-cache: BYPASS`.
  Without all three, the header changes nothing. `page.hit` stays a cache hit.
- `--item <path>` chooses the page that `page.item` measures (a site path such as
  `/projects/worst-case`); without it, the suite measures the live path of the first published
  entry of `--collection`. Point it at the heaviest page you have: the release gate seeds a
  worst-case project and passes its path (see [RELEASING.md](../RELEASING.md)).
- `--sitemap <path>` chooses the sitemap chunk that `crawl.sitemap` measures (a site path such
  as `/sitemap-projects-en-1.xml`); without it, the suite measures the first chunk of
  `--collection` in the default locale. Before the first round, the suite fetches that chunk
  once, unmarked, and when it holds fewer URLs than the site's `sitemapChunk` limit, lists it
  under `Lighter than the worst case` and in the report's `lighter`, since the class then
  measures less than a full chunk.
- `--search <term>` chooses the term that `page.search` searches; without it, the suite searches
  the first word of the title of the first published entry of `--collection`, not a random
  string that matches nothing. Before the first round, the suite searches `--collection` for
  that term once through the API, unmarked, and when it finds fewer entries than the site's
  `searchResults` limit, lists it under `Lighter than the worst case` and in the report's
  `lighter`, since the search page then renders less than a full page of results. Measuring
  less is no violation, but a release gate recorded from such a run is incomplete. The second request of a round searches the term twice (`q=<term> <term>`): every
  word of a search must match, so it finds the same results, under a cache key of its own. Both
  requests render past the cache without the bypass, as a visitor's search does, and both are
  judged.
- It creates a bench entry in `--collection` (default: the first collection with an item route)
  and a bench image and PDF, and deletes them at the end. `--form` adds the form classes (one
  JSON submission per request; staging uses Turnstile's always-pass test keys). Tickets and
  submissions of a form are throttled to 10 per 10 minutes per address, so the suite paces the
  form classes (`form.ticket`, `form.put`, `form.submit`) itself: it makes at most 9 counted
  sends in any 10 minutes, shared by the three (a `form.put` counts for its ticket request, not
  its PUT), sends each class once per round while there is room and twice on its focus round,
  and serves the class with the fewest sends first. A send it defers is not made and is not a
  warning, so a form run needs rounds that are minutes apart (about 100 s each: 25 rounds give
  each class at least 10 samples); a 429 on a send that was made is still reported as a warning
  with its reason, never as a measurement.
- A request class needs at least 10 judged samples. With fewer (a form class held back by the
  pacing above, say), the gate is incomplete and cannot pass, however fast its few samples
  were.
  `--login` adds logins and the password change to the same password.
- A class the site has nothing for (no search route, no feed, a list with one page, media on a
  media domain) is skipped; each skip is printed with its reason and kept in the `--out`
  report. Every class's endpoint exists in this version, so a 404 on a class, other than
  `page.notFound`, any other error answer (a 403, a 500, …), or a fixture the
  suite could not create, is a violation, and the class is not sent again. A response served
  from the cache where a render was expected is left out of the stats, with a warning. A request
  left out of the stats still counts in its class's `exceeded` and `killed` and in its isolate's
  overage.

It prints a table per class (n, the p90 of its samples, cold, first and warm p50/p99/max,
exceeded, killed, and the D1 rows a request read, p50/max), a line with the pooled request
samples (n and p50/p90/p99/max), the number of bypassed requests no stat counts, the D1 rows the
whole run read and wrote against the account's
daily quotas, the isolates with overage, the startup times, the violations and a `Result:` line,
writes the report as JSON with `--out` (per class `all`, `cold`, `warm`, `first` and `repeat`,
each with `n`, `p50`, `p90`, `p99` and `max`; `pooled`; `pooledOver7`, how many of the pooled
samples are over 7 ms, which the release gate records; `events[]`, every marked invocation in
tail order with its `isolate`, `n`, `classN`, `cls`, `cpuMs`, `wallMs`, `outcome`, `excluded`
and `bypassed`; `unjudgedBypassed`; `lighter`, what the run measured lighter than the worst
case; `workerVersions`, the versions the markers name, and
`nilpressVersion`, the version the deployed Worker runs, `null` unless there is exactly one, which is a
violation; `cliVersion`, the version of the CLI that ran the suite, for information), and exits with 1 on any violation.
