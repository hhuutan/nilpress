import { b64urlEncode } from '../../src/auth/encoding'
import type { Credential } from '../../src/auth/password'

/** The salt the tests store passwords with: 16 bytes, in base64url. */
export const TEST_SALT = 'bmlscHJlc3MtdGVzdC0xNg'

/**
 * A stand-in for `deriveClientKey`: SHA-256 over the salt and the NFKC password, in base64url
 * (32 bytes, the shape of a real key). The server never checks how a key was derived, and this
 * keeps `crypto.subtle.deriveBits` out of the tests that count its calls.
 */
export async function testKey(password: string, salt: string = TEST_SALT): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${salt}\0${password.normalize('NFKC')}`),
  )
  return b64urlEncode(new Uint8Array(digest))
}

/** The credential a client sends for `password`: the salt and `testKey` of it. */
export async function testCredential(
  password: string,
  salt: string = TEST_SALT,
): Promise<Credential> {
  return { salt, key: await testKey(password, salt) }
}

type Requester = {
  request: (input: string, init: RequestInit, env: never) => Response | Promise<Response>
}

/**
 * Signs in as the admin does: `POST /api/v1/auth/salt`, then `POST /api/v1/auth/login` with
 * the key derived from that salt (`testKey`) and `extra` (such as `turnstileToken`). Returns
 * the login response.
 */
export async function signIn(
  app: Requester,
  env: unknown,
  { email, password }: { email: string; password: string },
  {
    site = 'https://example.test',
    headers = {},
    extra = {},
  }: { site?: string; headers?: Record<string, string>; extra?: Record<string, unknown> } = {},
): Promise<Response> {
  const post = (path: string, body: unknown) =>
    app.request(
      `${site}/api/v1/auth/${path}`,
      {
        method: 'POST',
        headers: { origin: site, 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      },
      env as never,
    )
  const saltRes = await post('salt', { email })
  if (saltRes.status !== 200) throw new Error(`POST /auth/salt answered ${saltRes.status}`)
  const { salt } = (await saltRes.json()) as { salt: string }
  return post('login', { email, key: await testKey(password, salt), ...extra })
}
