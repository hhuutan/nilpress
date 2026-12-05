# @nilpress/theme-starter

[Nilpress](https://github.com/hhuutan/nilpress) is an open-source CMS that runs on Cloudflare Workers, D1 and R2, on the free plan.

The default theme of a Nilpress site, made for a small business: a home page with featured
projects, a paginated project list, project pages with a gallery and related projects, a services
page, a quote form with photo upload, search, 404 and 410 pages and an Atom feed. It is mobile
first, uses system fonts only, follows the visitor's light or dark setting and loads one small
stylesheet.

It expects the content model of the starter site (`examples/starter`): collections `projects` and
`categories`, the singleton `contact-info`, the form `quote-request` and the routes the theme
declares. Pages are available in English and Vietnamese.

## Use it

```ts
// nilpress.config.ts
import theme from '@nilpress/theme-starter'
import { defineConfig } from '@nilpress/core'

export default defineConfig({ theme /* … */ })
```

## Footer contact details

Phone, email and address come from the Organization group of the site settings, which core loads
on every page, so they show everywhere. The localized extras (opening hours, service area) come
from the `contact-info` singleton; a route that wants them in the footer calls `loadContact(q, ctx)`
from its `load` (all the theme's routes except the status pages do).

## Options

Editors change these in the admin (Theme options):

| Option | Kind | Default |
|---|---|---|
| `accent` | colour | `#1f4fd8` |
| `logo` | image | none |
| `tagline` | text, per language | built-in line |
| `layout` | `wide` or `narrow` | `wide` |
| `show_hero` | yes/no | yes |

All other text lives in `src/strings.ts` (`en`, `vi`).

## Make it yours

- Small changes: run `extendTheme(theme, { … })` in your config to change options, strings or a
  route without copying the theme.
- Full control: `npx nilpress theme eject` copies `src/` into `theme/` in your site and points your
  config at it. Assets are copied too, so `ctx.asset('site.css')` keeps working.

The package ships `dist/` (what sites import), `src/` (for eject) and `assets/` (`site.css`,
`forms.js`).

## Documentation

- [Themes](https://github.com/hhuutan/nilpress/blob/main/docs/themes.md): routes, the loader, assets, options, `extendTheme` and `theme eject`.
- [Content types](https://github.com/hhuutan/nilpress/blob/main/docs/content-types.md): the content model this theme expects.
