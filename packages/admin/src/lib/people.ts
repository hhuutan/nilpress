import { type Signal, signal } from '@preact/signals'
import { get } from './api'

const MAX_IDS = 100
const names = new Map<string, Signal<string | null>>()
const queued = new Set<string>()
const requested = new Set<string>()
let scheduled = false

async function fetchChunk(ids: string[]): Promise<void> {
  try {
    const { items } = await get<{ items: { id: string; name: string }[] }>('/admin/people', {
      ids,
    })
    for (const item of items) {
      const s = names.get(item.id)
      if (s !== undefined) s.value = item.name
    }
  } catch {
    // Names are decoration: leave them null, and let a later call try again.
    for (const id of ids) requested.delete(id)
  }
}

function flush(): void {
  scheduled = false
  const ids = [...queued]
  queued.clear()
  for (let i = 0; i < ids.length; i += MAX_IDS) void fetchChunk(ids.slice(i, i + MAX_IDS))
}

/**
 * The display name of a user id: null until known (or when the user is gone). Ids asked for in
 * the same tick go out as one request; answers are cached for the session.
 */
export function nameOf(id: string): Signal<string | null> {
  let s = names.get(id)
  if (s === undefined) {
    s = signal<string | null>(null)
    names.set(id, s)
  }
  if (!requested.has(id)) {
    requested.add(id)
    queued.add(id)
    if (!scheduled) {
      scheduled = true
      queueMicrotask(flush)
    }
  }
  return s
}
