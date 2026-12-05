import type { DataLoader, EntryView, RenderContext } from '@nilpress/core'

/**
 * The `contact-info` singleton of the page being rendered. Layouts receive only the render
 * context, so every route's `load` calls `loadContact`, and the footer reads it back here.
 */
const loaded = new WeakMap<RenderContext, EntryView | null>()

/** Load `contact-info` for this render (its cache tag is recorded by the loader). */
export async function loadContact(q: DataLoader, ctx: RenderContext): Promise<void> {
  loaded.set(ctx, await q.singleton('contact-info'))
}

/** The loaded contact details; `null` on pages without a `load` (404, 410) or before publishing. */
export const contactOf = (ctx: RenderContext): EntryView | null => loaded.get(ctx) ?? null
