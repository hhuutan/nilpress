# Releasing Nilpress

The packages listed in `scripts/release/packages.json` are published together, with one shared
version, by the **Release** workflow (`.github/workflows/release.yml`):

- Pushing a tag `v<x.y.z>` that points at a commit on `main` runs CI (`ci.yml`), builds and packs
  every package once (`scripts/release/check.mjs`, `scripts/release/pack.mjs`), then (when the `npm`
  environment requires it) waits for the owner to approve it and publishes the packed tarballs with
  `scripts/release/publish.mjs`.
- **Run workflow** (`workflow_dispatch`) does the same up to a publish dry run, without the
  `npm` environment. It never publishes.

npm authenticates the publish job through **trusted publishing** (GitHub OIDC). The workflow uses
no npm token or other secret: do not add one.

Provenance is automatic, not a flag. npm generates a provenance statement for every trusted
publish from a public repository, so every release of this repository carries one with no change
to the workflow. `publish.mjs` never passes `--provenance`: the statement does not need it, and
the flag makes a publish from a private repository fail.

Commands below use `<owner>/<repo>` for the GitHub repository, `<x.y.z>` for the version and
`example-co` for a staging site; replace them with your own values.

## One-time setup

The repository is public from its first commit. `main` (the release branch) and `develop` (the
integration branch) both start at that initial commit; work lands on `develop`, and `main` only
receives merges of `develop` for a release.

The order of the first launch: private vulnerability reporting, and the `npm` environment with a
required reviewer and the `v*` tag rule → reserve the names → trusted publishing → on `develop`,
the version bump (`pnpm release:version <x.y.z>`) and build, committed → the release gates A and B
(check 1, on a staging copy built from that commit, at least 12 hours apart) → merge `develop`
into `main` (the release commit, with `calibration.json`) → the rehearsal → tag.

1. **Licence holder.** `LICENSE` names the copyright holder; every package ships a copy. Change
   the line before a release if the holder changes.
2. **Enable private vulnerability reporting** (Settings → Code security) right after the
   repository is created.
3. **Create the GitHub environment `npm`** (repository Settings → Environments → New
   environment):
   - Required reviewers: the owner. If you are the only reviewer, leave "Prevent self-review"
     off, or nobody can approve your own tag.
   - Deployment branches and tags: "Selected branches and tags", with the single tag rule `v*`
     (no branch rules).
   - No environment secrets or variables.

   Required reviewers and deployment tag rules are available because the repository is public
   (on GitHub Free, Pro or Team, a private repository's environments lack them), so no tag
   publishes before the owner approves it.
4. **Reserve every package name on npm.** A trusted publisher can only be added to a package
   that already exists. For every name in `scripts/release/packages.json` that
   `npm view <name> version` reports as not found, publish a `0.0.0` placeholder by hand:

   ```sh
   dir=$(mktemp -d) && cd "$dir"
   # package.json: name, "version": "0.0.0", license, and the repository of this project
   # README.md: one line pointing at the repository
   npm publish --access public
   ```

   The directory holds only `package.json` and `README.md`. The `@nilpress/*` names need the
   `nilpress` npm organisation, with your account as an owner.
5. **Configure trusted publishing on npmjs.com, for every package.** A new trusted publisher
   configuration must complete its first successful publish within 2 days, so do this shortly
   before you push the first tag:
   - Settings → Trusted Publisher → GitHub Actions: organisation or user `<owner>`,
     repository `<repo>`, workflow filename `release.yml`, environment `npm`.
   - Allowed actions: tick **npm publish**. A configuration created after 2026-09-03 otherwise
     allows only `npm stage publish`.
   - The seven configurations expire together after 2 days without a publish.
   - Settings → Publishing access → "Require two-factor authentication and disallow tokens".
6. **Keep the packages publishable.** No listed `package.json` has `"private": true`;
   `pnpm release:check` reports any listed package that is private.

## Before the first release

The release gate: run each check against a staging deployment of `examples/starter` on a
**Workers Free** account, on a zone you control (a custom domain, not `workers.dev`), and fill
in every **Result:** line. Do not tag the first release until every result is recorded.
`check.mjs --tag` (run by the Release workflow) also refuses a tag unless
`scripts/budgets/calibration.json` records two passing gates, A and B (`gates`), that check 1
records (a tag with a pre-release part needs less: see [Pre-releases](#pre-releases)):
- each complete, of this version, with no violation, judged on each class's p90 and the pooled
  p99 (`statistic` `p90-class+p99-pooled`);
- both of the tagged tree's runtime sources: `sourceHash`, the SHA-256 of every file under
  `packages/*/src/`, `themes/*/src/` and `plugins/*/src/` (`free-limits.json` included, test
  files left out; `scripts/release/source-hash.mjs`), is the same in A, in B and in the tagged
  tree;
- B run at least 12 hours after A, and less than 30 days before the tag;
- at most 10 pooled samples over 7 ms in A and B together (`pooledOver7`);
- no class at a p90 of 7 ms in both (`classP90`).

A file that still holds the single `gate` key of earlier releases is refused: record gates A and
B again.

Sites deployed from a pre-release build need one-time steps (rebuilding the search index,
upgrading a version-1 schema snapshot): link
[Upgrading a pre-release database](docs/deployment.md#upgrading-a-pre-release-database) in the
first release's notes, and run them on the staging site first if it was deployed from one.

Set `NILPRESS_TOKEN` to an API token of the staging site with `settings.manage` (and the rights
of the measured collection, `projects` in the starter, and of the form). `nilpress bench`,
`reindex`, `counters recount`, `paths reconcile` and `cache purge` send that token (and `bench --login` the owner's
key) to `site.url` unless `--url` is given, and the starter's `site.url` is
`https://www.example.com`: pass `--url https://<staging host>` to every one of them, as below. In
the staging copy of `examples/starter`, set `site.url` to the staging origin (purges and the edge
cache follow it) and `indexable: false`, so the staging site stays out of search engines (see
[Staging and preview deployments](docs/deployment.md#staging-and-preview-deployments)). Before
the first deploy on a new account, open Workers & Pages once so the account has a
`workers.dev` subdomain, and do not look up the staging hostname before its custom domain
exists (see [Deploy](docs/deployment.md#8-deploy)).

1. **The Free-plan contract.** [Remote] Run it on a staging copy of the starter on a **Workers
   Free** account, with `platform: 'free'`, `NILPRESS_PASSWORD_PEPPER` unset or set as in
   production, and Turnstile's always-pass test keys.

   Seed the content first (the admin, the API, or a script with `NILPRESS_TOKEN`):
   - at least 1,000 published projects in the default locale, the size the D1 rows caps are
     measured at, which also fills the projects' first sitemap file (`limits.sitemapChunk`
     URLs, 250 on Free);
   - the 100 newest of them with distinct covers and about `limits.richTextBytes` of rich text
     per locale (4,096 bytes of JSON on Free), published in both locales, so that the list and
     search pages render real cards and bodies;
   - **one worst-case project**: `limits.relationsPerPage` relations (20 on Free), themselves with
     covers and bodies, a category, a 12-image gallery and rich text of about
     `limits.richTextBytes` per locale, published in both locales. Note its live path: `bench`
     measures it for `page.item`;
   - a search term that matches at least `limits.searchResults` (30 on Free) projects that have
     real bodies.

   In the staging copy, make the projects list render `limits.listPageSize` entries a page (36
   on Free) with `extendTheme`, setting the list route's `perPage` to it. The suite measures
   `page.list` on page 2 of that list, so it then measures a full page. Without it the starter's
   own `perPage`, 9, is measured, which is lighter than the worst case.

   Then run, from the staging site's directory, with the password on stdin:

   ```sh
   nilpress bench --suite free --remote --url https://<staging host> \
     --form quote-request --login --email <owner> --password-stdin \
     --item <path of the worst-case project> \
     --sitemap /sitemap-projects-<default locale>-1.xml \
     --search <the term that matches at least 30 projects> \
     --rounds 25 --fresh deploy --out bench-gate-A.json --yes
   node --max-semi-space-size=64 scripts/budgets/calibrate.mjs bench-gate-A.json
   ```

   That is gate A. Run gate B at least 12 hours later (the next UTC day, for the D1 quota), from
   the same commit, with the same command and `--out bench-gate-B.json`, then record it after A:

   ```sh
   node --max-semi-space-size=64 scripts/budgets/calibrate.mjs bench-gate-B.json --append
   ```

   The suite deploys a new version before every round, purges the cache, records
   `wrangler tail` itself, and exits with 1 on a violation. It needs the owner's password to
   change it to the same password (this ends the owner's other sessions). Pass criteria:
   - every class has p90 ≤ 7 ms and max ≤ 10 ms, fresh isolates included, and at least 10 judged
     samples (a class with fewer makes the gate incomplete);
   - the p99 of every request sample of the run, pooled across the request classes, is ≤ 7 ms
     (a class has 25 to 50 samples, so its own p99 is its slowest sample; see
     [How a run is judged](docs/free-plan.md#how-a-run-is-judged));
   - zero `exceededCpu`;
   - zero `Worker exceeded CPU time limit.` exceptions (including outcome `ok`);
   - zero per-isolate overage;
   - every startup < 300 ms;
   - at least 3 cron ticks measured, each job at p90 ≤ 7 ms and max ≤ 10 ms (cron ticks stay out
     of the pooled p99). Jobs that did not run during the suite are covered by the proxy cases.

   The second request of each class the edge cache serves, `page.search` aside (it searches
   the term twice, under another cache key), is a render past the cache
   (`x-nilpress-bench-bypass`, with `NILPRESS_TOKEN`); it counts in the class's `repeat` only,
   not in its p90, its max or the pooled p99. A bypassed render over the CPU limit still shows
   as an `exceededCpu` outcome or a kill.

   The server throttles a form to 10 tickets or submissions per 10 minutes per address, so the
   suite paces `form.ticket`, `form.put` and `form.submit` to at most 9 counted sends in any 10
   minutes, shared by the three. Rounds are about 100 s apart, so 25 rounds give each of the three
   at least 10 samples and a gate takes about 45 to 50 minutes. Run the gates in the early-UTC window:
   during busy hours (observed 15:00 to 21:00 UTC) every class ran about 1.6 to 2 times slower in
   some runs. Do not shorten the run: with fewer
   rounds a form class has too few samples and the gate is incomplete.

   If `wrangler tail --format json` names the CPU time differently from `cpuTime`, `CPUTimeMs` or
   `cpu_time_ms` (on the event or under `event`), fix `cpuTimeMs` in `packages/cli/src/bench.ts`
   first; the report then shows no CPU time for any class.

   `calibrate.mjs` writes `scripts/budgets/calibration.json`: the limit sweep's model
   (`a`, `b` and `c`, fitted by least squares to each request class's first-run p50, with the
   fit's RMSE; it prints each class's residual) and the `gates` that `check.mjs --tag` reads.
   Each gate records the run's date, the version the deployed Worker reported, the hash of the
   runtime sources of the tree `calibrate.mjs` runs in, the statistic the run was judged on, its
   violations and completeness, its pooled samples over 7 ms and each class's p90; no host and
   no raw events. Without `--append` the gate replaces the recorded ones (a new gate A); with
   it, the last recorded gate is kept as A and this one is added as B. A run that skipped a
   class, measured fewer than 3 cron ticks, had fewer rounds than request classes or measured
   less than the worst case (a `--sitemap` chunk of fewer than `sitemapChunk` URLs, a search
   term with fewer hits than `searchResults`: the report's `lighter`) records
   `complete: false` with the reasons, and `check.mjs --tag` refuses it, as it refuses a gate of
   another version. A run that left a request class out (`--classes`, or no `--form` or
   `--login`) is incomplete too, and the reasons name the missing ids.

   The gates record the staging site's version and runtime sources, so run them after
   `pnpm release:version <x.y.z>` and `pnpm -r build`, **with the version bump committed**, the
   staging copy built from that commit, and `calibrate.mjs` run in the same tree. Build staging
   from the bump commit and do not edit the runtime sources (`packages`, `themes`, `plugins`)
   until gate B is recorded: `calibrate.mjs` refuses to record a gate, and `check.mjs --tag` a
   tag, while they have uncommitted changes. A and B are the last two runs, both passing, on the
   same runtime sources:
   - record every gate run, a failed one included, without `--no-gate` (as A, or with
     `--append` as B): a failed run is then the last gate recorded, and `check.mjs --tag`
     refuses any pair it is part of;
   - a failed gate breaks the pair, even with no code change: the next passing run is a new A
     (record it without `--append`; `calibrate.mjs --append` warns when the gate it keeps as A
     failed or is incomplete);
   - any change to the runtime sources restarts the pair;
   - if gates keep failing without a code fix, stop and fix the code paths the report names.

   `--no-gate` is for runs that are not gates, such as a targeted run or a fit of the model
   alone: `node --max-semi-space-size=64 scripts/budgets/calibrate.mjs <suite.json> --no-gate`
   refits the model and leaves `gates` as they were. After gate B, record the
   `Result:` lines and commit `calibration.json` (neither is a runtime source, so the gates' hash
   still holds). The Free limits are set from account runs:
   `node --max-semi-space-size=64 scripts/budgets/sweep.mjs` lists candidates, and a limit is
   raised only after a run on the account at the new value (see
   [Limits](docs/free-plan.md#limits)).

   Result: not passed: gate A 17 violations, and its rerun 8 (01:38 to 02:26 UTC, the same night, recorded second in `calibration.json`; under 12 hours after A, so it could not have counted as gate B; see docs/free-plan.md); released as 0.1.0-beta.1. 0.1.0-beta.1 differs from the measured build (version 0.1.0) only by its version strings and a CLI `doctor` fix, so its Release run prints "measured 0.1.0, not 0.1.0-beta.1" and "runtime sources differ" as information.

2. Merged into check 1: the suite measures page CPU and the maintenance batches
   (`system.batch`) as endpoint classes.

3. **Purge reaches the edge.** On the custom domain: request a page twice (the second response
   has `x-nilpress-cache: HIT`), publish a change to it in the admin, wait a few seconds (the
   purge reaches the edge about 2–3 s after the publish response), then request it again: the
   response is a `MISS` and shows the change.

   Result: pass (2026-12-05, on the 0.1.0-beta.1 deployment, Workers Free staging): a project page
   answered MISS then HIT; after publishing a change through the API the page answered MISS with
   the change 2.3 s after the publish response.

4. **The purge queue drains.** Publish 30 changes within a minute (the admin or the API). The
   queue is empty within 3 ticks (3 minutes):
   `wrangler d1 execute <DB_AUX database name> --remote --command "SELECT COUNT(*) AS n FROM np_purge_queue"`
   returns `0` (the starter keeps the purge queue in `DB_AUX`).

   Result: pass (2026-12-05, same deployment): 30 publishes in 32.5 s; the purge queue held 5 rows
   right after and 0 at the next cron minute.

5. **Backup and restore on remote D1.** Store an entry whose row is about 300 KB on staging, with a U+0000 character and a Vietnamese string (for example `Tiếng Việt, đường`) inside the large value, run
   `nilpress backup --remote`, create a scratch D1 database, and in a copy of the site directory
   whose `wrangler.jsonc` binds `DB` to the scratch database, run
   `nilpress restore <file> --remote`. The restore succeeds
   and the 300 KB row is back, byte for byte, including the U+0000 and the Vietnamese text. This exercises, against the real service:
   - several `PRAGMA table_info(...)` statements in one `wrangler d1 execute --json --command`
     (the backup reads every table's columns that way);
   - the hex-encoded path for a value holding U+0000 (a U+0000 in SQL text fails on D1);
   - `PRAGMA defer_foreign_keys = on` and `CREATE VIRTUAL TABLE ... USING fts5` inside a
     `wrangler d1 execute --file` import (the restore).

   Delete the scratch database afterwards.

   Result: pending: run on its own UTC day (the restore writes every row).

6. **Admin headers.** `curl -sI https://<staging host>/admin/` shows the
   `Content-Security-Policy`, `X-Robots-Tag: noindex` and `Cache-Control: no-store`.

   Result: pass (2026-12-05, same deployment): `/admin/` answered 200 with `Content-Security-Policy`,
   `X-Robots-Tag: noindex` and `Cache-Control: no-store`.

7. **Migrations on remote D1.** `wrangler d1 time-travel info <database> --json` prints an
   object with a `bookmark` string, which is what `nilpress migrate apply --remote` parses.

   Result: pass (2026-12-05, same deployment): `wrangler d1 time-travel info <db> --json` printed a
   `bookmark` string for both databases.

   Then, with a pending migration for each database (`DB` and `DB_AUX`),
   `nilpress migrate apply --remote --yes` runs `wrangler d1 migrations apply --remote` for both
   without a prompt (it sets `CI=1`) and prints each database's own Time Travel bookmark and
   restore command before applying.

   Result: pass (2026-12-05, same deployment): with a throwaway pending migration in each database
   (kept out of the repository), `nilpress migrate apply --remote --yes` applied both without a
   prompt and printed each database's Time Travel bookmark and restore command before applying.

## Each release

1. On `develop`, with a clean tree, write the version's section of `CHANGELOG.md`, then:

   ```sh
   pnpm release:version <x.y.z>   # sets the version in every listed package and core's VERSION
   pnpm test                      # the version-sensitive tests follow the new version
   pnpm -r build
   pnpm release:check             # packs every package and checks the packed manifests
   ```

   Commit the version bump before the gates, so that their runtime-source hash includes it:

   ```sh
   git commit -am "chore(release): v<x.y.z>"
   ```

   Then run the Free-plan gates for this version (check 1 of [Before the first
   release](#one-time-setup)): deploy a staging copy built from this commit, run gate A
   (`nilpress bench --suite free`, then `calibrate.mjs <gate A>.json`), and at least 12 hours
   later gate B (`calibrate.mjs <gate B>.json --append`). The gates record the staging site's
   version and runtime sources, and `check.mjs --tag` refuses a tag of another version or of
   other runtime sources, so every release runs them again. Commit `calibration.json`:

   ```sh
   git commit -m "chore(budgets): record the Free-plan gates of v<x.y.z>" scripts/budgets/calibration.json
   ```

2. Merge `develop` into `main` (a pull request, so CI runs on it) with a merge commit, not a
   squash.
3. Once the release commit is on `main` and before the tag, rehearse: Actions → Release → Run
   workflow on `main` (see [Rehearsal](#rehearsal)).
4. Tag the merge commit on `main` and push only the tag:

   ```sh
   git switch main && git pull
   git tag -a v<x.y.z> -m "v<x.y.z>"
   git push origin v<x.y.z>
   ```

   The tag must be `v` followed by the version in the packages; a tag on a commit that is not on
   `main` fails the build job. A version with a pre-release part (`1.2.0-beta.1`) is published
   under the `next` dist-tag, any other under `latest`.
5. In the Actions tab, open the Release run. If the `npm` environment has required reviewers,
   approve it once CI and the build job have passed; otherwise the publish job starts by itself.
6. On npmjs.com, check that every package shows the new version and its provenance ("Built and
   signed on GitHub Actions").
7. Create the GitHub Release from the tag, with the version's `CHANGELOG.md` section as its notes,
   once npm shows the version.

## Pre-releases

A version with a pre-release part (`<x.y.z>-beta.1`, `<x.y.z>-rc.1`) is released as in
[Each release](#each-release), with these differences:

- Set it with `pnpm release:version <x.y.z>-beta.1` before the final version: a pre-release
  comes before its final version, and `version.mjs` accepts only a greater version than the
  current one (`0.1.0-beta.1`, then `0.1.0-beta.2` or `0.1.0-rc.1`, then `0.1.0`).
- Its tag does not need passing gates. `check.mjs --tag v<x.y.z>-beta.1` prints each problem
  the two-gate rule finds as a `gate not passed: …` line and does not refuse the tag for it. It
  still refuses the tag unless `scripts/budgets/calibration.json` is valid and records at least
  one gate run: run check 1 on the pre-release and commit `calibration.json` with the result,
  failed or not, so that the pre-release publishes its gate result as information. Put the
  result (the recorded gates, or the `gate not passed` lines of the Release run) in the release
  notes. Every other check (the versions, `VERSION` and `WORKER_VERSION`, the packages, the
  licence, uncommitted runtime sources) still refuses the tag.
- `publish.mjs` publishes it under the npm dist-tag `next`, never `latest`, so `npm install`
  and `npm create nilpress` keep resolving the last final release. Install the pre-release
  with `@next`: `npm create nilpress@next my-site`. Until a final release exists, `latest` is
  the `0.0.0` placeholder of [One-time setup](#one-time-setup) step 4.
- Create its GitHub Release as a pre-release.

A final release still needs the full two-gate rule of check 1: gates A and B of its own version
and runtime sources. A pre-release's gates never count for it, as they record another version.

## Rehearsal

Actions → Release → **Run workflow** on `develop` or `main` runs CI, builds and packs, and runs
`publish.mjs --dry-run`. It skips `check.mjs` entirely (not only the tag checks) and the `main` ancestry check,
does not use the `npm` environment and cannot publish. Use it after changing the workflow or the
release scripts. GitHub lists a `workflow_dispatch` workflow only once the workflow file is on the
default branch, so the workflow must be on `main` before you can run it.

## Recovering from a partial publish

If the publish job fails part-way (a network error, an npm outage), re-run the failed job from
the Actions tab. `publish.mjs` verifies the tarballs again and skips every package version the
registry already has, so the run resumes where it stopped.

The packed tarballs (the `release` artifact) are kept for 7 days. After that, re-running only
the publish job fails because the artifact is gone: use **Re-run all jobs** instead, which packs
again from the same tag; `publish.mjs` still skips the versions already published.

Never unpublish a version. If a published version is broken, fix it and release a new patch
version.
