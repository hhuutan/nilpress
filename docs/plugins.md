# Plugins

A plugin adds permissions, content types, forms, tables, API routes and hooks to a site. Plugins
are npm packages composed into the Worker at build time, and they are **trusted code**: a
plugin sees every binding and secret of the site (see [security.md](security.md#plugins-are-trusted-code)).
There are no runtime plugins in v1.

## `definePlugin`

```ts
import { definePlugin, HookRejection } from '@nilpress/core'

export function noShouting() {
  return definePlugin({
    name: 'no-shouting',
    hooks: {
      'entry.beforeSave': async (event) => {
        const title = event.input.data?.title
        if (typeof title === 'string' && title === title.toUpperCase() && title.length > 8) {
          throw new HookRejection('Titles must not be all capitals')
        }
      },
    },
  })
}
```

Use it from the config as `plugins: [noShouting()]`. A plugin definition has these members, all
optional except `name`:

| Member | Meaning |
|---|---|
| `name` | `^[a-z][a-z0-9-]{0,30}$`. Prefixes the plugin's permissions, tables and API routes. |
| `permissions` | Extra permissions, each starting with `<name>.`. A plugin may not declare a two-segment permission ending in `read`, `create`, `update`, `delete` or `publish`, which the built-in roles would grant implicitly. |
| `collections`, `singletons` | Content types, merged with the site's. |
| `forms` | Public forms. Form names share one namespace with the site's. |
| `tables` | Plugin tables and indexes, named `p_<name with - as _>_<suffix>`. `nilpress migrate generate` creates them. |
| `hooks` | See below. |
| `routes(app)` | Mounted at `/api/v1/plugins/<name>`, behind the CSRF guard. |
| `publicRoutes` | `{ path, handler }` entries: exact `GET` paths at the site root. A handler may call `next()` to fall through to the site. |
| `adminPages` | Accepted by the type but **not rendered in v1**: nothing registers them in the admin. |

Public routes cannot start with `/api`, `/admin`, `/media` or `/forms`. Plugin routes sit behind
the CSRF guard, so in v1 they cannot receive third-party webhooks.

## Hooks

```ts
import { definePlugin } from '@nilpress/core'

export const notify = definePlugin({
  name: 'notify',
  hooks: {
    'entry.afterPublish': async (event, ctx) => {
      ctx.log('published', { collection: event.collection, id: event.id })
    },
    'form.submitted': async (event, ctx) => {
      await ctx.fetch('https://hooks.example.com/leads', { method: 'POST', body: JSON.stringify(event.data) })
    },
  },
})
```

Hooks get `(event, ctx)`. The context has `env` (every binding and secret), `config`, the
`request` host and URL, `fetch`, `waitUntil` and `log` (a line prefixed with the plugin name; keys named
`password`, `token`, `secret`, `authorization` or `cookie` are dropped from the extra data).

### Timing guarantees

- **`entry.beforeSave`** runs inside the save, awaited, in plugin order, each on the previous
  result. Return a changed input to alter the save, return nothing to keep it, or throw
  `HookRejection(message, details?)` to refuse it: the API answers 422 `validation_failed`.
  It runs before the write, so keep it fast. Any other error also stops the save.
- **Every other hook** runs after the write has committed, the path index is synced and the
  cache purge has been issued, never inside the request on the free platform.
  - On `platform: 'free'` (the default) the event is queued in `np_deliveries` and the one-minute
    cron delivers it: a hook runs within about a minute of the request, and later under a
    backlog (a tick delivers at most `limits.deliveriesPerTick` events). A hook that throws is
    retried on the next ticks, up to 5 attempts in all, then dropped with a logged error; a
    retry runs every hook of that event again, so hooks must be safe to run twice.
  - On `platform: 'paid'` hooks still run right after the response is sent. The events of one
    request are delivered together, concurrently. A failing hook is not retried, and nothing
    is guaranteed if the Worker is stopped, so hooks must be safe to miss.
  - Either way a call has a 10-second timeout, and its error or timeout is logged and never
    fails the request or affects another plugin.
- Each hook gets its own copy of the event, as plain JSON.
- Use `ctx.fetch` for outbound requests, not the global `fetch`. It counts per invocation (one request, or one cron
  tick, shared by all its hooks), and the 41st call rejects with `Nilpress: more than 40 outbound requests in one invocation
  (Workers Free allows 50)`. Keep calls few and short.

### Events

| Event | When |
|---|---|
| `entry.beforeSave` | Before a save is validated (awaited). |
| `entry.afterSave`, `entry.reviewRequested`, `entry.afterPublish`, `entry.afterUnpublish`, `entry.afterDelete` | After a content write (`collection`, `id`, `locales`, `actor`). |
| `media.uploaded`, `media.updated`, `media.deleted` | After media changes. |
| `form.submitted` | A public form post was stored (`form`, `id`, `data`, `meta`, `attachments`). |
| `form.updated`, `form.deleted` | An editor changed or removed a submission. |
| `auth.login`, `auth.logout` | Sign-in and sign-out. |
| `user.changed`, `role.changed`, `token.changed`, `redirect.changed` | Admin changes. |
| `site.pathsChanged` | URLs were added, updated or removed by a publish (absolute URLs). |

`actor` is a user id, or `null` for the system.

### A plugin table

```ts
import { definePlugin, type TableSpec } from '@nilpress/core'

const tables: TableSpec[] = [
  {
    name: 'p_visits_hits',
    kind: 'table',
    columns: [
      { name: 'path', type: 'TEXT', notNull: true },
      { name: 'n', type: 'INTEGER', notNull: true },
    ],
    primaryKey: ['path'],
    indexes: [],
  },
]

export const visits = definePlugin({ name: 'visits', tables })
```

Run `nilpress migrate generate` after adding a plugin with tables, and apply the migration.

## First-party plugins

| Plugin | What it does |
|---|---|
| [`@nilpress/plugin-telegram`](../plugins/telegram/README.md) | Sends a Telegram message for each form submission. Needs `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. |
| [`@nilpress/plugin-indexnow`](../plugins/indexnow/README.md) | Pings IndexNow (Bing, Yandex and others) about published, updated and removed URLs and serves the key file. Needs `INDEXNOW_KEY`. |

Both are in the starter and stay inactive, logging a warning, until their secrets are set (Telegram once per submission, IndexNow once per isolate). Set
secrets with `wrangler secret put` in production and in `.dev.vars` locally. IndexNow compares
the site hostname with the request host and only pings for the production host, so a site URL
with a port, or a preview on `workers.dev`, never notifies search engines.

```ts
import { defineConfig } from '@nilpress/core'
import { indexNow } from '@nilpress/plugin-indexnow'
import { telegram } from '@nilpress/plugin-telegram'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  plugins: [telegram({ forms: ['quote-request'] }), indexNow()],
})
```
