# create-nilpress

[Nilpress](https://github.com/hhuutan/nilpress) is an open-source CMS that runs on Cloudflare Workers, D1 and R2, on the free plan.

Creates a Nilpress site from the starter: a small-business site with a theme, a content model, a
quote form and two plugins, ready to run locally.

```sh
npm create nilpress@next my-site
# or: pnpm create nilpress@next my-site
```

During the beta, `@latest` is still the 0.0.0 placeholder, so the command asks for `@next`; `@latest` applies once a final release exists.

Options: `--name`, `--url`, `--locale`, `--locales`, `--theme`, `--eject-theme`, `--yes`,
`--no-install`, `--no-git`. Run it with `--help`. Needs Node.js 22.12 or newer.

## Quick start

```sh
npm create nilpress@next my-site
cd my-site
npx nilpress migrate apply --local
npx nilpress user create --email you@example.com --role owner --local   # the password is prompted
npx nilpress dev
```

Open http://localhost:8787 for the site and http://localhost:8787/admin/ for the admin. This runs
locally, before any Cloudflare resource exists.

With pnpm, a newly published version is not installed for 24 hours (`minimumReleaseAge`):
within a day of a release, use npm.

## Documentation

- [Getting started](https://github.com/hhuutan/nilpress/blob/main/docs/getting-started.md): scaffold, run locally, create the owner.
- [Deployment](https://github.com/hhuutan/nilpress/blob/main/docs/deployment.md): create the Cloudflare resources and deploy.
- [Configuration](https://github.com/hhuutan/nilpress/blob/main/docs/configuration.md).
