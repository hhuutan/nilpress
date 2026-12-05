export interface SiteConfigInput {
  url: string
  name: string
  trailingSlash?: 'never' | 'always'
  /**
   * `false` keeps the whole site out of search engines, for a staging or preview deployment:
   * `/robots.txt` disallows everything and every response carries `X-Robots-Tag: noindex`.
   * Default `true`.
   */
  indexable?: boolean
}

export interface CacheConfigInput {
  maxAgeSeconds?: number
}

export interface SiteConfig {
  url: string
  name: string
  host: string
  origin: string
  trailingSlash: 'never' | 'always'
  indexable: boolean
}

export interface CacheConfig {
  maxAgeSeconds: number
}

const DEFAULT_MAX_AGE = 86400

export function resolveSiteConfig(
  site: SiteConfigInput,
  cache?: CacheConfigInput,
): { site: SiteConfig; cache: CacheConfig; problems: string[] } {
  const problems: string[] = []
  let host = ''
  let origin = ''
  try {
    const u = new URL(site.url)
    if (u.protocol !== 'https:') problems.push('site.url must use https')
    else if (/^https:\/\/[^/?#]*:\d+(?:[/?#]|$)/i.test(site.url)) {
      // `new URL` drops a default port (:443), so the text is checked too.
      problems.push('site.url must not contain a port')
    } else if (u.pathname !== '/' || u.search !== '' || u.hash !== '') {
      problems.push('site.url must not contain a path, query or hash')
    } else {
      host = u.host
      origin = u.origin
    }
  } catch {
    problems.push('site.url must be an absolute https URL')
  }

  const trailingSlash = site.trailingSlash ?? 'never'
  if (trailingSlash !== 'never' && trailingSlash !== 'always') {
    problems.push('site.trailingSlash must be "never" or "always"')
  }

  const indexable = site.indexable === undefined ? true : site.indexable
  if (typeof indexable !== 'boolean') problems.push('site.indexable must be true or false')

  const maxAgeSeconds = cache?.maxAgeSeconds ?? DEFAULT_MAX_AGE
  if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 60 || maxAgeSeconds > 31536000) {
    problems.push('cache.maxAgeSeconds must be an integer between 60 and 31536000')
  }

  return {
    site: { url: site.url, name: site.name, host, origin, trailingSlash, indexable },
    cache: { maxAgeSeconds },
    problems,
  }
}
