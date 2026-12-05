import type { Hono } from 'hono'
import type { StartSession } from '../api/auth-routes'
import type { NilpressAppEnv } from '../app'
import { ConfigError } from '../content/resolve'

/** An extra sign-in method (OAuth, magic link, ...), mounted under `/api/v1/auth/<name>`. */
export interface AuthProvider {
  name: string
  routes(app: Hono<NilpressAppEnv>, ctx: { startSession: StartSession }): void
}

const NAME = /^[a-z][a-z0-9-]{0,30}$/
const RESERVED = new Set(['salt', 'login', 'logout', 'me', 'password', 'tokens', 'passkeys'])

/** Throws a `ConfigError` for an invalid, reserved or duplicate provider name. */
export function validateAuthProviders(providers: readonly AuthProvider[]): void {
  const seen = new Set<string>()
  for (const { name } of providers) {
    if (typeof name !== 'string' || !NAME.test(name)) {
      throw new ConfigError([`Auth provider name "${name}" must match ${NAME.source}`])
    }
    if (RESERVED.has(name)) {
      throw new ConfigError([`Auth provider name "${name}" collides with a built-in auth route`])
    }
    if (seen.has(name)) throw new ConfigError([`Duplicate auth provider "${name}"`])
    seen.add(name)
  }
}
