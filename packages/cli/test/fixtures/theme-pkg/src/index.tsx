import { defineTheme } from '@nilpress/core'

/** The logo only exists when the site adds `theme/assets/logo.svg`. */
function logo(asset: (path: string) => string): string {
  try {
    return asset('logo.svg')
  } catch {
    return ''
  }
}

export default defineTheme({
  name: 'fixture',
  layout: ({ ctx, children }) => (
    <html lang={ctx.locale}>
      <head>
        <meta charset="utf-8" />
        <link rel="stylesheet" href={ctx.asset('site.css')} />
      </head>
      <body>
        <main>{children}</main>
      </body>
    </html>
  ),
  routes: {
    home: {
      path: '/',
      view: ({ ctx }) => <h1 data-logo={logo(ctx.asset)}>Fixture theme</h1>,
    },
  },
  notFound: () => <h1>Page not found</h1>,
})
