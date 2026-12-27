# nilpress

[Nilpress](https://github.com/hhuutan/nilpress) is an open-source CMS that runs on Cloudflare Workers, D1 and R2, on the free plan.

The command line of Nilpress: `dev`, `build`, `migrate generate`, `migrate apply`, `deploy`,
`doctor`, `user create`, `user set-password`, `backup`, `restore`, `reindex`, `paths reconcile`,
`counters recount`, `cache purge`, `theme eject` and `bench`.

```sh
npx nilpress --help
```

Peer dependencies: `wrangler` and `@nilpress/core`. Needs Node.js 22.12 or newer.

## Quick start

```sh
npm create nilpress@latest my-site
cd my-site
npx nilpress migrate apply --local
npx nilpress user create --email you@example.com --role owner --local   # the password is prompted
npx nilpress dev
```

Open http://localhost:8787 for the site and http://localhost:8787/admin/ for the admin. This runs
locally, before any Cloudflare resource exists.

## Documentation

- [CLI reference](https://github.com/hhuutan/nilpress/blob/main/docs/cli.md): every command and flag, migrations and `renames.json`.
- [Getting started](https://github.com/hhuutan/nilpress/blob/main/docs/getting-started.md).
- [Deployment](https://github.com/hhuutan/nilpress/blob/main/docs/deployment.md), including backups and restore.
