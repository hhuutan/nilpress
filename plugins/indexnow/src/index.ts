import { definePlugin, type HookContext, type Plugin } from '@nilpress/core'

export interface IndexNowOptions {
  /** Env var holding the key (default `INDEXNOW_KEY`). */
  keyEnv?: string
  /** IndexNow endpoint (default `https://api.indexnow.org/indexnow`). */
  endpoint?: string
  /** Replaces `ctx.fetch` (for tests). */
  fetch?: typeof fetch
}

const KEY_PATTERN = /^[A-Za-z0-9-]{8,128}$/
const MAX_URLS = 10_000
const TIMEOUT_MS = 5000

/** Ping IndexNow when a publish adds, updates or removes public URLs, and serve the key file. */
export function indexNow(opts: IndexNowOptions = {}): Plugin {
  const keyEnv = opts.keyEnv ?? 'INDEXNOW_KEY'
  const endpoint = opts.endpoint ?? 'https://api.indexnow.org/indexnow'
  // Warn once per isolate (per plugin instance), not on every call.
  let warned = false

  /** The configured key, or `undefined` (with one warning) when it is missing or invalid. */
  function keyFrom(env: Record<string, unknown>, log: (msg: string) => void): string | undefined {
    const key = env[keyEnv]
    if (typeof key === 'string' && KEY_PATTERN.test(key)) return key
    if (!warned) {
      warned = true
      log(`${keyEnv} is missing or invalid (8-128 letters, digits or dashes); IndexNow is inactive`)
    }
    return undefined
  }

  async function post(
    body: { host: string; key: string; keyLocation: string; urlList: string[] },
    ctx: HookContext,
  ): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const res = await (opts.fetch ?? ctx.fetch)(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (!res.ok) ctx.log(`IndexNow answered ${res.status}`)
    } catch (err) {
      const aborted = controller.signal.aborted
      ctx.log(
        `IndexNow request failed: ${aborted ? 'timed out' : err instanceof Error ? err.name : 'error'}`,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  return definePlugin({
    name: 'indexnow',
    hooks: {
      'site.pathsChanged': async (e, ctx: HookContext) => {
        if (!ctx.config.site.indexable) return
        const origin = ctx.config.site.origin
        if (ctx.request.host !== new URL(origin).hostname) return
        const urls = [...new Set([...e.added, ...e.updated, ...e.removed])]
        if (urls.length === 0) return
        const key = keyFrom(ctx.env, ctx.log)
        if (key === undefined) return
        const host = new URL(origin).hostname
        for (let i = 0; i < urls.length; i += MAX_URLS) {
          await post(
            {
              host,
              key,
              keyLocation: `${origin}/${key}.txt`,
              urlList: urls.slice(i, i + MAX_URLS),
            },
            ctx,
          )
        }
      },
    },
    publicRoutes: [
      {
        path: '/:file{[A-Za-z0-9-]{8,128}\\.txt}',
        handler: (c, next) => {
          const key = keyFrom(c.env as Record<string, unknown>, console.warn)
          if (key === undefined || c.req.param('file') !== `${key}.txt`) return next()
          return c.text(key)
        },
      },
    ],
  })
}
