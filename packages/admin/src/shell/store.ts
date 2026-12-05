import type { AdminDashboard } from '@nilpress/core/shared'
import { signal } from '@preact/signals'
import { get } from '../lib/api'
import { can } from '../lib/perms'
import { schema } from '../lib/session'

/** Entries waiting for review in the collections the caller can publish; null when unknown or none to show. */
export const reviewCount = signal<number | null>(null)
/** Per form name: the submissions in its initial status. */
export const formCounts = signal<Record<string, number>>({})

/**
 * Reloads the Review queue count (`GET /admin/dashboard` → `reviews.total`). Call it after a
 * review or a publish. Failures keep the last number: it is decoration.
 */
export async function refreshReviewCount(): Promise<void> {
  const s = schema.value
  if (s === null || !s.collections.some((c) => can(c.access.publish))) {
    reviewCount.value = null
    return
  }
  try {
    const dashboard = await get<AdminDashboard>('/admin/dashboard')
    reviewCount.value = dashboard.reviews?.total ?? null
  } catch {
    // Keep the last known value.
  }
}

/** Reloads the Forms counts (`GET /forms/:name/counts`, the form's initial status). */
export async function refreshFormCounts(): Promise<void> {
  const forms = schema.value?.forms ?? []
  const entries = await Promise.all(
    forms.map(async (form) => {
      try {
        const counts = await get<Record<string, number>>(
          `/forms/${encodeURIComponent(form.name)}/counts`,
        )
        return [form.name, counts[form.initialStatus] ?? 0] as const
      } catch {
        return null
      }
    }),
  )
  const next: Record<string, number> = { ...formCounts.value }
  for (const entry of entries) if (entry !== null) next[entry[0]] = entry[1]
  formCounts.value = next
}

/** Loads every count the navigation shows. Called once the session is loaded. */
export function loadShellCounts(): Promise<unknown> {
  return Promise.all([refreshReviewCount(), refreshFormCounts()])
}
