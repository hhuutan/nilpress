# Starter site

A complete small-business site on Nilpress, in English and Vietnamese. `create-nilpress` copies it
as the template for new sites, CI runs the admin smoke test against it, and the size and CPU
budgets are measured on it.

## What is in it

- `nilpress.config.ts`: the content model and the plugins.
  - Collections `projects` (drafts, cover, gallery, category, featured flag, related projects,
    SEO fields) and `categories`.
  - The built-in `site` singleton holds the site name, description, organization details
    (phone, email, street address: shown in the footer and in the LocalBusiness data) and the
    Cloudflare Web Analytics token. The singleton `contact-info` holds only what it lacks:
    localized opening hours and service area, also shown in the footer.
  - Form `quote-request` (name, phone, service, message, up to 3 photos) with Turnstile and a
    redirect to the thank-you page.
  - Plugins `telegram` (message on each quote request) and `indexnow`: both stay inactive until
    their keys are set.
- `@nilpress/theme-starter`: the theme (see its README). Run `npx nilpress theme eject` to copy
  it into `theme/` and edit it freely.
- `wrangler.jsonc`: the Worker, assets, D1 databases `DB` (content, users, settings) and `DB_AUX`
  (form submissions, login attempts, passkey challenges and the purge queue: `auxDatabase: true`
  in the config), R2 buckets `MEDIA` and `FORM_FILES` and the cron trigger. Replace the two `TODO`
  database ids (`create-nilpress` fills in the names).
- `migrations/` and `migrations-aux/`: the migrations of `DB` and `DB_AUX`, generated from the
  config by `npx nilpress migrate generate` (the schema snapshot is `migrations/_snapshot.json`).
- `public/`: files copied to the site root as they are (`favicon.ico`).
- `.dev.vars.example`: the local secrets (Turnstile, Telegram, IndexNow), all empty.
- `test/`: tests that run in the Workers runtime against the real theme (`pnpm test`).

## Run it

```sh
cp .dev.vars.example .dev.vars    # optional: Turnstile test keys, Telegram, IndexNow
npx nilpress migrate apply --local # creates both local databases
npx nilpress user create --email you@example.com --role owner --local   # asks for the password
npx nilpress dev                  # builds and serves on http://localhost:8787 and rebuilds on changes
```

Open `/admin/` to edit content. `npx nilpress doctor` checks the project before you deploy, and
`npx nilpress deploy` builds, applies migrations and publishes.

## Customize

- Name, phone, email, address: the Organization group of the `site` settings. Opening hours and
  service area: `contact-info`.
- Colours, logo, tagline, page width: Theme options in the admin.
- More fields or collections: edit `nilpress.config.ts`, run `npx nilpress migrate generate`, then
  `migrate apply`.
- More languages: add a code to `locales.available`, add its strings to the theme and translate
  the routes.
- Turnstile: set `TURNSTILE_SITE_KEY` in `wrangler.jsonc` and the secret with
  `npx wrangler secret put TURNSTILE_SECRET_KEY`. Set both keys or neither.
- Never attach a custom domain to the `FORM_FILES` bucket: it holds visitors' photos.
