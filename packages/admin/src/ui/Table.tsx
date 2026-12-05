import type { ComponentChildren, JSX, VNode } from 'preact'
import { useNarrow } from './media'

export type Column<Row> = {
  key: string
  header: string
  /** The cell; the first column is the row's title. */
  render: (row: Row) => ComponentChildren
  /** Class for the cell on desktop (e.g. `t-meta`, `t-cat`). */
  class?: string
  /** The column that absorbs extra width on wide screens (default: the first); the others fit their content. */
  main?: boolean
  /** Hide this column in the phone list. */
  hideOnPhone?: boolean
  /** In the phone list, name the cell for screen readers only (its content says what it is). */
  quietLabel?: boolean
}

function cellClass<Row>(c: Column<Row>, i: number, body = false): string | undefined {
  const main = c.main ?? i === 0
  const parts = [
    body && i === 0 ? 't-title' : '',
    main ? 't-main' : '',
    body && i === 0 ? '' : (c.class ?? ''),
  ].filter((p) => p !== '')
  return parts.length === 0 ? undefined : parts.join(' ')
}

/** A table; below 768px a list of rows, each cell labelled with its header. */
export function Table<Row>(props: {
  columns: Column<Row>[]
  rows: readonly Row[]
  rowKey: (row: Row) => string
  caption?: string
  /** Extra attributes and handlers of a desktop row (the list quick view's selection). */
  rowAttrs?: (row: Row) => JSX.HTMLAttributes<HTMLTableRowElement>
}): VNode {
  const narrow = useNarrow()
  if (narrow) {
    return (
      <ul class="table-list">
        {props.rows.map((row) => (
          <li key={props.rowKey(row)}>
            {props.columns
              .filter((c) => c.hideOnPhone !== true)
              .map((c, i) => (
                <div key={c.key} class={i === 0 ? 't-title' : c.class}>
                  {i > 0 && (
                    <span class={c.quietLabel === true ? 'sr' : 'table-list__label'}>
                      {c.header}
                    </span>
                  )}
                  {c.render(row)}
                </div>
              ))}
          </li>
        ))}
      </ul>
    )
  }
  return (
    <table class="table">
      {props.caption !== undefined && <caption class="sr">{props.caption}</caption>}
      <thead>
        <tr>
          {props.columns.map((c, i) => (
            <th key={c.key} scope="col" class={cellClass(c, i)}>
              {c.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {props.rows.map((row) => (
          <tr key={props.rowKey(row)} {...props.rowAttrs?.(row)}>
            {props.columns.map((c, i) => (
              <td key={c.key} class={cellClass(c, i, true)}>
                {c.render(row)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}
