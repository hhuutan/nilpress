# Nilpress

[![license MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![npm next](https://img.shields.io/npm/v/nilpress/next?label=npm%40next)](https://www.npmjs.com/package/nilpress?activeTab=versions)
[![CI](https://github.com/hhuutan/nilpress/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/hhuutan/nilpress/actions/workflows/ci.yml)
[![Release](https://github.com/hhuutan/nilpress/actions/workflows/release.yml/badge.svg)](https://github.com/hhuutan/nilpress/actions/workflows/release.yml)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)](#contributing)

**Static speed. Live publishing. Zero hosting cost.**

Nilpress is an open-source CMS framework that runs entirely on Cloudflare: Workers, D1, R2 and the CDN cache. It is built to make the most of Cloudflare's free plan, and to grow onto the paid plan when a site needs more, without a rewrite.

The name: *nil* (zero) + *press* (publishing).

## Releases

- **Latest:** [0.1.0-beta.1](https://github.com/hhuutan/nilpress/releases/tag/v0.1.0-beta.1), a pre-release published on npm under the `next` tag. Release notes: [CHANGELOG.md](CHANGELOG.md).
- **All releases:** [GitHub Releases](https://github.com/hhuutan/nilpress/releases) and the npm packages [`nilpress`](https://www.npmjs.com/package/nilpress), [`create-nilpress`](https://www.npmjs.com/package/create-nilpress) and [`@nilpress/core`](https://www.npmjs.com/package/@nilpress/core).

## Why Nilpress

- **Light on every request.** Pages are rendered once, served from the edge cache, and purged precisely when content is published. Editors publish and the page updates within seconds, with no rebuild.
- **Everything in one Cloudflare account.** Content lives in D1, media in R2. No external services and no Git account needed to edit content.
- **Code-first content types.** Declare collections in TypeScript; Nilpress derives the database schema, migrations, validation and a REST API.
- **Built for real sites.** Drafts and review, per-locale publishing, field-level translations, role-based access control, full-text search and SEO by default.
- **Modular.** Plugins are composed at build time, so a site only ships the code it uses: from a simple blog to business workflows.

## Quick start

```sh
npm create nilpress@next my-site
cd my-site
npx nilpress migrate apply --local
npx nilpress user create --email you@example.com --role owner --local   # the password is prompted
npx nilpress dev
```

During the beta, `@latest` is still the 0.0.0 placeholder, so the command asks for `@next`; `@latest` applies once a final release exists.

Open http://localhost:8787 for the site and http://localhost:8787/admin/ for the admin. This runs
locally, before any Cloudflare resource exists. To go live, see
[docs/getting-started.md](docs/getting-started.md) and [docs/deployment.md](docs/deployment.md).

## Requirements

- Node.js 22.12 or newer.
- A Cloudflare account; the free plan is enough to start.
- For production, a custom domain on that account: edge caching and purge work only there. On a
  custom domain without a purge token, pages are cached for about a minute. On `*.workers.dev`,
  do not count on any edge caching: every view may be rendered and read D1. Use it for previews.

## What is included

- **Core** (`@nilpress/core`): content types, drafts and review, per-locale publishing, role-based
  access control, passkeys, full-text search, SEO, forms with attachments, and an edge cache with
  precise purge.
- **Admin** (`@nilpress/admin`): the admin single-page app, served at `/admin/`.
- **CLI** (`nilpress`): build, dev, migrations with safe renames, backup and restore, deploy,
  bench and more.
- **`create-nilpress`**: scaffolds a site.
- **Starter site and theme**: `examples/starter` and `@nilpress/theme-starter`.
- **Plugins**: `@nilpress/plugin-telegram` and `@nilpress/plugin-indexnow`.
- **Free to paid scaling**: `platform`, `limits` and `auxDatabase` settings move a site from the
  free plan to the paid plan without a rewrite.

## Documentation

- [Getting started](docs/getting-started.md): create a site, run it locally, take the admin tour.
- [Configuration](docs/configuration.md): every setting of `nilpress.config.ts`.
- [Content types](docs/content-types.md): declare collections and fields.
- [Themes](docs/themes.md): render pages, and eject or write a theme.
- [Content API](docs/api.md): list a collection's entries as JSON, page by cursor or offset.
- [Plugins](docs/plugins.md): use and write plugins.
- [Deployment](docs/deployment.md): create the Cloudflare resources and go live.
- [The Workers Free plan contract](docs/free-plan.md): what Nilpress targets on the free plan (0.1.0-beta.1 did not pass its gates), and how to measure your theme.
- [Scaling](docs/scaling.md): free-plan limits and moving to the paid plan.
- [CLI](docs/cli.md): every `nilpress` command.
- [Security](docs/security.md): how a site is protected, and what is left to you.

## Packages

| Package | What it is |
| --- | --- |
| `@nilpress/core` | The runtime: content types, API, rendering, cache, auth |
| `@nilpress/admin` | The admin single-page app |
| `nilpress` | The command-line tool |
| `create-nilpress` | The site scaffolder (`npm create nilpress`) |
| `@nilpress/theme-starter` | The starter theme |
| `@nilpress/plugin-telegram` | Telegram notifications plugin |
| `@nilpress/plugin-indexnow` | IndexNow search-engine ping plugin |

## Repository layout

- `packages/`: core, admin, cli, create-nilpress.
- `plugins/`: the plugins (and their end-to-end tests).
- `themes/`: the starter theme.
- `examples/`: `starter` (the site `create-nilpress` copies) and `playground`.
- `scripts/`: release, documentation check, size budgets and packaging tooling.
- `docs/`: user documentation.

## Contributing

You need Node.js 22.16 or newer and pnpm 12.15.0 (the root `packageManager`).

```sh
pnpm install
pnpm test          # package tests and script tests
pnpm typecheck
pnpm lint
pnpm budgets       # bundle size and CPU budgets
pnpm docs:check    # documentation links and code blocks
```

Branches and pull requests target `develop`. Releases follow [RELEASING.md](RELEASING.md).

## Security

Report vulnerabilities privately, not in a public issue: see
[SECURITY.md](SECURITY.md) and [docs/security.md](docs/security.md#reporting).

## License

MIT
