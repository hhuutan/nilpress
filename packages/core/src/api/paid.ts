import type { ResolvedConfig } from '../content/resolve'
import { ApiError } from './errors'

/** Refuses a feature that only the paid plan supports: a 409 `paid_plan_required` on free. */
export function requirePaid(config: Pick<ResolvedConfig, 'platform'>, feature: string): void {
  if (config.platform === 'paid') return
  throw new ApiError(
    'paid_plan_required',
    `${feature} needs platform: 'paid' (see docs/free-plan.md#paid-only)`,
  )
}
