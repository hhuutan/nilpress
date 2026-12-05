export const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

type Widget = {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string
      callback: (token: string) => void
      'error-callback'?: () => void
      'expired-callback'?: () => void
    },
  ) => string
  reset: (id?: string) => void
  remove: (id?: string) => void
}

declare global {
  interface Window {
    turnstile?: Widget
  }
}

/**
 * Adds Cloudflare's script once (a dynamic element, never inline) and resolves with the widget
 * API when it is ready.
 */
export function loadTurnstile(): Promise<Widget> {
  let script = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SRC}"]`)
  if (script === null) {
    script = document.createElement('script')
    script.src = TURNSTILE_SRC
    script.async = true
    document.head.append(script)
  }
  const ready = window.turnstile
  if (ready !== undefined) return Promise.resolve(ready)
  const el = script
  return new Promise((resolve, reject) => {
    el.addEventListener('load', () => {
      if (window.turnstile !== undefined) resolve(window.turnstile)
      else reject(new Error('Turnstile did not start'))
    })
    el.addEventListener('error', () => {
      // Drop the dead element so a later call adds a fresh one and can succeed.
      el.remove()
      reject(new Error('Turnstile failed to load'))
    })
  })
}
