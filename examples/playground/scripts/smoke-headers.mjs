#!/usr/bin/env node
/**
 * Checks the headers of the admin against a running playground (`pnpm --filter playground
 * dev`), with the real static-assets layer in front of the Worker:
 *
 *   node scripts/smoke-headers.mjs [base]   (default: http://localhost:$PLAYGROUND_PORT, port 8787)
 *
 * `/admin` ends on `/admin/`; `/admin/` and a deep link are the HTML shell with the admin
 * headers (the CSP exactly once); a hashed asset is cached for a year; `/` is the site's home
 * page, not the shell. The expected values come from the build's `_headers` file.
 */
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ORIGIN } from './port.mjs'

const base = new URL(process.argv[2] ?? ORIGIN)
const dist = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/admin/dist')

const manifest = JSON.parse(readFileSync(join(dist, 'admin/.vite/manifest.json'), 'utf8'))
const entry = Object.values(manifest).find((chunk) => chunk.isEntry)?.file
if (entry === undefined) throw new Error('smoke: no entry chunk in the admin manifest')

/** The `/admin/*` block of `_headers`: header name (lower case) → value. */
const expected = {}
const block = readFileSync(join(dist, '_headers'), 'utf8')
  .split(/\n\s*\n/)
  .map((b) => b.split('\n'))
  .find((lines) => lines[0] === '/admin/*')
if (block === undefined) throw new Error('smoke: no /admin/* rule in _headers')
for (const line of block.slice(1)) {
  const at = line.indexOf(':')
  expected[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim()
}
const IMMUTABLE = 'public, max-age=31536000, immutable'

/** One GET without following redirects; header values keep their repeats. */
function get(path) {
  return new Promise((done, fail) => {
    const req = request(new URL(path, base), { method: 'GET' }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        body += chunk
      })
      res.on('end', () => {
        const headers = {}
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          const name = res.rawHeaders[i].toLowerCase()
          if (headers[name] === undefined) headers[name] = []
          headers[name].push(res.rawHeaders[i + 1])
        }
        done({ status: res.statusCode, headers, body })
      })
    })
    req.on('error', fail)
    req.end()
  })
}

const failures = []
const rows = []
const one = (res, name) => (res.headers[name] ?? []).join(' | ')
const count = (res, name) => (res.headers[name] ?? []).length

function check(path, ok, message) {
  if (!ok) failures.push(`${path}: ${message}`)
}

function record(path, res, note = '') {
  rows.push({
    path,
    status: res.status,
    csp: count(res, 'content-security-policy'),
    robots: one(res, 'x-robots-tag'),
    nosniff: one(res, 'x-content-type-options'),
    cache: one(res, 'cache-control'),
    // The Worker's shell is built from fresh headers and its redirect is a 301; the assets
    // layer sends an ETag with files and redirects with a 307.
    from: res.headers.etag !== undefined || res.status === 307 ? 'assets' : 'worker',
    note,
  })
}

/** The admin headers, each exactly once. */
function checkAdminHeaders(path, res) {
  for (const [name, value] of Object.entries(expected)) {
    check(path, count(res, name) === 1, `${name} sent ${count(res, name)} times`)
    check(path, one(res, name) === value, `${name} is "${one(res, name)}"`)
  }
}

/** An HTML shell response with the admin headers. */
function checkShell(path, res) {
  check(path, res.status === 200, `status ${res.status}`)
  check(path, one(res, 'content-type').startsWith('text/html'), 'not HTML')
  check(path, res.body.includes('<div id="app">'), 'not the admin shell')
  checkAdminHeaders(path, res)
}

// /admin ends on /admin/ (redirected by the assets layer or by the Worker), and the redirect
// carries the admin headers too.
{
  let path = '/admin'
  const hops = []
  let res = await get(path)
  record(path, res, `→ ${one(res, 'location')}`)
  checkAdminHeaders(path, res)
  while (res.status >= 300 && res.status < 400 && hops.length < 5) {
    path = new URL(one(res, 'location'), new URL(path, base)).pathname
    hops.push(path)
    res = await get(path)
  }
  check('/admin', path === '/admin/' && res.status === 200, `ends on ${path} (${res.status})`)
}

for (const path of ['/admin/', '/admin/content/x']) {
  const res = await get(path)
  record(path, res)
  checkShell(path, res)
}

{
  const path = `/admin/${entry}`
  const res = await get(path)
  record(path, res)
  check(path, res.status === 200, `status ${res.status}`)
  check(
    path,
    one(res, 'cache-control') === IMMUTABLE,
    `cache-control "${one(res, 'cache-control')}"`,
  )
  check(path, one(res, 'x-content-type-options') === 'nosniff', 'no nosniff')
  check(path, count(res, 'content-security-policy') === 1, 'CSP not sent exactly once')
}

{
  const path = '/'
  const res = await get(path)
  record(path, res)
  check(path, res.status === 200, `status ${res.status}`)
  check(path, one(res, 'content-type').startsWith('text/html'), 'not HTML')
  check(path, !res.body.includes('<div id="app">'), 'the admin shell instead of the home page')
  check(path, res.body.includes('<section class="home">'), 'not the playground home page')
  check(path, count(res, 'content-security-policy') === 0, 'carries the admin CSP')
}

console.table(rows)
if (failures.length > 0) {
  for (const f of failures) console.error(`smoke: ${f}`)
  process.exit(1)
}
console.log('smoke-headers: ok')
