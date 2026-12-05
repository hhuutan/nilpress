import type { AdminDashboard, EntrySummary } from '@nilpress/core/shared'

const NOW = Date.now()
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const HOUR = 3_600_000

export function entry(id: string, extra: Partial<EntrySummary> = {}): EntrySummary {
  return {
    id,
    collection: 'projects',
    title: `Entry ${id}`,
    slug: `entry-${id}`,
    shared: {},
    status: { en: 'published', vi: 'published' },
    sharedChanged: false,
    updatedAt: ago(2 * HOUR),
    updatedBy: 'u1',
    reviewRequestedAt: null,
    reviewRequestedBy: null,
    ...extra,
  }
}

const submissions: NonNullable<AdminDashboard['submissions']> = [
  {
    form: 'quote',
    initialStatus: 'new',
    total: 2,
    items: [
      {
        id: 's1',
        createdAt: ago(3 * HOUR),
        preview: 'Minh Thu · Kitchen',
        phone: '+84 912 345 678',
        attachments: 3,
      },
      {
        id: 's2',
        createdAt: ago(30 * HOUR),
        preview: 'Daniel · Bathroom',
        phone: null,
        attachments: 0,
      },
    ],
  },
]

/** An owner: every block. */
export const ownerDashboard: AdminDashboard = {
  submissions,
  reviews: {
    total: 1,
    items: [
      entry('r1', {
        title: 'Bathroom refit',
        status: { en: 'draft' },
        reviewRequestedAt: ago(HOUR),
        reviewRequestedBy: 'u2',
      }),
    ],
  },
  sentForReview: { items: [] },
  notLive: {
    items: [
      entry('n1', { title: 'Kitchen renovation', status: { en: 'published', vi: 'changed' } }),
    ],
  },
  recent: { items: [entry('e1', { title: 'Rooftop terrace', updatedBy: 'u2' })] },
  truncated: false,
}

/** An editor without publish: their own review requests replace the review list. */
export const editorDashboard: AdminDashboard = {
  submissions: null,
  reviews: null,
  sentForReview: {
    items: [
      entry('s1', {
        title: 'Loft conversions',
        status: { en: 'changed', vi: 'changed' },
        reviewRequestedAt: ago(HOUR),
        reviewRequestedBy: 'u1',
      }),
    ],
  },
  notLive: { items: [entry('n2', { title: 'Rooftop terrace', status: { en: 'changed' } })] },
  recent: { items: [entry('e2', { title: 'Loft conversions' })] },
  truncated: false,
}

/** Nothing to do, and nothing the caller may see. */
export const quietDashboard: AdminDashboard = {
  submissions: null,
  reviews: null,
  sentForReview: null,
  notLive: null,
  recent: null,
  truncated: false,
}
