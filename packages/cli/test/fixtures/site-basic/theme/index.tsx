import { defineTheme, type EntryView } from '@nilpress/core'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export const theme = defineTheme({
  layout: ({ ctx, children }) => (
    <html lang={ctx.locale}>
      <head>
        <meta charset="utf-8" />
        {ctx.head.render()}
        {ctx.seo()}
      </head>
      <body>
        <main>{children}</main>
      </body>
    </html>
  ),
  routes: {
    home: { path: '/', view: () => <h1>Example Co.</h1> },
    'services:list': {
      view: ({ data }) => (
        <ul>
          {(data.items as EntryView[]).map((s) => (
            <li>{str(s.fields.title)}</li>
          ))}
        </ul>
      ),
    },
    'services:item': {
      view: ({ data }) => <h1>{str((data.entry as EntryView).fields.title)}</h1>,
    },
  },
  notFound: () => <h1>Page not found</h1>,
})
