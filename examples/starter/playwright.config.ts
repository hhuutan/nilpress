import { defineConfig } from '@playwright/test'

/**
 * The starter's own browser spec (Chromium only), run against `nilpress dev` of this site.
 *   NILPRESS_SMOKE_URL       base URL of the running dev server (required)
 *   NILPRESS_SMOKE_EMAIL     owner email (required)
 *   NILPRESS_SMOKE_PASSWORD  owner password (required)
 */
const baseURL = process.env.NILPRESS_SMOKE_URL ?? 'http://localhost:8787'

export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    baseURL,
    actionTimeout: 10_000,
    browserName: 'chromium',
    // Traces record typed passwords, so they are never kept.
    trace: 'off',
    screenshot: 'off',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
})
