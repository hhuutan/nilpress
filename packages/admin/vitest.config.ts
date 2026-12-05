import preact from '@preact/preset-vite'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [preact()],
  test: {
    environment: 'happy-dom',
    // happy-dom prints "JavaScript file loading is disabled" straight to the process stderr when the
    // Turnstile script is added; it bypasses `onConsoleLog`. Treat the refused load as a no-op.
    environmentOptions: { happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: true } } },
    include: ['test/**/*.test.{ts,tsx}'],
  },
})
