# @nilpress/plugin-telegram

[Nilpress](https://github.com/hhuutan/nilpress) is an open-source CMS that runs on Cloudflare Workers, D1 and R2, on the free plan.

Sends a Telegram message when a public form is submitted.

## Setup

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Find the chat id of the person or group that should get the messages.
3. Store both as secrets:

   ```sh
   wrangler secret put TELEGRAM_BOT_TOKEN
   wrangler secret put TELEGRAM_CHAT_ID
   ```

4. Add the plugin to your config:

   ```ts
   import { telegram } from '@nilpress/plugin-telegram'

   export default defineConfig({
     // ...
     plugins: [telegram({ forms: ['contact'] })],
   })
   ```

If either secret is missing, the plugin logs one warning per submission and sends nothing.

## Options

| Option      | Default                | Meaning                                              |
| ----------- | ---------------------- | ---------------------------------------------------- |
| `forms`     | all forms              | Names of the forms to notify about.                  |
| `chatIdEnv` | `TELEGRAM_CHAT_ID`     | Name of the env var holding the chat id.             |
| `tokenEnv`  | `TELEGRAM_BOT_TOKEN`   | Name of the env var holding the bot token.           |
| `locale`    | site default locale    | Locale used for the form and field labels.           |

## Message

Plain text (no parse mode): the form label, one `label: value` line per non-empty field
(values cut at 500 characters), `Attachments: <n> file(s)` when files were sent (the files
themselves are never forwarded), then the page path. The message is capped at 4096 characters.
Requests time out after 5 seconds; failures are logged without the bot URL, which contains the token.

## Documentation

- [Plugins](https://github.com/hhuutan/nilpress/blob/main/docs/plugins.md): `definePlugin`, hooks and their timing guarantees.
- [Deployment](https://github.com/hhuutan/nilpress/blob/main/docs/deployment.md): secrets and the production setup.
