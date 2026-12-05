/**
 * The host-speed reference of the CPU proxy: a fixed, deterministic, pure-JS workload shaped like
 * the work a request does in the Worker (string building and HTML escaping, JSON stringify and
 * parse, regex scans, object churn and a sort), with no I/O. The proxy times it the way it times
 * a case (model.mjs `warmP95`), and scales every case's JS time by
 * `calibration.json referenceMs / this host's time` (model.mjs `hostFactor`), so the gate gives
 * the same verdicts on a fast laptop and a slow CI runner.
 *
 * Changing this workload changes its time: re-measure `referenceMs` on the reference host (the
 * "reference" line of `pnpm budgets`) and update `REFERENCE_CHECKSUM` with it.
 */

/** What `referenceWorkload` returns; test/reference.test.mjs pins it, so the work stays fixed. */
export const REFERENCE_CHECKSUM = 32447

const ITEMS = 40
const WORDS = [
  'garden',
  'roof',
  'kitchen',
  'stone',
  'timber',
  'quote',
  'project',
  'tile',
  'window',
  'beam',
  'brick',
  'paint',
  'floor',
  'stair',
  'porch',
  'light',
  '<b>',
  'café',
  'R&D',
  '"quoted"',
]

/** A seeded linear congruential generator: the same inputs on every host and every run. */
function lcg(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x1_0000_0000
  }
}

const rand = lcg(20261129)
const pick = () => WORDS[Math.floor(rand() * WORDS.length)]
const sentence = (n) => Array.from({ length: n }, pick).join(' ')

/** The input, built once: a page of entries, each with a title, tags and a rich text body. */
const ENTRIES = Array.from({ length: ITEMS }, (_, i) => ({
  id: `entry-${i}`,
  title: sentence(4),
  tags: Array.from({ length: 3 }, pick),
  publishedAt: Date.UTC(2026, 10, 1 + (i % 28)),
  body: {
    type: 'doc',
    children: Array.from({ length: 4 }, (_, p) => ({
      type: 'paragraph',
      children: [{ text: sentence(12) }, { text: sentence(6), bold: p % 2 === 0 }],
    })),
  },
}))

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ESCAPES[c])
const slugify = (s) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

/**
 * One run of the reference work. Returns a checksum of what it built, so no part of it is dead
 * code to the JIT, and so a test can tell that the work did not change.
 */
export function referenceWorkload() {
  // Object churn: entries to view models (spread, filter, map, sort), as a list route does.
  const views = ENTRIES.map((e) => ({
    ...e,
    slug: slugify(e.title),
    tags: e.tags.filter((t) => t.length > 3).map((t) => t.toUpperCase()),
    date: new Date(e.publishedAt).toISOString().slice(0, 10),
  })).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))

  // JSON: a rich text value and an API payload through stringify and parse, as D1 rows are.
  const payload = JSON.parse(JSON.stringify({ docs: views, total: views.length, page: 1 }))

  // String building: the page's HTML, every text escaped.
  let html = '<ul class="entries">'
  for (const v of payload.docs) {
    let body = ''
    for (const para of v.body.children) {
      let inner = ''
      for (const leaf of para.children) {
        inner += leaf.bold ? `<strong>${escapeHtml(leaf.text)}</strong>` : escapeHtml(leaf.text)
      }
      body += `<p>${inner}</p>`
    }
    html += `<li id="${v.id}"><a href="/projects/${v.slug}/">${escapeHtml(v.title)}</a><time datetime="${v.date}">${v.date}</time><ul>${v.tags.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>${body}</li>`
  }
  html += '</ul>'

  // Regex: scan the HTML for links and entities, as a sitemap or a rewrite pass does.
  let links = 0
  for (const m of html.matchAll(/href="([^"]+)"/g)) links += m[1].length
  const entities = html.match(/&[a-z#0-9]+;/g)?.length ?? 0

  return html.length + links + entities
}
