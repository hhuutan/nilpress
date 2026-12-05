import { defineCollection, defineConfig, defineSingleton } from '../../src/content/define'
import { boolean, image, relation, richText, slug, text } from '../../src/fields/builders'

export const testConfig = defineConfig({
  site: { url: 'https://example.test', name: 'Test Site' },
  locales: { default: 'en', available: ['en', 'vi'] },
  collections: [
    defineCollection('projects', {
      drafts: true,
      fallback: 'hide',
      access: { read: 'public' },
      routes: { list: '/projects', item: { en: '/projects/:slug', vi: '/du-an/:slug' } },
      schema: { type: 'CreativeWork', map: { name: 'title', abstract: 'body', image: 'cover' } },
      fields: {
        title: text({ required: true, localized: true, searchable: true }),
        slug: slug({ localized: true, from: 'title' }),
        body: richText({ localized: true, searchable: true }),
        featured: boolean(),
        category: relation('categories'),
        tags: relation('categories', { many: true }),
        cover: image(),
      },
    }),
    defineCollection('categories', {
      fields: {
        name: text({ required: true, localized: true }),
        slug: slug({ localized: true }),
      },
    }),
  ],
  singletons: [
    defineSingleton('contact-info', {
      drafts: true,
      fields: {
        phone: text({ required: true }),
        address: text({ localized: true }),
      },
    }),
  ],
})

/** The fixture with `projects` unrouted and read-protected, for permission tests. */
export const privateConfig = defineConfig({
  ...testConfig,
  collections: (testConfig.collections ?? []).map((c) => {
    if (c.name !== 'projects') return c
    const { routes: _routes, access: _access, ...rest } = c
    return rest
  }),
})
