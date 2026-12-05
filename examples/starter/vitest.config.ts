import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  // e2e/ holds the Playwright spec, which `pnpm e2e` runs.
  test: { exclude: [...configDefaults.exclude, 'e2e/**'] },
  plugins: [cloudflareTest({ wrangler: { configPath: './test/wrangler.jsonc' } })],
})
