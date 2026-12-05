import {
  attachments,
  defineCollection,
  defineConfig,
  defineForm,
  slug,
  text,
  textarea,
} from '@nilpress/core'
import { theme } from './theme'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en'] },
  media: { publicBaseUrl: 'https://media.example.com' },
  theme,
  collections: [
    defineCollection('services', {
      label: 'Services',
      drafts: true,
      access: { read: 'public' },
      routes: { list: '/services', item: '/services/:slug' },
      fields: {
        title: text({ required: true, searchable: true }),
        slug: slug({ from: 'title' }),
        summary: textarea(),
      },
    }),
  ],
  forms: [
    defineForm('quote-request', {
      label: 'Quote requests',
      fields: {
        name: text({ required: true }),
        message: textarea(),
        photos: attachments({ max: 3 }),
      },
      statuses: { new: 'New', done: 'Done' },
    }),
  ],
})
