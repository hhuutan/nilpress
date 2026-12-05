import type { AdminCollection } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useEffect, useId, useState } from 'preact/hooks'
import { ApiFailure, del, get, patch } from '../lib/api'
import { dateTime } from '../lib/format'
import { label, t } from '../lib/i18n'
import { can } from '../lib/perms'
import { Link } from '../lib/router'
import { schema } from '../lib/session'
import { nfc } from '../lib/text'
import { Button, Dialog, Drawer, EmptyState, Icon, PageLoading, showToast } from '../ui'
import { type MediaItem, useMediaIndex } from './mediaIndex'
import { Thumb } from './Thumb'
import { UploadQueue } from './UploadQueue'
import { useDebounced, useMediaList } from './useMediaList'
import { contentLocales, formatBytes, languageName } from './util'

type Usage = { collection: string; entryId: string }
type Kind = 'image' | 'file' | undefined

const KINDS: { key: string; kind: Kind; label: string }[] = [
  { key: 'all', kind: undefined, label: 'media.kind_all' },
  { key: 'image', kind: 'image', label: 'media.kind_images' },
  { key: 'file', kind: 'file', label: 'media.kind_files' },
]

/** The content languages (of the site) in which an image has no alt text. */
function missingAlt(item: MediaItem, locales: string[]): string[] {
  return locales.filter((l) => (item.alt[l] ?? '').trim() === '')
}

function AltWarning(props: { item: MediaItem }): VNode | null {
  const { item } = props
  if (item.kind !== 'image') return null
  const locales = contentLocales()
  const missing = missingAlt(item, locales)
  if (missing.length === 0) return null
  const text =
    missing.length === locales.length
      ? t('media.alt_none')
      : t('media.alt_none_in', { language: missing.map((l) => l.toUpperCase()).join(', ') })
  return (
    <span class="warn">
      <Icon name="alert" small />
      {text}
    </span>
  )
}

function dimensions(item: MediaItem): string {
  if (item.kind === 'image' && item.width !== null && item.height !== null) {
    return `${item.width} × ${item.height}`
  }
  const ext = item.filename.split('.').pop()?.toUpperCase() ?? ''
  return `${ext} · ${formatBytes(item.size)}`
}

/** Titles of the entries in a usage list, one read per collection. */
function useEntryTitles(usage: Usage[]): Record<string, string> {
  const [titles, setTitles] = useState<Record<string, string>>({})
  const key = usage.map((u) => `${u.collection}:${u.entryId}`).join(',')
  useEffect(() => {
    let live = true
    const byCollection = new Map<string, string[]>()
    for (const u of usage)
      byCollection.set(u.collection, [...(byCollection.get(u.collection) ?? []), u.entryId])
    for (const [name, ids] of byCollection) {
      const col = schema.value?.collections.find((c) => c.name === name)
      if (col === undefined) continue
      const field = col.titleField ?? 'title'
      get<{ items: { id: string; fields: Record<string, unknown> }[] }>(
        `/collections/${encodeURIComponent(name)}`,
        { ids: ids.join(','), limit: ids.length, version: 'draft' },
      )
        .then((page) => {
          if (!live) return
          setTitles((prev) => {
            const next = { ...prev }
            for (const item of page.items) {
              const v = item.fields[field]
              if (typeof v === 'string' && v !== '') next[`${name}:${item.id}`] = v
            }
            return next
          })
        })
        .catch(() => {
          // Titles are decoration: the collection name and the id still show.
        })
    }
    return () => {
      live = false
    }
  }, [key])
  return titles
}

function UsageList(props: { usage: Usage[] }): VNode {
  const titles = useEntryTitles(props.usage)
  return (
    <ul class="usage">
      {props.usage.map((u) => {
        const col: AdminCollection | undefined = schema.value?.collections.find(
          (c) => c.name === u.collection,
        )
        const text = titles[`${u.collection}:${u.entryId}`] ?? u.entryId
        return (
          <li key={`${u.collection}:${u.entryId}`}>
            {col === undefined || col.builtin !== null ? (
              <span>{text}</span>
            ) : (
              <Link to={`/content/${u.collection}/${u.entryId}`}>{text}</Link>
            )}
            <span class="muted">{col === undefined ? u.collection : label(col.label)}</span>
          </li>
        )
      })}
    </ul>
  )
}

function AltFields(props: { item: MediaItem; onSaved: (item: MediaItem) => void }): VNode {
  const { item } = props
  const locales = contentLocales()
  const base = useId()
  const editable = can('media.update')
  const [values, setValues] = useState<Record<string, string>>(item.alt)
  const [saved, setSaved] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const save = async () => {
    const alt = Object.fromEntries(locales.map((l) => [l, nfc(values[l] ?? '').trim()]))
    if (locales.every((l) => (alt[l] ?? '') === (item.alt[l] ?? ''))) return
    setBusy(true)
    try {
      const updated = await patch<MediaItem>(`/media/${item.id}`, { alt })
      setValues(updated.alt)
      setSaved(updated.updatedAt)
      props.onSaved(updated)
    } catch (error) {
      showToast({
        kind: 'error',
        message:
          error instanceof ApiFailure && error.status === 403
            ? t('error.forbidden')
            : t('error.generic'),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section>
      <h3 class="block-title">{t('media.alt_title')}</h3>
      <p class="hint">{t('media.alt_hint')}</p>
      {locales.map((l) => {
        const empty = (values[l] ?? '').trim() === ''
        return (
          <div class="field" key={l}>
            <label class="label" for={`${base}-${l}`}>
              {languageName(l)}{' '}
              {empty ? (
                <span class="tag tag--warn">{t('media.alt_missing')}</span>
              ) : (
                saved !== null &&
                (item.alt[l] ?? '') === (values[l] ?? '') && (
                  <span class="saved-ind">
                    <Icon name="check" />
                    {t('media.alt_saved')}
                  </span>
                )
              )}
            </label>
            <input
              class="input"
              id={`${base}-${l}`}
              lang={l}
              value={values[l] ?? ''}
              readOnly={!editable}
              disabled={busy}
              placeholder={t('media.alt_placeholder')}
              onInput={(e) =>
                setValues((prev) => ({ ...prev, [l]: (e.currentTarget as HTMLInputElement).value }))
              }
              onBlur={() => void save()}
            />
          </div>
        )
      })}
    </section>
  )
}

/** The detail drawer: preview, alt per language, usage, download and delete. */
function MediaDetail(props: {
  item: MediaItem
  onClose: () => void
  onChanged: (item: MediaItem) => void
  onDeleted: (id: string) => void
}): VNode {
  const { item } = props
  const index = useMediaIndex()
  const [usage, setUsage] = useState<Usage[] | null>(null)
  const [blocked, setBlocked] = useState<Usage[] | null>(null)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    let live = true
    setUsage(null)
    get<MediaItem & { usage: Usage[] }>(`/media/${item.id}`)
      .then((full) => live && setUsage(full.usage))
      .catch(() => live && setUsage([]))
    return () => {
      live = false
    }
  }, [item.id])

  const remove = async (force: boolean) => {
    setDeleting(true)
    try {
      await del(`/media/${item.id}`, force ? { force: 1 } : undefined)
      showToast({ kind: 'success', message: t('media.deleted', { name: item.filename }) })
      props.onDeleted(item.id)
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 409) {
        const found = (error.details as { usage?: Usage[] } | undefined)?.usage
        setBlocked(found ?? usage ?? [])
      } else {
        setBlocked(null)
        showToast({
          kind: 'error',
          message:
            error instanceof ApiFailure && error.status === 403
              ? t('error.forbidden')
              : t('error.generic'),
        })
      }
    } finally {
      setDeleting(false)
    }
  }

  const sizes = item.variants.map((v) => v.width).join(', ')
  const isImage = item.kind === 'image'
  const countKey = usage === null ? null : usage.length === 0 ? 'media.used_none' : 'media.used_in'
  return (
    <>
      <Drawer
        dock
        title={item.filename}
        onClose={props.onClose}
        footer={
          <>
            <a class="btn" href={item.url} download={item.filename}>
              <Icon name="download" />
              {t('media.download')}
            </a>
            {can('media.delete') && (
              <Button variant="danger" disabled={deleting} onClick={() => void remove(false)}>
                <Icon name="trash" />
                {t('media.delete')}
              </Button>
            )}
          </>
        }
      >
        {isImage ? (
          <img class="preview-img" src={item.url} alt="" />
        ) : (
          <Thumb item={item} class="preview-img" />
        )}
        <dl class="dl">
          <dt>{t('media.size')}</dt>
          <dd>
            {isImage && item.width !== null && item.height !== null
              ? t('media.size_image', {
                  width: item.width,
                  height: item.height,
                  count: item.variants.length,
                  sizes,
                  bytes: formatBytes(item.size),
                })
              : `${item.mime} · ${formatBytes(item.size)}`}
          </dd>
          <dt>{t('media.uploaded')}</dt>
          <dd>{dateTime(item.createdAt)}</dd>
          <dt>{t('media.address')}</dt>
          <dd class="mono">{item.url}</dd>
        </dl>
        {isImage && (
          <AltFields
            key={item.id}
            item={item}
            onSaved={(updated) => {
              index.add([updated])
              props.onChanged(updated)
            }}
          />
        )}
        <section>
          {countKey !== null && usage !== null && (
            <h3 class="block-title">{t(countKey, { count: usage.length })}</h3>
          )}
          {usage !== null && usage.length > 0 && <UsageList usage={usage} />}
        </section>
      </Drawer>
      {blocked !== null && (
        <Dialog
          title={t(isImage ? 'media.in_use_image' : 'media.in_use_file')}
          onClose={() => setBlocked(null)}
          footer={
            <>
              <Button onClick={() => setBlocked(null)}>
                {t(isImage ? 'media.keep_image' : 'media.keep_file')}
              </Button>
              <Button variant="danger" disabled={deleting} onClick={() => void remove(true)}>
                {t('media.delete_anyway')}
              </Button>
            </>
          }
        >
          <p>{t('media.in_use_body')}</p>
          <UsageList usage={blocked} />
          <p class="muted">{t('media.delete_final')}</p>
        </Dialog>
      )}
    </>
  )
}

/** The media library screen: grid, search, kind filter, upload and the detail drawer. */
export function MediaLibrary(): VNode {
  const index = useMediaIndex()
  const [kind, setKind] = useState<Kind>(undefined)
  const [q, setQ] = useState('')
  const [uploading, setUploading] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const list = useMediaList(kind, useDebounced(q.trim()))
  const searchId = useId()
  const open = list.items.find((i) => i.id === openId)

  return (
    <main id="main">
      <header class="page-head">
        <div>
          <h1 class="page-title">{t('nav.media')}</h1>
          <p class="page-sub">{t('media.subtitle')}</p>
        </div>
        {can('media.upload') && (
          <div class="actions">
            <Button variant="primary" onClick={() => setUploading(true)}>
              <Icon name="upload" />
              {t('media.upload')}
            </Button>
          </div>
        )}
      </header>
      <div class="content">
        {/* biome-ignore lint/a11y/useSemanticElements: the search landmark of a form */}
        <form class="toolbar" role="search" onSubmit={(e) => e.preventDefault()}>
          <div class="search">
            <Icon name="search" />
            <label class="sr" for={searchId}>
              {t('media.search')}
            </label>
            <input
              class="input"
              id={searchId}
              type="search"
              placeholder={t('media.search_placeholder')}
              value={q}
              onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          <fieldset class="chips" aria-label={t('media.kind')}>
            {KINDS.map((k) => (
              <button
                type="button"
                class="chip"
                key={k.key}
                aria-pressed={kind === k.kind}
                onClick={() => setKind(k.kind)}
              >
                {t(k.label)}
              </button>
            ))}
          </fieldset>
        </form>
        {list.loading ? (
          <PageLoading />
        ) : list.failed && list.items.length === 0 ? (
          <EmptyState
            icon="alert"
            title={t('error.generic')}
            action={<Button onClick={list.retry}>{t('media.retry')}</Button>}
          />
        ) : list.items.length === 0 ? (
          <EmptyState
            icon="image"
            title={t(q === '' && kind === undefined ? 'media.empty' : 'media.no_match')}
          >
            {q === '' && kind === undefined ? t('media.empty_hint') : undefined}
          </EmptyState>
        ) : (
          <ul class="media-grid">
            {list.items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  class={`media-card${item.id === openId ? ' is-open' : ''}`}
                  onClick={() => setOpenId(item.id)}
                >
                  <Thumb item={item} />
                  <span class="media-card__name">{item.filename}</span>
                  <span class="media-card__meta">
                    {dimensions(item)}
                    <AltWarning item={item} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {list.hasMore && (
          <div class="load-more">
            <Button disabled={list.loadingMore} onClick={list.loadMore}>
              {t('media.load_more')}
            </Button>
          </div>
        )}
      </div>
      {open !== undefined && (
        <MediaDetail
          key={open.id}
          item={open}
          onClose={() => setOpenId(null)}
          onChanged={list.replace}
          onDeleted={(id) => {
            list.remove(id)
            setOpenId(null)
          }}
        />
      )}
      {uploading && (
        <Dialog
          title={t('media.upload')}
          wide
          onClose={() => setUploading(false)}
          footer={
            <Button variant="primary" onClick={() => setUploading(false)}>
              {t('media.done')}
            </Button>
          }
        >
          <UploadQueue
            kind="any"
            onUploaded={(item) => {
              index.add([item])
              list.prepend(item)
            }}
            onUpdated={(item) => {
              index.add([item])
              list.replace(item)
            }}
          />
        </Dialog>
      )}
    </main>
  )
}
