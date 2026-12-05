# Security

How Nilpress protects a site, and what is left to you. To report a vulnerability, see
[Reporting](#reporting).

## Authentication

- **Passwords** are derived on the client (see [Passwords](#passwords)); the server never
  receives one. They are at least 12 characters.
- **Sessions** use a random id; only its hash is stored. The cookie is `__Host-np_session`:
  `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/` and no `Domain`. The `__Host-` prefix makes
  browsers refuse it otherwise, so a page on a sibling subdomain cannot set or shadow it. Expiry
  slides with use (`auth.sessionIdleDays`, default 7) up to an absolute limit
  (`auth.sessionMaxDays`, default 30). A password change by the user ends their other sessions
  and keeps their API tokens and passkeys. A reset by an admin ends every session, revokes every token
  and removes every passkey; `nilpress user set-password` ends every session and keeps the
  user's tokens and passkeys. Deleting a user ends all
  their sessions immediately.
- **Passkeys** (WebAuthn) can be registered for sign-in. They are recommended for the owner.
  The relying party ID is the site host, so they work only on the real site, not on
  `localhost` tunnels or other hostnames.
- **Brute-force protection.** Each sign-in attempt is counted in D1 **before** the password is
  checked, so parallel guesses cannot beat the limit. An (email, address) pair, and an address,
  are locked for 15 minutes after 10 attempts in 15 minutes; IPv6 addresses count per /64
  network, and everyone behind one shared address shares the count. The email alone never locks
  an account for good, so nobody can lock the owner out permanently from elsewhere. When
  Turnstile is configured, the email requires it after 5 failures. Without Turnstile, the email
  backs off instead: the first 10 attempts in 15 minutes are free, and attempt n (n ≥ 11) is
  checked only when no backoff is running, then starts one of `min(900, 30 × 2^(n − 11))`
  seconds (30, 60, 120, 240, 480, 900, …). Every attempt counts, including one the pair or
  address lock refuses, so a guesser need not get a password checked to start a backoff. An
  attempt during a backoff gets 429 `too_many_attempts` with `Retry-After`, whatever the
  address. Each backoff lasts at most 15 minutes, but guessing, even from a single address and
  at a rate far below any WAF rate limit, can keep the owner's password sign-in backed off for
  as long as it continues. Passkey sign-in keeps working throughout. Configuring Turnstile is
  what removes this; a WAF rate limit does not prevent it. The owner's own retries during a
  backoff also count against their address's limit, so retrying again and again can lock that
  address for 15 minutes: sign in with a passkey instead. A success clears the counters, and
  the count starts over 15 minutes after its first attempt. The anonymous passkey
  challenge endpoint answers 429 after 10 requests from one address in 15 minutes, or while 200
  unexpired challenges exist. The cleanup job assumes these windows are at most 15 minutes.
- **API tokens** are created in the admin, scoped to a subset of their creator's permissions,
  stored hashed and revocable. Use them for scripts and the CLI (`NILPRESS_TOKEN`).
- **Re-authentication.** A token or a passkey outlives the session that adds it, so adding one
  asks for the current password. Creating an API token (`POST /api/v1/auth/tokens`), registering a
  passkey (`POST /api/v1/auth/passkeys/register/options`), a password change, and creating a user
  or resetting a user's password with `users.manage` (`POST /api/v1/users`, `PATCH
  /api/v1/users/:id`) need the caller's current password, sent as the key the client derives from
  it (`currentKey` in the JSON body; the admin and the CLI do this). All these checks share one
  counter per user (`reauth:<user id>`): 10 wrong passwords in 15 minutes lock it for 15
  minutes (429 `too_many_attempts`). A wrong password is 401 `invalid_credentials`. **Known
  v0.1 limitation:** users without a password (passkey-only, or signing in through an auth
  provider) are not asked, so for them a stolen session can add a token or a passkey.
- **Recovery.** There is no email sending in v1. An owner or admin resets other users'
  passwords, and the CLI (`nilpress user set-password`) is the last resort. It needs access to
  your Cloudflare account, which is the real root of trust.

## Passwords

Passwords are derived on the client, because PBKDF2 at a safe cost does not fit the Workers
Free plan's 10 ms of CPU per request (see [free-plan.md](free-plan.md)).

- **The browser and the CLI derive a key.** The admin's sign-in page and `nilpress user` run
  PBKDF2-SHA256 at **600,000 iterations** over the password and the user's salt (a random 16
  bytes, fetched from `POST /api/v1/auth/salt`). They send only the derived key. The password
  itself never reaches the Worker, a log or the database.
- **The derived key is a password equivalent for this site.** Whoever captures it (from a
  proxy log, a browser extension, a request dump) can replay it to sign in, without knowing the
  password, until the password changes. Treat it like the password: only over HTTPS, never in a
  log. It does not reveal the password itself, nor work on another site, because each user's
  salt differs.
- **The Worker stores an HMAC of the key**, a verifier of the form
  `pbkdf2c-sha256$600000$<salt>$<verifier>`, and compares in constant time. Checking one costs
  an HMAC (about 0.03 ms), so a sign-in runs no PBKDF2 on the server. An unknown email is
  checked against a dummy verifier, so it costs the same, and the salt endpoint answers a stable
  fake salt for an email without a password: it does not reveal which emails exist.
- **A pepper is optional.** Set the secret `NILPRESS_PASSWORD_PEPPER` (`npx wrangler secret put
  NILPRESS_PASSWORD_PEPPER`) to key the HMAC with it, so a copy of the database alone cannot be
  used to guess passwords offline against the verifier. Passwords stored without it are rewritten
  with it at their next sign-in. **Changing or losing the pepper invalidates every password stored
  with it**: reset them with `nilpress user set-password`. Without the secret, a peppered password
  cannot be checked, and the Worker logs it.
- **Passwords from a pre-release build must be reset.** Their old hash needs PBKDF2 on the server:
  signing in answers `password_reset_required`, and `nilpress user set-password --email <email>`
  sets a new one.
- **The server cannot enforce password length**, because it never sees the password. The admin
  and the CLI require 12 to 256 characters, but a client of your own that calls the API
  directly can store any key. Create accounts through the admin or the CLI.
- **Brute force** is limited as described under [Authentication](#authentication). An attacker who
  steals the database needs the key space of a password at 600,000 PBKDF2 iterations (and the
  pepper, if set) for each guess.

## Authorization

Permissions are strings (`projects.update`, `forms.quote-request.read`, `settings.manage`) held
through roles. Every check happens in the API: a request that needs a permission gets 401 when
anonymous and 403 when signed in without it. The admin only hides what you cannot use. Give
people the least role they need; `users.manage` and `roles.manage` are powerful.

Theme code reads content through the loader, which **bypasses** collection `access.read`: a
theme can show any live entry. Keep what you render intentional (see [themes.md](themes.md#the-loader)).

## CSRF

State-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) that use a session cookie must carry an
`Origin` header equal to the site's origin (or the request's own), on top of `SameSite=Lax`.
Requests authenticated by an API token are not cookie-based and are exempt.

The upload routes authorised by a ticket alone (`PUT /api/v1/media/uploads/<id>/<name>` and
`PUT /forms/<name>/uploads/<submission>/<n>`) are exempt too: they read no session, only the
short-lived ticket in the `x-nilpress-ticket` header, which a browser never sends by itself. A
cross-site page can neither read a ticket nor set that header without a CORS preflight, which
Nilpress never grants. The anonymous form routes (`POST /forms/<name>` and its ticket request)
still have their `Origin` checked.

## Content security policy and headers

- **Admin.** The admin is served with a strict CSP (`default-src 'self'`, scripts from `self` and
  Cloudflare Turnstile, frames only from Turnstile (`frame-src`), no inline script or style, `object-src 'none'`,
  `frame-ancestors 'none'`, `base-uri 'none'`), `X-Robots-Tag: noindex`, `Referrer-Policy:
  same-origin`, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`. The values come
  from one function, `adminHeaders(config)`: the Worker applies it to the admin paths it serves,
  and `nilpress build` writes the same values into `.nilpress/public/_headers` for the paths
  that static assets serve before the Worker runs. `nilpress doctor` fails when the file is
  out of date.
- **Public pages** get `X-Content-Type-Options: nosniff` and `Referrer-Policy:
  strict-origin-when-cross-origin`. Nilpress does not set a CSP on public pages: your theme and
  its scripts (analytics, Turnstile) decide that. If you add one, allow the Turnstile origin on
  pages with forms.
- **Form files** are always served with `Content-Security-Policy: sandbox`, `nosniff` and
  `private, no-store`, and as downloads unless they are JPEG, PNG or WebP images.
- Cloudflare features that inject scripts into HTML can conflict with a strict CSP: see
  [deployment.md](deployment.md#other-notes).

## Uploads

Media and form attachments are checked by their **content** (magic bytes), not their name or
declared type. SVG, HTML and other markup are never accepted, even when you list them. The
allowed non-image types are listed in `media.fileTypes` (default PDF). Files are uploaded under
short-lived tickets (see [free-plan.md](free-plan.md)): the browser asks for a ticket, then streams
each file straight to R2, so a file is never parsed inside the request that carries it. A media
ticket needs a signed-in user with the right to upload; a form ticket is throttled per address and
checked with Turnstile when the form has it. A file is at most 10 MB, and a form's files together
at most 25 MB. Rich text comes from Nilpress's own renderer, sanitized
on save; JSX in themes escapes by default.

- Media on the R2 custom domain needs a `nosniff` Transform Rule: see
  [deployment.md](deployment.md#3-media-bucket-and-domain).
- **The `FORM_FILES` bucket is private.** Never attach a custom domain to it. `doctor` cannot
  detect one.
- Add the WAF rate-limit rules in [deployment.md](deployment.md#waf-rate-limits). A form with
  attachments should cover `/forms/*`.

## Secrets

Secrets (`NILPRESS_PURGE_TOKEN`, `NILPRESS_PASSWORD_PEPPER`, `TURNSTILE_SECRET_KEY`, plugin tokens) live only in Cloudflare Worker
secrets (`wrangler secret put`), and in a gitignored `.dev.vars` locally: never in D1, in
`wrangler.jsonc` or in the repository. Public values (`TURNSTILE_SITE_KEY`, `CF_ZONE_ID`) go in
`vars`. Hook `ctx.log` drops keys named `password`, `token`, `secret`, `authorization` or
`cookie`. The audit log never stores passwords, tokens, session ids or form field values.

**Backup files** hold password hashes, API token hashes, passkey public keys, emails and form
submissions: keep them private (see [deployment.md](deployment.md#backups)). The CLI creates
them with mode 0600.

## Plugins are trusted code

A plugin runs inside your Worker. It can read every binding (`DB`, `MEDIA`, `FORM_FILES`) and
every secret, and call any URL. There is no sandbox in v1. Install only plugins you have read or
trust, pin their versions, and review updates like any dependency. Plugin routes are mounted
behind the CSRF guard under `/api/v1/plugins/<name>`.

## CORS

CORS headers are **not sent** in v1: browsers on other origins cannot call the API directly.
External frontends should call the API from their server, or through their own proxy, with an API
token.

## Reporting

Please report a vulnerability privately, not in a public issue: use the repository's
"Report a vulnerability" option under its Security tab (GitHub private vulnerability reporting).
Include the affected version, steps to reproduce and the impact. Do not test against sites you do
not own. See [SECURITY.md](../SECURITY.md).
