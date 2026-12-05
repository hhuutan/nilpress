import type { RenderContext } from '@nilpress/core'

/** Newer/older links for a paginated list (`?page=N`), nothing when there is one page. */
export function Pagination({
  ctx,
  page,
  hasNext,
}: {
  ctx: RenderContext
  page: number
  hasNext: boolean
}) {
  if (page <= 1 && !hasNext) return null
  const base = ctx.url(ctx.route.key)
  const href = (n: number) => (n <= 1 ? base : `${base}?page=${n}`)
  return (
    <nav class="pagination" aria-label={ctx.t('pagination')}>
      {page > 1 ? (
        <a rel="prev" href={href(page - 1)}>
          {ctx.t('prev')}
        </a>
      ) : (
        <span />
      )}
      {hasNext ? (
        <a rel="next" href={href(page + 1)}>
          {ctx.t('next')}
        </a>
      ) : (
        <span />
      )}
    </nav>
  )
}
