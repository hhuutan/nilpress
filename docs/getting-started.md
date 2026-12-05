# Getting started

This page takes you from nothing to a running site with an owner account and a tour of the
admin. Deploying comes next: see [deployment.md](deployment.md).

Requirements: Node.js 22.12 or newer, and a package manager (pnpm or npm). Contributors working
in this repository need Node.js 22.16 or newer for the workspace tooling.

## Create a site

```sh
npm create nilpress@next my-site
# or: pnpm create nilpress@next my-site
```

During the beta, `@latest` is still the 0.0.0 placeholder, so the command asks for `@next`; `@latest` applies once a final release exists.

`create-nilpress` asks for the site name, URL and languages (or takes `--name`, `--url`,
`--locale`, `--locales`, `--theme`, `--eject-theme`, `--yes`, `--no-install`, `--no-git`; run it
with `--help`). It copies the starter site, installs the dependencies and makes the first git
commit. The result is described in [the project layout](#project-layout).

With pnpm, a newly published version is not installed for 24 hours (`minimumReleaseAge`):
within a day of a Nilpress release, use npm. The scaffold also writes a `pnpm-workspace.yaml`
that lets pnpm run the install scripts of `esbuild` and `workerd`; without it pnpm stops with
`ERR_PNPM_IGNORED_BUILDS`.
That file has settings only and no `packages` list, which pnpm 9 rejects (`packages field missing or empty`): use pnpm 10 or newer, or npm.

The starter ships English and Vietnamese text. Any other language you list works too: its pages
fall back to the English text and paths until you translate them. Theme text lives in the theme's
`strings`, by locale (see [themes.md](themes.md#routes)); paths are the collections' `routes`.

The scaffold fills `wrangler.jsonc` with names derived from the **directory** name (not from `--name`): the Worker
`<name>`, the D1 databases `<name>-db` and `<name>-aux`, and the R2 buckets `<name>-media` and
`<name>-form-files`. Only the two D1 database ids are placeholders (`TODO-db-id`,
`TODO-aux-id`) until you create the databases (see [deployment.md](deployment.md)).
`nilpress doctor` fails until they are real ids. You do not need any cloud resource for local
development. Each D1 binding also has a `preview_database_id` (`<name>-db-local`,
`<name>-aux-local`): wrangler names the local database after it, so replacing the TODO ids
keeps your local data.

## Run it locally

```sh
cd my-site
npx nilpress migrate apply --local                           # creates both local databases
npx nilpress user create --email you@example.com --role owner --local
npx nilpress dev                                             # http://localhost:8787
```

`user create` asks for the password twice on a hidden prompt (or reads one line from stdin
with `--password-stdin`). A password is never a command-line argument. The owner role holds
every permission.

`nilpress dev` builds the site, runs `wrangler dev` and rebuilds when `theme/`, `public/` or
`nilpress.config.ts` change. Pages are never cached locally (every response is a cache MISS) and
nothing is purged. Pass `--port <n>` if 8787 is taken.

Local secrets go in `.dev.vars`: copy `.dev.vars.example` (it is gitignored) and fill in what
you use. An empty value counts as unset.

### What does not work in `nilpress dev`

- **Passkeys.** The passkey relying party ID is the site host, and the local site is served from
  `localhost`, so registering and signing in with a passkey fail. Test passkeys on a deployed
  site.
- **Admin login from a phone over your LAN.** Session cookies are `Secure`, and a browser does
  not store a `Secure` cookie from a plain `http://192.168.x.x` address. Use a deployed site to
  check the admin on a phone.

Password sign-in on `http://localhost:8787/admin/` works. It, media uploads and form file
attachments need JavaScript in the browser, because the Workers Free plan's 10 ms of CPU per
request leaves no room to hash passwords or parse uploads on the server: see
[free-plan.md](free-plan.md).

## A tour of the admin

Open `/admin/` and sign in. The screens, as the owner sees them:

- **Dashboard** (`/admin/`): the landing screen. Each block shows only to users with its
  permission: new form submissions, the review queue, drafts not yet live and recent edits.
- **Content**: a list and an edit view per collection and singleton, generated from the field
  definitions in `nilpress.config.ts`, with a tab per language for localized fields. Entries in
  a collection with `drafts: true` have Save draft, Request review and Publish; after a
  publish, the live page updates within a few seconds. See
  [content-types.md](content-types.md#drafts-review-and-publishing).
- **Media**: the library of images and files.
- **Forms**: the inbox of each public form, with statuses and notes.
- **Users, Roles, API tokens**: people, their permissions, and tokens for scripts and the CLI.
- **Settings**: site settings (name, description, organization details, SEO defaults) and theme
  options; **Redirects**; **Audit log**.
- **Preview**: while signed in, add `?preview=1` to a public page to see the draft version. A
  preview is never cached.

The admin works on phones. A user sees only what their roles grant: the API checks every
permission, and the admin merely hides what you cannot use.

## Project layout

```
nilpress.config.ts      defineConfig({...}): content model, theme, plugins
theme/                  optional local theme (appears after `nilpress theme eject`)
public/                 files copied to the site root as they are (favicon.ico, …)
migrations/             0001_<name>.sql …, _snapshot.json, optional renames.json
migrations-aux/         migrations of the second database (with auxDatabase: true)
wrangler.jsonc          yours to edit; `nilpress doctor` checks it
.dev.vars.example       local secrets, all empty
.nilpress/              build output (gitignored)
backups/                `nilpress backup` output (gitignored)
```

## Change the content model

Edit `nilpress.config.ts` (see [content-types.md](content-types.md)), then:

```sh
npx nilpress migrate generate      # writes migrations/NNNN_<name>.sql and the new snapshot
npx nilpress migrate apply --local
```

Commit the migrations. Destructive changes (dropping or renaming) need extra steps: see
[cli.md](cli.md#migrations).

## Next

- [configuration.md](configuration.md): every `defineConfig` option.
- [themes.md](themes.md): change how the site looks.
- [deployment.md](deployment.md): put the site on Cloudflare.
- [free-plan.md](free-plan.md): what the Workers Free plan contract means for your site.
- [cli.md](cli.md): every command.
