import { defineConfig } from '@playwright/test'

/**
 * Browser smoke (Chromium only). Environment:
 *   NILPRESS_SMOKE_URL       base URL of a deployed or running site; without it the playground
 *                            is started as `webServer` on PLAYGROUND_PORT (default 8787) and seeded
 *   NILPRESS_SMOKE_EMAIL     owner email (default: the playground owner)
 *   NILPRESS_SMOKE_PASSWORD  owner password (default: the playground owner)
 *
 * The site needs the content shape documented at the top of e2e/smoke.spec.ts (a `projects`
 * collection with a category relation; optional `theme` singleton and `quote-request` form).
 * With NILPRESS_SMOKE_URL set, the email and password are required.
 *
 * The started playground keeps its local state (D1, R2) in its own directory, wiped before each
 * run (`PLAYGROUND_PERSIST` + `PLAYGROUND_PERSIST_FRESH`, see examples/playground/scripts/dev.mjs),
 * so a smoke run never writes into the state of a playground someone is working in.
 */
const external = process.env.NILPRESS_SMOKE_URL
const port = Number(process.env.PLAYGROUND_PORT ?? '8787')
const baseURL = external ?? `http://localhost:${port}`
/** Relative to examples/playground; git-ignored with the rest of `.wrangler/`. */
const SMOKE_STATE = '.wrangler/e2e-state'

export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  ...(external === undefined ? { globalSetup: './e2e/seed.ts' } : {}),
  use: {
    baseURL,
    actionTimeout: 10_000,
    browserName: 'chromium',
    // Traces record typed passwords: never keep them in CI.
    trace: process.env.CI ? 'off' : 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  ...(external === undefined
    ? {
        webServer: {
          command: 'pnpm --filter playground dev',
          url: `${baseURL}/admin/`,
          // Never attach to an unrelated service: the server must be the one started here.
          reuseExistingServer: false,
          timeout: 240_000,
          env: {
            PLAYGROUND_PORT: String(port),
            PLAYGROUND_PERSIST: SMOKE_STATE,
            PLAYGROUND_PERSIST_FRESH: '1',
          },
          gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
        },
      }
    : {}),
})
