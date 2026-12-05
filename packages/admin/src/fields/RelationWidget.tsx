import type { AdminField } from '@nilpress/core/shared'
import { useEffect, useId, useRef, useState } from 'preact/hooks'
import { get } from '../lib/api'
import { t } from '../lib/i18n'
import { can } from '../lib/perms'
import { schema } from '../lib/session'
import { Button, Field, Icon } from '../ui'
import { hintOf, labelOf } from './common'
import { RowActions } from './RowActions'
import type { WidgetProps } from './registry'

const PAGE = 20
const DEBOUNCE_MS = 300

type Item = { id: string; fields: Record<string, unknown> }
type Page = { items: Item[] }

/** Which reads and searches the target collection allows this user. */
function targetOf(field: AdminField): { draft: boolean; searchable: boolean; titleField: string } {
  const col = schema.value?.collections.find((c) => c.name === field.to)
  return {
    draft: col !== undefined && (can(col.access.update) || can(col.access.publish)),
    searchable: col?.searchable === true,
    titleField: col?.titleField ?? 'title',
  }
}

/** Lists, searches and picks entries of the target collection; ordered when `many`. */
export function RelationWidget(props: WidgetProps) {
  const { field, value, onChange, error, disabled, locale } = props
  const many = field.many === true
  const to = field.to ?? ''
  const target = targetOf(field)
  const ids: string[] = many
    ? Array.isArray(value)
      ? value.filter((v): v is string => typeof v === 'string')
      : []
    : typeof value === 'string' && value !== ''
      ? [value]
      : []

  const base = useId()
  const [titles, setTitles] = useState<Record<string, string>>({})
  const [options, setOptions] = useState<Item[]>([])
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(-1)
  const [more, setMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const titleOf = (item: Item): string => {
    const v = item.fields[target.titleField]
    return typeof v === 'string' && v !== '' ? v : item.id
  }
  const remember = (items: Item[]) =>
    setTitles((prev) => {
      const next = { ...prev }
      for (const item of items) next[item.id] = titleOf(item)
      return next
    })

  const read = (extra: Record<string, string | number | undefined>) => {
    const query: Record<string, string | number | undefined> = {
      locale,
      version: target.draft ? 'draft' : undefined,
      ...extra,
    }
    return get<Page>(`/collections/${encodeURIComponent(to)}`, query)
  }

  // Titles of the selected ids: one request for those not known yet.
  const missing = ids.filter((id) => !(id in titles))
  const missingKey = missing.join(',')
  useEffect(() => {
    if (missingKey === '') return
    let live = true
    read({ ids: missingKey, limit: missingKey.split(',').length })
      .then((page) => {
        if (!live) return
        remember(page.items)
        // An id the server did not return keeps showing as its id.
        setTitles((prev) => {
          const next = { ...prev }
          for (const id of missingKey.split(',')) if (!(id in next)) next[id] = id
          return next
        })
      })
      .catch(() => {
        if (live) {
          setTitles((prev) => {
            const next = { ...prev }
            for (const id of missingKey.split(',')) if (!(id in next)) next[id] = id
            return next
          })
        }
      })
    return () => {
      live = false
    }
  }, [missingKey, to, locale])

  const load = (q: string, offset: number) => {
    const mine = ++seq.current
    setLoading(true)
    read({
      limit: PAGE,
      offset: offset === 0 ? undefined : offset,
      q: target.searchable && q !== '' ? q : undefined,
    })
      .then((page) => {
        if (mine !== seq.current) return
        remember(page.items)
        setOptions((prev) => (offset === 0 ? page.items : [...prev, ...page.items]))
        setMore(page.items.length === PAGE)
      })
      .catch(() => {
        if (mine === seq.current && offset === 0) setOptions([])
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false)
      })
  }
  useEffect(() => () => clearTimeout(timer.current), [])

  const visible = options
    .filter((o) => !ids.includes(o.id))
    .filter(
      (o) =>
        target.searchable ||
        query === '' ||
        titleOf(o).toLocaleLowerCase().includes(query.toLocaleLowerCase()),
    )

  const pick = (item: Item) => {
    remember([item])
    setOpen(false)
    setQuery('')
    setActive(-1)
    onChange(many ? [...ids, item.id] : item.id)
  }

  const onInput = (text: string) => {
    setQuery(text)
    setActive(-1)
    setOpen(true)
    if (!target.searchable) return
    clearTimeout(timer.current)
    timer.current = setTimeout(() => load(text, 0), DEBOUNCE_MS)
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      setActive((i) => Math.min(i + 1, visible.length - 1 + (showMore ? 1 : 0)))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      const item = visible[active]
      if (open && item !== undefined) {
        e.preventDefault()
        pick(item)
      } else if (open && showMore && active === visible.length) {
        e.preventDefault()
        load(query, options.length)
      }
    } else if (e.key === 'Escape' && open) {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
    }
  }

  const move = (i: number, by: number) => {
    const copy = [...ids]
    const [id] = copy.splice(i, 1)
    if (id !== undefined) copy.splice(i + by, 0, id)
    onChange(copy)
  }

  const showMore = more && !loading
  const showCombobox = many || ids.length === 0
  const listId = `${base}-list`
  const optionId = (i: number) => `${base}-opt-${i}`

  return (
    <Field label={labelOf(field)} required={field.required} hint={hintOf(field)} error={error}>
      {({ id, describedBy, invalid }) => (
        <>
          {ids.length > 0 && (
            <ul
              class="list-edit"
              id={many ? undefined : id}
              role={many ? undefined : 'group'}
              aria-label={many ? undefined : labelOf(field)}
              aria-describedby={many ? undefined : describedBy}
            >
              {ids.map((rid, i) => (
                <li key={rid}>
                  <span class="list-edit__text">{titles[rid] ?? t('common.loading')}</span>
                  {many ? (
                    <RowActions
                      name={titles[rid] ?? rid}
                      index={i}
                      count={ids.length}
                      disabled={disabled}
                      onMove={(by) => move(i, by)}
                      onRemove={() => onChange(ids.filter((x) => x !== rid))}
                    />
                  ) : (
                    <Button
                      variant="ghost"
                      icon
                      aria-label={t('list.remove_named', { title: titles[rid] ?? rid })}
                      disabled={disabled}
                      onClick={() => onChange(null)}
                    >
                      <Icon name="x" />
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {showCombobox && (
            <div class="combo">
              <input
                class="input"
                id={id}
                role="combobox"
                aria-expanded={open ? 'true' : 'false'}
                aria-controls={listId}
                aria-autocomplete="list"
                aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
                aria-invalid={invalid ? 'true' : undefined}
                aria-describedby={describedBy}
                autocomplete="off"
                placeholder={t(many ? 'relation.add' : 'relation.choose')}
                value={query}
                disabled={disabled}
                onFocus={() => {
                  setOpen(true)
                  if (options.length === 0) load('', 0)
                }}
                onBlur={() => setOpen(false)}
                onInput={(e) => onInput(e.currentTarget.value)}
                onKeyDown={onKey}
              />
              {open && (
                <div
                  class="menu combo__list"
                  id={listId}
                  role="listbox"
                  aria-label={labelOf(field)}
                >
                  {visible.map((item, i) => (
                    <div
                      key={item.id}
                      id={optionId(i)}
                      role="option"
                      tabIndex={-1}
                      class="menu__item"
                      aria-selected={i === active ? 'true' : 'false'}
                      onMouseDown={(e) => {
                        e.preventDefault()
                        pick(item)
                      }}
                    >
                      {titleOf(item)}
                    </div>
                  ))}
                  {visible.length === 0 && !loading && (
                    <div class="menu__item muted">{t('relation.empty')}</div>
                  )}
                  {showMore && (
                    <div
                      id={optionId(visible.length)}
                      role="option"
                      tabIndex={-1}
                      class="menu__item"
                      aria-selected={active === visible.length ? 'true' : 'false'}
                      onMouseDown={(e) => {
                        e.preventDefault()
                        load(query, options.length)
                      }}
                    >
                      {t('relation.more')}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </Field>
  )
}
