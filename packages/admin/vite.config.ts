import preact from '@preact/preset-vite'
import { defineConfig, type ProxyOptions } from 'vite'
// @ts-expect-error a plain .mjs module without declarations
import { noticesPlugin } from './scripts/notices.mjs'

/**
 * The local Worker that serves the API in development: the playground
 * (`pnpm --filter playground dev`) on `PLAYGROUND_PORT`, default 8787.
 */
const PLAYGROUND_PORT = process.env.PLAYGROUND_PORT ?? '8787'
if (!/^\d{1,5}$/.test(PLAYGROUND_PORT)) {
  throw new Error(`PLAYGROUND_PORT must be a port number, got "${PLAYGROUND_PORT}"`)
}
const API_ORIGIN = `http://localhost:${PLAYGROUND_PORT}`

/**
 * Proxied to the Worker as if same-origin: the Host and the Origin are the Worker's, so core's
 * CSRF guard accepts the admin's writes.
 */
const toWorker: ProxyOptions = {
  target: API_ORIGIN,
  changeOrigin: true,
  headers: { origin: API_ORIGIN },
}

/**
 * The output name of a chunk. The lazy parts get stable names that `scripts/check-budget.mjs`
 * budgets: `richtext-*` (the editor), `compress-*` (the image compressor) and `i18n-<lang>-*`
 * (an admin language other than English).
 */
function chunkFileName(chunk: { facadeModuleId: string | null }): string {
  const id = (chunk.facadeModuleId ?? '').replaceAll('\\', '/')
  const lang = /\/src\/i18n\/([a-z]{2,3})\.json$/.exec(id)?.[1]
  if (lang !== undefined) return `assets/i18n-${lang}-[hash].js`
  if (id.includes('/src/richtext/')) return 'assets/richtext-[hash].js'
  if (id.endsWith('/src/media/compress.ts')) return 'assets/compress-[hash].js'
  return 'assets/[name]-[hash].js'
}

/** The output name of an asset: the editor's stylesheet is `richtext-*.css`, like its chunk. */
function assetFileName(asset: { originalFileNames: readonly string[] }): string {
  const fromEditor = asset.originalFileNames.some((f) =>
    f.replaceAll('\\', '/').includes('src/richtext/'),
  )
  return fromEditor ? 'assets/richtext-[hash][extname]' : 'assets/[name]-[hash][extname]'
}

export default defineConfig({
  base: '/admin/',
  plugins: [preact(), noticesPlugin()],
  build: {
    outDir: 'dist/admin',
    assetsDir: 'assets',
    emptyOutDir: true,
    manifest: true,
    // Never inline files as data: URLs (the admin CSP allows data: for images only).
    assetsInlineLimit: 0,
    rolldownOptions: {
      output: { chunkFileNames: chunkFileName, assetFileNames: assetFileName },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': toWorker, '/media': toWorker, '/__seed': toWorker },
  },
})
