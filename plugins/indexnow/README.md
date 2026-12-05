# @nilpress/plugin-indexnow

[Nilpress](https://github.com/hhuutan/nilpress) is an open-source CMS that runs on Cloudflare Workers, D1 and R2, on the free plan.

Tells [IndexNow](https://www.indexnow.org/) (Bing, Yandex and other search engines) about the URLs a publish adds, updates or removes, and serves the key file IndexNow uses to verify the site. Opt-in: nothing happens until you add the plugin and set a key.

## Setup

1. Make up a key of 8 to 128 letters, digits or dashes (for example a UUID) and store it as a secret:

   ```sh
   wrangler secret put INDEXNOW_KEY
   ```

2. Add the plugin to your config:

   ```ts
   import { indexNow } from '@nilpress/plugin-indexnow'

   export default defineConfig({
     // ...
     plugins: [indexNow()],
   })
   ```

## What it does

- On every publish, unpublish or delete that changes public URLs, it POSTs the changed URLs (added, updated and removed, deduplicated, at most 10,000 per request) to the endpoint. It runs after the response, inside `waitUntil`, with a 5-second timeout. Failures are logged and never affect the request.
- It only pings for requests on the host of `site.url`, so previews on `*.workers.dev` do not notify search engines.
- It serves `GET /<key>.txt` as `text/plain` with the key as the body. Any other `/<name>.txt` falls through to the site.
- If `INDEXNOW_KEY` is missing or does not match `^[A-Za-z0-9-]{8,128}$`, the plugin logs one warning per isolate and stays inactive: it sends nothing and the key route falls through.

## Options

| Option     | Default                                | Meaning                            |
| ---------- | -------------------------------------- | ---------------------------------- |
| `keyEnv`   | `INDEXNOW_KEY`                         | Env var that holds the key.        |
| `endpoint` | `https://api.indexnow.org/indexnow`    | IndexNow endpoint to POST to.      |
| `fetch`    | global `fetch`                         | Replacement `fetch`, for tests.    |

The plugin sends no pings while `site.indexable` is `false` (a staging site).

## Documentation

- [Plugins](https://github.com/hhuutan/nilpress/blob/main/docs/plugins.md): `definePlugin`, hooks and their timing guarantees.
- [Deployment](https://github.com/hhuutan/nilpress/blob/main/docs/deployment.md): secrets and the production setup.
