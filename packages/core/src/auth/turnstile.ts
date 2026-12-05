const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

/**
 * Checks a Cloudflare Turnstile token with the siteverify API. Any failure, network errors
 * and non-2xx responses included, counts as not verified.
 */
export async function verifyTurnstile(
  secret: string,
  token: string,
  ip: string | null,
): Promise<boolean> {
  const form = new FormData()
  form.append('secret', secret)
  form.append('response', token)
  if (ip !== null) form.append('remoteip', ip)
  try {
    const res = await fetch(SITEVERIFY, { method: 'POST', body: form })
    if (!res.ok) return false
    const data = (await res.json()) as { success?: unknown }
    return data.success === true
  } catch {
    return false
  }
}
