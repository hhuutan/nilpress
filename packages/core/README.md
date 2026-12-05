# @nilpress/core

[Nilpress](https://github.com/hhuutan/nilpress) is an open-source CMS that runs on Cloudflare Workers, D1 and R2, on the free plan.

The runtime of a Nilpress site: the Hono router, collections and fields, D1 access, authentication
and roles, the edge cache, search, public forms, the theme engine and the plugin host. Sites use
it through `nilpress.config.ts` (`defineConfig`, `defineCollection`, `defineTheme`,
`definePlugin`, …) and the `nilpress` CLI builds the Worker from it.

Needs Node.js 22.12 or newer for the tooling around it; the runtime is a Cloudflare Worker.

## Documentation

- [Configuration](https://github.com/hhuutan/nilpress/blob/main/docs/configuration.md): every `defineConfig` option.
- [Content types](https://github.com/hhuutan/nilpress/blob/main/docs/content-types.md): fields, localization, drafts, relations, forms.
- [Themes](https://github.com/hhuutan/nilpress/blob/main/docs/themes.md) and [plugins](https://github.com/hhuutan/nilpress/blob/main/docs/plugins.md).
- [Getting started](https://github.com/hhuutan/nilpress/blob/main/docs/getting-started.md) and [deployment](https://github.com/hhuutan/nilpress/blob/main/docs/deployment.md).
