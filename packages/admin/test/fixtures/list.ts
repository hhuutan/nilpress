import type { EntrySummary } from '@nilpress/core/shared'
import { entry } from './dashboard'

export const listPage: { items: EntrySummary[]; total: number } = {
  items: [
    entry('a', {
      title: 'Kitchen renovation',
      slug: 'kitchen-renovation',
      shared: { category: 'cat1' },
      status: { en: 'published', vi: 'changed' },
    }),
    entry('b', {
      title: 'Bathroom refit',
      slug: 'bathroom-refit',
      shared: { category: 'cat2' },
      status: { en: 'draft' },
      reviewRequestedAt: '2026-11-27T09:00:00Z',
      reviewRequestedBy: 'u2',
    }),
  ],
  total: 24,
}

export const categoryViews = {
  items: [
    {
      id: 'cat1',
      locale: 'en',
      updatedAt: '2026-11-01T00:00:00Z',
      publishedAt: null,
      fields: { name: 'Kitchens' },
    },
    {
      id: 'cat2',
      locale: 'en',
      updatedAt: '2026-11-01T00:00:00Z',
      publishedAt: null,
      fields: { name: 'Bathrooms' },
    },
  ],
  total: 2,
}
