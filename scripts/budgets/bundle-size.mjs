#!/usr/bin/env node
/**
 * The starter Worker bundle budget: `examples/starter/.nilpress/worker.ts` (written by
 * `nilpress build`) bundled as the template deploys it (both first-party plugins, minified,
 * workerd conditions), gzipped, must stay within 1 MB. Prints the 10 largest inputs.
 *
 *   node scripts/budgets/bundle-size.mjs [siteDir]    (default: examples/starter)
 */
import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const site = resolve(process.argv[2] ?? join(root, 'examples/starter'))
const entry = join(site, '.nilpress/worker.ts')
export const LIMIT = 1024 * 1024

const kb = (n) => `${(n / 1024).toFixed(1)} KB`

if (!existsSync(entry)) {
  console.error(
    `${relative(root, entry)} does not exist. Build the site first: ` +
      '`pnpm -r build` (the CLI and the admin), then `nilpress build` in the site ' +
      '(`pnpm budgets` does both).',
  )
  process.exit(1)
}

const result = await build({
  entryPoints: [entry],
  absWorkingDir: site,
  bundle: true,
  write: false,
  metafile: true,
  platform: 'neutral',
  format: 'esm',
  conditions: ['workerd', 'worker'],
  mainFields: ['module', 'main'],
  jsx: 'automatic',
  jsxImportSource: 'hono/jsx',
  minify: true,
  external: ['node:*', 'cloudflare:*'],
  outfile: join(site, '.nilpress/worker.bundle.js'),
  logLevel: 'error',
})
const code = result.outputFiles[0].text
const gzip = gzipSync(code, { level: 9 }).length
const inputs = Object.entries(Object.values(result.metafile.outputs)[0].inputs)
  .map(([path, { bytesInOutput }]) => ({ path, bytes: bytesInOutput }))
  .sort((a, b) => b.bytes - a.bytes)

console.log('Starter Worker bundle (minified, both first-party plugins)')
console.log(`  raw   ${kb(code.length)}`)
console.log(`  gzip  ${kb(gzip)}  (budget ${kb(LIMIT)})`)
console.log('  largest inputs by bytes in the output:')
for (const { path, bytes } of inputs.slice(0, 10)) {
  console.log(`    ${kb(bytes).padStart(10)}  ${path}`)
}
if (gzip > LIMIT) {
  console.error(`Worker bundle is ${kb(gzip)} gzip, over the ${kb(LIMIT)} budget`)
  process.exit(1)
}
