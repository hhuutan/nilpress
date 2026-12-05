import { UsageError } from './errors.ts'

const PLACEHOLDER_DOMAINS = ['example.com', 'example.net', 'example.org']
const PLACEHOLDER_SUFFIXES = ['.example', '.test', '.invalid']
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

/** True for the reserved example/test hosts a scaffolded `site.url` points at. */
export function isPlaceholderHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  return (
    PLACEHOLDER_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`)) ||
    PLACEHOLDER_SUFFIXES.some((s) => h.endsWith(s))
  )
}

/**
 * The origin of `--url` (`from: 'flag'`) or `site.url` (`from: 'config'`), for a command that
 * sends the API token. Throws a usage error when it is not an http(s) URL, when `site.url` is
 * still a placeholder, or when the token would travel over plain http to a non-local host.
 */
export function sendableOrigin(url: string, from: 'config' | 'flag'): string {
  let u: URL | undefined
  try {
    u = new URL(url)
  } catch {}
  if (u === undefined || (u.protocol !== 'https:' && u.protocol !== 'http:')) {
    throw new UsageError(
      `${from === 'config' ? 'site.url' : '--url'} must be a site origin such as https://www.example.com; got ${url}.`,
    )
  }
  if (from === 'config' && isPlaceholderHost(u.hostname)) {
    throw new UsageError(
      `site.url is still a placeholder (${u.hostname}): pass --url with the site's real origin, or set site.url in nilpress.config.ts.`,
    )
  }
  if (u.protocol === 'http:' && !LOCAL_HOSTS.includes(u.hostname)) {
    throw new UsageError(
      `${url} is not https: the token would travel unencrypted. Use https, or http://localhost for a local site.`,
    )
  }
  return u.origin
}
