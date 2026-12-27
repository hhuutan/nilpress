# Content API

Nilpress serves its content as JSON under `/api/v1`, for a headless front end, scripts and the
admin. This page covers reading lists of a collection's entries.

A request is anonymous, or signed in: with the admin's session cookie, or with an API token
(`Authorization: Bearer np_…`) created in the admin (see [security.md](security.md)). Anonymous
requests read the collections whose `access.read` is `'public'`, and only their live version;
their answers go through the edge cache, and their lists follow
[a few rules](#anonymous-requests) that keep them cheap. Other collections need a read, update or publish
permission on them.

Errors answer `{ "error": { "code": "…", "message": "…" } }`; a bad parameter is a 400 with code
`bad_request`.

## List a collection

```
GET /api/v1/collections/<collection>
```

The entries of a collection in one locale, a page at a time, newest first unless `sort` says
otherwise. Each entry shows in the locale asked for. An entry without that locale is left out,
except in a collection with `fallback: 'default'`, where it shows in the default locale (its
`locale` says which), and in a collection without localized fields, where every entry shows.

| Parameter | Value |
|---|---|
| `locale` | A configured locale; the default locale when left out. |
| `version` | `live` (the default) or `draft`. The draft version shows each entry's draft where it has one, and entries never published; it needs update or publish permission on the collection. |
| `where[field]` | Only the entries whose shared field `field` equals the value: `where[featured]=true`, `where[category]=<id>`, `where[weight]=2`. `null` matches an empty field. The field is a shared field of a plain kind (text, number, boolean, select, slug, date, datetime or a single relation), given once. Several `where` parameters must all match. |
| `sort` | `created_at`, `updated_at`, `published_at` or a field `where` accepts, ascending; prefix `-` for descending. The default is `-created_at`. Entries without a value come last either way, and equal values in the order of the entries' ids, in the same direction. |
| `limit` | The entries a page holds, 1 to 100. The default is 20 (100 with `ids`). |
| `offset` | The entries to skip before the page (default 0). |
| `after` | A cursor, the `next` of the previous page: the page starts after that page's last entry. Not with `ids` or an `offset` other than 0, and only with the `sort` of the page that gave it. See [Paging](#paging). |
| `q` | A full-text search of the collection's searchable fields in the locale asked for: each word, folded to plain letters, matches as a prefix, and an entry must match all of them (the first 8 words count). A query without words matches nothing. |
| `ids` | Comma-separated entry ids, at most 100: only those entries, in that order. An id that is unknown, or not visible in the locale and version asked for, is left out. |
| `count` | `true` (the default) or `false`: `false` skips counting the matches, and `total` is then `null`. An anonymous list never counts. |

An anonymous request may not use every `where`, `sort`, `offset` and `count`: see
[Anonymous requests](#anonymous-requests).

`locale=*` is the admin's list (every entry in any locale, drafts included, for editors). It
takes other parameters, and answers 400 to `after`: it pages by `offset`.

## The answer

A signed-in request gets:

```json
{
  "items": [
    {
      "id": "k3v9x2m1p0qa",
      "locale": "en",
      "updatedAt": "2026-11-28T09:12:44.000Z",
      "publishedAt": "2026-11-20T08:00:00.000Z",
      "fields": { "title": "Harbour bridge for Example Co.", "featured": true }
    }
  ],
  "total": 41,
  "hasNext": true,
  "next": "eyJ2IjoxLCJzIjoiLWNyZWF0ZWRfYXQiLCJrIjoiMjAyNi0xMS0yMFQwODowMDowMC4wMDBaIiwiaSI6Imszdjl4Mm0xcDBxYSJ9"
}
```

- `items`: the page's entries. `fields` holds every field of the collection, with media
  resolved: an `image` field holds a media reference (`url`, `width`, `height`, `alt`,
  `variants`) or `null`, as a theme gets it ([themes.md](themes.md#the-loader)).
- `total`: the number of entries that match, every page included; `null` with `count=false`.
- `hasNext`: whether entries follow the page. Without the total (`count=false`), Nilpress reads
  one entry past the page to tell.
- `next`: when `hasNext` is `true`, the cursor of the page's last entry, for `after`; else
  `null`. A list of `ids` has none.

An anonymous request gets `{ "items": […], "hasNext": …, "next": … }`, the same without `total`.

## Anonymous requests

Each new query string misses the edge cache, so anyone could spend a site's daily D1 rows with
lists that read a whole collection. A list an anonymous request asks for therefore selects its
page through an index. These rules hold on every platform, Workers Free and paid; a list that
breaks one answers 400 with code `bad_request` and the message shown. A signed-in request (an
API token, say) has none of them.

- **Filters**: at most one `where`, on a [filterable field](content-types.md#filterable-fields),
  in the default order. Another field answers `Anonymous requests can filter only on filterable
  fields, and "<field>" is not one. Mark it filterable: true in nilpress.config.ts, then run
  nilpress migrate generate and apply the migration.` Two filters, or a filter with another
  `sort`, answer `Anonymous requests can use one filter at most, and only with the default sort
  (-created_at).`
- **Sorts**: `created_at` and `published_at`, either way. Another answers `Anonymous requests
  can sort only by created_at or published_at (prefix - for newest first), and "<sort>" is not
  one. Use an API token to sort by other fields.`
- **No total**: the answer has `hasNext` and `next` instead. `count=true` answers `count=true is
  not available to anonymous requests: use hasNext and next, or an API token.`
- **Offset**: at most 500. A deeper one answers `offset is at most 500 for anonymous requests:
  page further with after=<next>.`

- **Searches** (`q`): newest or oldest first (`created_at`, either way), so that the page is read
  from the search index in its own order and nothing after it. With a `where`, another `sort` or
  `ids`, a search would read every match: `Anonymous requests cannot combine q with a filter: use
  an API token.` (or `with ids`, or `with a sort other than created_at (prefix - for newest
  first)`).
  A page may have fewer than `limit` items with `hasNext: true` when entries were deleted with SQL and
  the index was not rebuilt since: follow `next`, not the number of items.

A list of `ids` is bounded by its ids: without `q`, only the rule on `count` applies to it.

**A search in a language that falls back.** In a collection with `fallback: 'default'`, a search in
another language than the default one also finds the entries that have no text in it, by their
default text. To stay bounded, an anonymous one looks at the newest `limit` + 100 matches of the
default language at a time. When most of those are of entries that do have the language, the page
ends early: it has **fewer than `limit` items, or none, with `hasNext: true`**, and `next` goes on
from there. Follow `next` until it is `null` and you get every match, in order; do not stop at a
short page. Such a search takes no `offset` (`A search in a language that falls back to the default
one has no offset for anonymous requests: page further with after=<next>.`), since an offset would
skip matches that no page has shown.

On a site upgraded from a version without this order, a search reads every match until
`nilpress reindex` has run once, with the same results (see
[scaling.md](scaling.md#the-search-index)).

One kind of list still costs more than its page:

- A filtered list in a locale that few entries have reads in proportion to the entries matching
  the filter, since it checks each of them for the locale: about three rows an entry. With
  10,000 entries, 200 of them featured, `where[featured]=true` reads about 600 rows in a locale
  that no entry has, and `where[featured]=false` about 29,400 (measured on local D1). So mark a
  field filterable when each value you expect clients to ask for matches few entries, or when
  most entries have every locale.

## Paging

There are two ways to read the pages after the first one.

- **By cursor.** Pass the `next` of a page as `after`, with the same parameters otherwise, until
  `next` is `null`. In the default order or by a date (`created_at`, `updated_at`,
  `published_at`, either way), without `q` and without `where` (or with one `where` on a
  [filterable field](content-types.md#filterable-fields), in the default order), the page is
  read through the index of the sort from the cursor's entry on, and reads no row for the entries before it: a page deep in
  the list costs about what the first page costs. At 1,000 and at 10,000 entries, a page of
  100 after the middle entry reads the same number of rows (measured on local D1). Sorted by
  another field, a page after a cursor reads the list as its first page does: no more, but not
  less either. So does a search (`q`), except by `created_at` without `where`: that one reads on
  from the cursor.
  A cursor is an opaque string of up to 512 characters. It holds the sort, the last entry's id
  and its sort value; when that value is too long to fit (a long text field), the cursor holds
  the id alone, and the next request reads the value from the entry. Such a cursor answers 400
  when its entry has been deleted or unpublished since (a list in one locale may also answer
  400 when it was unpublished in that locale only): read the list again from the first page.
  A cursor belongs to one `sort`: with another, the request answers 400. A cursor changed by
  hand is refused as malformed, or starts the page after the position its sort value and id
  name, whether or not an entry is there.
  Unlike an offset, a cursor does not shift when entries before it are published or deleted, so
  no entry is shown twice or skipped because of them. An entry whose sort value changes between
  two pages (an edit, with `sort=-updated_at`) may move to the other side of the cursor.
- **By offset.** `offset=40&limit=20` is the third page of 20. Nilpress skips the first 40
  matches, and reads at least one row for each entry it skips: an offset costs more the deeper
  it goes. Use it for numbered pages near the start, and `after` to go through a whole list.
  An anonymous request may skip at most 500 entries.

What a list reads also depends on its parameters: a search (`q`) with its total, a `where`, `ids` or
a sort other than `created_at` reads in proportion to its matches, and a filtered list in a locale
that few entries have in proportion to the entries matching the filter (see [Anonymous requests](#anonymous-requests)).
