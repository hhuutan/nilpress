import { can as coreCan, permissionIssue } from '@nilpress/core/shared'

const principal = (granted: readonly string[]) => ({
  kind: 'user' as const,
  id: '',
  permissions: new Set(granted),
})

/**
 * Whether a role holding `granted` holds `permission`. This is core's `can()`, so `*.read`
 * covers two-segment permissions only and never `forms.<name>.read`.
 */
export function holds(granted: readonly string[], permission: string): boolean {
  return coreCan(principal(granted), permission)
}

/** The grammar error for text typed into the permission list, or null when it is valid. */
export function grammarError(text: string): 'pattern' | 'max_length' | null {
  return permissionIssue(text)
}

const isWildcard = (p: string) => p.includes('*')

/**
 * Ticks or unticks `permission`. Unticking one that a wildcard grants replaces that wildcard by
 * the known permissions it covered, minus this one. When every known permission of an area is
 * ticked, the area collapses to its `<area>.*` chip (media only, as the picker offers it).
 */
export function toggle(
  list: readonly string[],
  permission: string,
  on: boolean,
  known: readonly string[],
): string[] {
  let next = [...list]
  if (on) {
    if (!holds(next, permission)) next.push(permission)
  } else {
    const concrete = known.filter((k) => !isWildcard(k) && k !== permission)
    const out: string[] = []
    for (const entry of next) {
      if (entry === permission) continue
      if (isWildcard(entry) && holds([entry], permission)) {
        for (const k of concrete) if (holds([entry], k) && !out.includes(k)) out.push(k)
        continue
      }
      out.push(entry)
    }
    next = out
  }
  return collapseMedia(next, known)
}

function collapseMedia(list: string[], known: readonly string[]): string[] {
  const media = known.filter((k) => k.startsWith('media.') && !isWildcard(k))
  if (media.length === 0 || list.includes('media.*')) return list
  if (!media.every((m) => list.includes(m))) return list
  const at = list.findIndex((p) => media.includes(p))
  const out = list.filter((p) => !media.includes(p))
  out.splice(at, 0, 'media.*')
  return out
}
