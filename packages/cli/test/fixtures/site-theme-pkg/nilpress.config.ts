import { defineConfig } from '@nilpress/core'
import theme from 'nilpress-theme-fixture'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  media: { publicBaseUrl: 'https://media.example.com' },
  theme,
})
