import type { EntryView, RenderContext } from '@nilpress/core'
import { mediaOf, str } from '../util'

/** A project in a list: its cover, title and summary, linking to its page. */
export function ProjectCard({ ctx, project }: { ctx: RenderContext; project: EntryView }) {
  const cover = mediaOf(project.fields.cover)
  const href = ctx.url('projects:item', { slug: str(project.fields.slug) })
  return (
    <article class="card">
      {cover !== null ? (
        <div class="card-media">
          {ctx.img(cover, { sizes: '(min-width: 48rem) 33vw, 100vw', alt: '' })}
        </div>
      ) : null}
      <h3>
        <a href={href}>{str(project.fields.title)}</a>
      </h3>
      <p>{str(project.fields.summary)}</p>
    </article>
  )
}
