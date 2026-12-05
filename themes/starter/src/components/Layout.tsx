import type { RenderContext } from '@nilpress/core'
import { raw } from 'hono/html'
import { groupOf, mediaOf, str } from '../util'
import { contactOf } from './contact'

const BEACON_TOKEN = /^[A-Za-z0-9_-]{1,64}$/

/** The Cloudflare Web Analytics beacon, only when the site settings hold a token. */
function Beacon({ ctx }: { ctx: RenderContext }) {
  const token = str(ctx.site?.fields.analytics_token).trim()
  if (!BEACON_TOKEN.test(token)) return null
  // The token matches a strict pattern, so it is safe inside the attribute.
  return raw(
    `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='${JSON.stringify({ token })}'></script>`,
  )
}

function LanguageSwitch({ ctx }: { ctx: RenderContext }) {
  const others = Object.entries(ctx.alternates).filter(([locale]) => locale !== ctx.locale)
  if (others.length === 0) return null
  return (
    <ul class="lang" aria-label={ctx.t('language')}>
      {others.map(([locale, path]) => (
        <li>
          <a href={path} hreflang={locale} lang={locale}>
            {locale.toUpperCase()}
          </a>
        </li>
      ))}
    </ul>
  )
}

function Header({ ctx }: { ctx: RenderContext }) {
  const name = str(ctx.site?.fields.name) || ctx.config.site.name
  const logo = mediaOf(ctx.options.logo)
  const search = ctx.routes.find((r) => r.kind === 'search')
  return (
    <header class="site-header">
      <div class="wrap bar">
        <a class="brand" href={ctx.url('home')}>
          {logo !== null ? ctx.img(logo, { sizes: '160px', alt: '' }) : null}
          <span>{name}</span>
        </a>
        <nav aria-label={ctx.t('nav_label')}>
          <ul>
            <li>
              <a href={ctx.url('projects:list')}>{ctx.t('nav_projects')}</a>
            </li>
            <li>
              <a href={ctx.url('services')}>{ctx.t('nav_services')}</a>
            </li>
            {search !== undefined ? (
              <li>
                <a href={ctx.url(search.key)}>{ctx.t('nav_search')}</a>
              </li>
            ) : null}
            <li>
              <a class="cta" href={ctx.url('quote')}>
                {ctx.t('nav_quote')}
              </a>
            </li>
          </ul>
        </nav>
        <LanguageSwitch ctx={ctx} />
      </div>
    </header>
  )
}

function Footer({ ctx }: { ctx: RenderContext }) {
  const name = str(ctx.site?.fields.name) || ctx.config.site.name
  // Phone, email and address come from the site settings (core loads them on every page, so
  // the footer never depends on a route's `load`); hours and service area are the localized
  // extras of `contact-info`, present only on routes that call `loadContact`.
  const org = groupOf(ctx.site?.fields.org)
  const extras = contactOf(ctx)?.fields ?? {}
  const phone = str(org.phone)
  const email = str(org.email)
  const address = [str(org.street), str(org.locality)].filter((part) => part !== '').join(', ')
  const hours = str(extras.hours)
  const area = str(extras.service_area)
  const tel = phone.replace(/[^\d+]/g, '')
  return (
    <footer class="site-footer">
      <div class="wrap">
        <p class="foot-name">{name}</p>
        {phone || email || address || hours || area ? (
          <dl class="contact" aria-label={ctx.t('contact')}>
            {phone ? (
              <>
                <dt>{ctx.t('phone')}</dt>
                <dd>
                  <a href={`tel:${tel}`}>{phone}</a>
                </dd>
              </>
            ) : null}
            {email ? (
              <>
                <dt>{ctx.t('email')}</dt>
                <dd>
                  <a href={`mailto:${email}`}>{email}</a>
                </dd>
              </>
            ) : null}
            {address ? (
              <>
                <dt>{ctx.t('address')}</dt>
                <dd>{address}</dd>
              </>
            ) : null}
            {hours ? (
              <>
                <dt>{ctx.t('hours')}</dt>
                <dd>{hours}</dd>
              </>
            ) : null}
            {area ? (
              <>
                <dt>{ctx.t('service_area')}</dt>
                <dd>{area}</dd>
              </>
            ) : null}
          </dl>
        ) : null}
        <p class="small">
          © {new Date().getUTCFullYear()} {name} · {ctx.t('rights')}
        </p>
      </div>
    </footer>
  )
}

/** The page shell: head (SEO, JSON-LD, theme CSS), header, footer and the analytics beacon. */
export function Layout({ ctx, children }: { ctx: RenderContext; children: unknown }) {
  const name = str(ctx.site?.fields.name) || ctx.config.site.name
  const layout = str(ctx.options.layout) === 'narrow' ? 'narrow' : 'wide'
  return (
    <html lang={ctx.locale}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        {ctx.head.render()}
        {ctx.seo()}
        <link rel="icon" href="/favicon.ico" sizes="32x32" />
        <link rel="alternate" type="application/atom+xml" href="/feed.xml" title={name} />
        <link rel="stylesheet" href={ctx.asset('site.css')} />
        {ctx.cssVars({ accent: str(ctx.options.accent) })}
        {ctx.jsonLd.website(ctx)}
        {ctx.jsonLd.organization(ctx)}
      </head>
      <body data-layout={layout}>
        <a class="skip" href="#content">
          {ctx.t('skip')}
        </a>
        <Header ctx={ctx} />
        <main id="content" class="wrap">
          {children as never}
        </main>
        <Footer ctx={ctx} />
        <Beacon ctx={ctx} />
      </body>
    </html>
  )
}
