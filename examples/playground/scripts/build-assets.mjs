#!/usr/bin/env node
/**
 * Builds the admin, then writes the headers of its static files: `packages/admin/dist/_headers`
 * from `adminHeadersFile(config)` of the playground config. The config is TypeScript (and its
 * theme TSX), so it is loaded through Vite's SSR module loader.
 */
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = resolve(root, '../../packages/admin/dist')

const build = spawnSync('pnpm', ['--filter', '@nilpress/admin', 'build'], {
  cwd: root,
  stdio: 'inherit',
})
if (build.status !== 0) process.exit(build.status ?? 1)

const server = await createServer({
  root,
  configFile: false,
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true, include: [] },
})
try {
  const { default: input } = await server.ssrLoadModule('/src/config.ts')
  const { adminHeadersFile, resolveConfig } = await server.ssrLoadModule('@nilpress/core')
  writeFileSync(join(dist, '_headers'), adminHeadersFile(resolveConfig(input)))
  // Vite's manifest is for the budget check, not for the browser.
  writeFileSync(join(dist, '.assetsignore'), 'admin/.vite\n')
  console.log(`build-assets: wrote ${join(dist, '_headers')}`)
} finally {
  await server.close()
}
