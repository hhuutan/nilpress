import { definePlugin, type HookContext, type Plugin } from '@nilpress/core'

export interface TelegramOptions {
  /** Forms to notify about (default: all). */
  forms?: string[]
  /** Env var holding the chat id (default `TELEGRAM_CHAT_ID`). */
  chatIdEnv?: string
  /** Env var holding the bot token (default `TELEGRAM_BOT_TOKEN`). */
  tokenEnv?: string
  /** Locale for the labels (default: the site's default locale). */
  locale?: string
  /** Replaces `ctx.fetch` (for tests). */
  fetch?: typeof fetch
}

const MAX_TEXT = 4096
const MAX_VALUE = 500
const MAX_PATH = 300

/** Cut to at most `max` UTF-16 units without splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const code = text.charCodeAt(max - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
}
const TIMEOUT_MS = 5000

function pick(
  label: string | Record<string, string> | undefined,
  locale: string,
): string | undefined {
  if (label === undefined) return undefined
  if (typeof label === 'string') return label
  return label[locale] ?? Object.values(label)[0]
}

function show(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** Send a Telegram message when a public form is submitted. */
export function telegram(opts: TelegramOptions = {}): Plugin {
  const chatIdEnv = opts.chatIdEnv ?? 'TELEGRAM_CHAT_ID'
  const tokenEnv = opts.tokenEnv ?? 'TELEGRAM_BOT_TOKEN'

  return definePlugin({
    name: 'telegram',
    hooks: {
      'form.submitted': async (e, ctx: HookContext) => {
        if (opts.forms && !opts.forms.includes(e.form)) return
        const token = ctx.env[tokenEnv]
        const chatId = ctx.env[chatIdEnv]
        if (typeof token !== 'string' || !token || typeof chatId !== 'string' || !chatId) {
          ctx.log(`${tokenEnv} or ${chatIdEnv} is not set; no message sent`)
          return
        }

        const locale = opts.locale ?? ctx.config.locales.default
        const form = ctx.config.forms.get(e.form)
        const lines = [pick(form?.label, locale) ?? e.form]
        for (const [name, value] of Object.entries(e.data)) {
          const text = show(value)
          if (text === '') continue
          const label = pick(form?.fields[name]?.label, locale) ?? name
          lines.push(`${label}: ${cut(text, MAX_VALUE)}`)
        }
        const files = e.attachments.reduce((n, a) => n + a.count, 0)
        const footer: string[] = []
        if (files > 0) footer.push(`Attachments: ${files} file(s)`)
        if (e.meta.path) footer.push(cut(e.meta.path, MAX_PATH))
        const tail = footer.map((l) => `\n${l}`).join('')
        let head = lines.join('\n')
        if (head.length + tail.length > MAX_TEXT) head = `${cut(head, MAX_TEXT - tail.length - 1)}…`
        const text = head + tail

        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
        try {
          // The URL carries the token: it is never logged.
          const res = await (opts.fetch ?? ctx.fetch)(
            `https://api.telegram.org/bot${token}/sendMessage`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                chat_id: chatId,
                text,
                disable_web_page_preview: true,
              }),
              signal: controller.signal,
            },
          )
          if (!res.ok) ctx.log(`Telegram answered ${res.status}`)
        } catch (err) {
          const aborted = controller.signal.aborted
          ctx.log(
            `Telegram request failed: ${aborted ? 'timed out' : err instanceof Error ? err.name : 'error'}`,
          )
        } finally {
          clearTimeout(timer)
        }
      },
    },
  })
}
