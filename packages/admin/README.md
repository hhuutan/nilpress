# @nilpress/admin

[Nilpress](https://github.com/hhuutan/nilpress) is an open-source CMS that runs on Cloudflare Workers, D1 and R2, on the free plan.

The Nilpress admin app (a Preact single-page app), shipped prebuilt in `dist/`. You do not import
it: `nilpress build` copies it into your site's static assets, and it is served at `/admin/`.

## Documentation

- [Getting started](https://github.com/hhuutan/nilpress/blob/main/docs/getting-started.md#a-tour-of-the-admin): a tour of the admin.
- [Security](https://github.com/hhuutan/nilpress/blob/main/docs/security.md#content-security-policy-and-headers): the admin's headers and CSP.
