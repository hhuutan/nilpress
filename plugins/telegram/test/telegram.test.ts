import type { DomainEvent, HookContext, ResolvedConfig } from '@nilpress/core'
import { describe, expect, it, vi } from 'vitest'
import { telegram } from '../src/index'

type Submitted = Extract<DomainEvent, { type: 'form.submitted' }>

const TOKEN = '123456:SECRET-token-value'

function setup(
  env: Record<string, unknown> = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '42' },
) {
  const logs: { msg: string; extra?: Record<string, unknown> | undefined }[] = []
  const forms = new Map([
    [
      'contact',
      {
        name: 'contact',
        label: { en: 'Contact', vi: 'Liên hệ' },
        fields: {
          name: { kind: 'text', label: 'Name' },
          message: { kind: 'textarea' },
          note: { kind: 'text', label: 'Note' },
        },
      },
    ],
    ['other', { name: 'other', label: 'Other', fields: {} }],
  ])
  const ctxFetch = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response('{"ok":true}', { status: 200 }),
  )
  const ctx = {
    env,
    config: {
      locales: { default: 'en', available: ['en', 'vi'] },
      forms,
    } as unknown as ResolvedConfig,
    request: { host: 'example.com', url: 'https://example.com/contact' },
    waitUntil: () => {},
    fetch: ctxFetch,
    log: (msg: string, extra?: Record<string, unknown>) => logs.push({ msg, extra }),
  } as unknown as HookContext
  return { ctx, logs, ctxFetch }
}

const event = (over: Partial<Submitted> = {}): Submitted => ({
  type: 'form.submitted',
  form: 'contact',
  id: 'sub1',
  data: { name: 'Ada', message: 'Hello', note: '' },
  meta: { path: '/contact', country: 'VN' },
  attachments: [],
  ...over,
})

const okFetch = () =>
  vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"ok":true}', { status: 200 }))
const hook = (p: ReturnType<typeof telegram>) => {
  const h = p.hooks?.['form.submitted']
  if (!h) throw new Error('no hook')
  return h
}
const bodyOf = (f: ReturnType<typeof okFetch>) => JSON.parse(String(f.mock.calls[0]?.[1]?.body))

describe('telegram plugin', () => {
  it('uses ctx.fetch by default', async () => {
    const { ctx, ctxFetch } = setup()
    await hook(telegram())(event(), ctx)
    expect(ctxFetch).toHaveBeenCalledTimes(1)
    expect(ctxFetch.mock.calls[0]?.[0]).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`)
  })

  it('posts one message to the bot URL', async () => {
    const f = okFetch()
    const { ctx } = setup()
    await hook(telegram({ fetch: f as unknown as typeof fetch }))(event(), ctx)
    expect(f).toHaveBeenCalledTimes(1)
    expect(f.mock.calls[0]?.[0]).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`)
    expect(f.mock.calls[0]?.[1]?.method).toBe('POST')
    expect(bodyOf(f)).toEqual({
      chat_id: '42',
      text: 'Contact\nName: Ada\nmessage: Hello\n/contact',
      disable_web_page_preview: true,
    })
  })

  it('uses the requested locale for the form label', async () => {
    const f = okFetch()
    const { ctx } = setup()
    await hook(telegram({ locale: 'vi', fetch: f as unknown as typeof fetch }))(event(), ctx)
    expect(bodyOf(f).text.startsWith('Liên hệ\n')).toBe(true)
  })

  it('skips forms not listed', async () => {
    const f = okFetch()
    const { ctx } = setup()
    await hook(telegram({ forms: ['other'], fetch: f as unknown as typeof fetch }))(event(), ctx)
    expect(f).not.toHaveBeenCalled()
  })

  it('warns once and sends nothing when the token is missing', async () => {
    const f = okFetch()
    const { ctx, logs } = setup({ TELEGRAM_CHAT_ID: '42' })
    await hook(telegram({ fetch: f as unknown as typeof fetch }))(event(), ctx)
    expect(f).not.toHaveBeenCalled()
    expect(logs).toHaveLength(1)
  })

  it('honours custom env names', async () => {
    const f = okFetch()
    const { ctx } = setup({ BOT: 'tok', CHAT: '7' })
    await hook(
      telegram({ tokenEnv: 'BOT', chatIdEnv: 'CHAT', fetch: f as unknown as typeof fetch }),
    )(event(), ctx)
    expect(f.mock.calls[0]?.[0]).toBe('https://api.telegram.org/bottok/sendMessage')
    expect(bodyOf(f).chat_id).toBe('7')
  })

  it('logs a fetch rejection without the token', async () => {
    const f = vi.fn(async () => {
      throw new Error(`failed https://api.telegram.org/bot${TOKEN}/sendMessage`)
    })
    const { ctx, logs } = setup()
    await hook(telegram({ fetch: f as unknown as typeof fetch }))(event(), ctx)
    expect(logs.length).toBeGreaterThan(0)
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
    expect(JSON.stringify(logs)).not.toContain('SECRET')
  })

  it('logs a non-ok response without the token', async () => {
    const f = vi.fn(async () => new Response('{"ok":false}', { status: 401 }))
    const { ctx, logs } = setup()
    await hook(telegram({ fetch: f as unknown as typeof fetch }))(event(), ctx)
    expect(logs).toHaveLength(1)
    expect(logs[0]?.msg).toContain('401')
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
  })

  it('aborts after 5 seconds', async () => {
    vi.useFakeTimers()
    try {
      const f = vi.fn(
        (_u: unknown, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          }),
      )
      const { ctx, logs } = setup()
      const p = hook(telegram({ fetch: f as unknown as typeof fetch }))(event(), ctx)
      await vi.advanceTimersByTimeAsync(5000)
      await p
      expect(logs).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps the text at 4096 characters', async () => {
    const f = okFetch()
    const { ctx } = setup()
    const data: Record<string, unknown> = {}
    for (let i = 0; i < 20; i++) data[`f${i}`] = 'x'.repeat(400)
    await hook(telegram({ fetch: f as unknown as typeof fetch }))(
      event({ data: { ...data, a: 'y'.repeat(6000) }, attachments: [{ field: 'p', count: 1 }] }),
      ctx,
    )
    const text: string = bodyOf(f).text
    expect(text.length).toBeLessThanOrEqual(4096)
    expect(text).toContain('…')
    expect(text.endsWith('\nAttachments: 1 file(s)\n/contact')).toBe(true)
  })

  it('does not split a surrogate pair at the value cut', async () => {
    const f = okFetch()
    const { ctx } = setup()
    await hook(telegram({ fetch: f as unknown as typeof fetch }))(
      event({ data: { message: `${'a'.repeat(499)}😀tail` } }),
      ctx,
    )
    const text: string = bodyOf(f).text
    expect(text).toContain(`message: ${'a'.repeat(499)}\n`)
    expect(/[\ud800-\udfff]/.test(text)).toBe(false)
  })

  it('truncates a value to 500 characters', async () => {
    const f = okFetch()
    const { ctx } = setup()
    await hook(telegram({ fetch: f as unknown as typeof fetch }))(
      event({ data: { message: 'z'.repeat(900) } }),
      ctx,
    )
    expect(bodyOf(f).text).toContain(`message: ${'z'.repeat(500)}\n`)
  })

  it('sends markup as-is', async () => {
    const f = okFetch()
    const { ctx } = setup()
    await hook(telegram({ fetch: f as unknown as typeof fetch }))(
      event({ data: { name: '<b>Ada</b>' } }),
      ctx,
    )
    expect(bodyOf(f).text).toContain('Name: <b>Ada</b>')
    expect(bodyOf(f).parse_mode).toBeUndefined()
  })

  it('reports the attachment count', async () => {
    const f = okFetch()
    const { ctx } = setup()
    await hook(telegram({ fetch: f as unknown as typeof fetch }))(
      event({ attachments: [{ field: 'photos', count: 2 }] }),
      ctx,
    )
    expect(bodyOf(f).text).toBe(
      'Contact\nName: Ada\nmessage: Hello\nAttachments: 2 file(s)\n/contact',
    )
  })
})
