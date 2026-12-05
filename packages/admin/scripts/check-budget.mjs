#!/usr/bin/env node
/**
 * The admin bundle budget, measured on the production build (gzip, level 9).
 *
 *   node scripts/check-budget.mjs [distDir]   (default: dist/admin)
 *
 * Reads Vite's manifest (`<distDir>/.vite/manifest.json`). The initial set is every entry
 * chunk, its static imports (recursively) and their stylesheets: what `/admin/` loads before
 * the first screen. Every other JavaScript chunk is lazy and must match a budget below,
 * measured with its own stylesheets. Prints a table; exits 1 when a budget is exceeded, when
 * a lazy chunk has no budget, or when the manifest is missing.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const KB = 1024

/**
 * The initial JS + CSS of `/admin/`: the size measured when the budget was set (76.8 KB gzip)
 * plus 25 %, rounded up to 96 KB. The ceiling for the initial load is 200 KB.
 */
const INITIAL_BUDGET = 96 * KB

/**
 * The lazy chunks the admin may have, by file name (`assets/<name>-<hash>.js`). Any other
 * lazy chunk fails the build until it is listed here with its own budget.
 */
const LAZY_BUDGETS = [
  { label: 'richtext', pattern: /^assets\/richtext-[\w-]+\.js$/, budget: 120 * KB },
  { label: 'compress', pattern: /^assets\/compress-[\w-]+\.js$/, budget: 20 * KB },
  {
    label: 'i18n-<lang>',
    pattern: /^assets\/i18n-([a-z]{2,3})-[\w-]+\.js$/,
    budget: 20 * KB,
  },
]

const here = dirname(fileURLToPath(import.meta.url))
const distDir = resolve(process.argv[2] ?? join(here, '..', 'dist', 'admin'))
const manifestPath = join(distDir, '.vite', 'manifest.json')

if (!existsSync(manifestPath)) {
  console.error(`check-budget: no Vite manifest at ${manifestPath}; run the build first`)
  process.exit(1)
}

/** @type {Record<string, { file: string, isEntry?: boolean, imports?: string[], css?: string[] }>} */
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

const gzipCache = new Map()
/** The gzip size of a built file, in bytes. */
function gzipSize(file) {
  let size = gzipCache.get(file)
  if (size === undefined) {
    size = gzipSync(readFileSync(join(distDir, file)), { level: 9 }).length
    gzipCache.set(file, size)
  }
  return size
}

// ---- The initial set: entries, their static imports and their stylesheets ----------------

const initialKeys = new Set()
const visit = (key) => {
  if (initialKeys.has(key) || manifest[key] === undefined) return
  initialKeys.add(key)
  for (const dep of manifest[key].imports ?? []) visit(dep)
}
for (const [key, chunk] of Object.entries(manifest)) if (chunk.isEntry) visit(key)

const initialFiles = new Set()
for (const key of initialKeys) {
  const chunk = manifest[key]
  initialFiles.add(chunk.file)
  for (const css of chunk.css ?? []) initialFiles.add(css)
}

// ---- Lazy chunks: every other JavaScript chunk, with its own stylesheets ------------------

const rows = []
const problems = []
const sum = (files) => files.reduce((total, file) => total + gzipSize(file), 0)

const initialSize = sum([...initialFiles])
rows.push({
  label: 'initial',
  files: initialFiles.size,
  size: initialSize,
  budget: INITIAL_BUDGET,
})

const seen = new Set()
const lazy = new Map(LAZY_BUDGETS.map((b) => [b.label, []]))
for (const [key, chunk] of Object.entries(manifest)) {
  if (initialKeys.has(key) || !chunk.file.endsWith('.js') || seen.has(chunk.file)) continue
  seen.add(chunk.file)
  const files = [chunk.file, ...(chunk.css ?? []).filter((css) => !initialFiles.has(css))]
  const match = LAZY_BUDGETS.find((b) => b.pattern.test(chunk.file))
  if (match === undefined) {
    problems.push(`lazy chunk without a budget: ${chunk.file} (from ${key})`)
    continue
  }
  const lang = match.pattern.exec(chunk.file)?.[1]
  const label = lang === undefined ? match.label : `i18n-${lang}`
  lazy.get(match.label).push({ label, files: files.length, size: sum(files), budget: match.budget })
}
for (const b of LAZY_BUDGETS) {
  const built = lazy.get(b.label)
  if (built.length === 0) rows.push({ label: b.label, files: 0, size: null, budget: b.budget })
  else rows.push(...built)
}

// ---- Report ------------------------------------------------------------------------------

const kb = (bytes) => `${(bytes / KB).toFixed(1)} KB`
const table = [['budget', 'files', 'gzip', 'limit', 'status']]
for (const row of rows) {
  const over = row.size !== null && row.size > row.budget
  if (over) problems.push(`${row.label} is over budget: ${kb(row.size)} > ${kb(row.budget)}`)
  table.push([
    row.label,
    String(row.files),
    row.size === null ? '-' : kb(row.size),
    kb(row.budget),
    row.size === null ? 'not built' : over ? 'OVER' : 'ok',
  ])
}
const widths = table[0].map((_, i) => Math.max(...table.map((r) => r[i].length)))
console.log('Admin bundle budget (gzip)')
for (const r of table)
  console.log(
    r
      .map((cell, i) => cell.padEnd(widths[i]))
      .join('  ')
      .trimEnd(),
  )

if (problems.length > 0) {
  for (const p of problems) console.error(`check-budget: ${p}`)
  process.exit(1)
}
