import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // `UPDATE_FIXTURES=1` rewrites the file fixtures (`toMatchFileSnapshot`); otherwise a missing
  // or different fixture fails.
  test: { update: process.env.UPDATE_FIXTURES === '1' ? 'all' : 'none' },
  plugins: [cloudflareTest({ wrangler: { configPath: './test/wrangler.jsonc' } })],
})
