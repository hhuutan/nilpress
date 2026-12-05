import type { AdminCollection, AdminField } from '@nilpress/core/shared'
import { foldText, richTextToPlainText, summarize } from '@nilpress/core/shared'
import type { VNode } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { FieldRenderer } from '../fields'
import { hintOf, labelOf, useComposing } from '../fields/common'
import { get } from '../lib/api'
import { t } from '../lib/i18n'
import { languageName } from '../lib/language'
import { Link } from '../lib/router'
import { bootstrap } from '../lib/session'
import { initials, nfc } from '../lib/text'
import { collectMediaIds, type MediaItem, useMediaIndex } from '../media/mediaIndex'
import { Field, Icon } from '../ui'
import type { Values } from './editorModel'

/** The lengths search engines usually show; going over only turns the counter amber. */
export const TITLE_LIMIT = 60
export const DESCRIPTION_LIMIT = 160
const DUPLICATE_DELAY = 400
const MAX_DUPLICATES = 3

const MORE = new Set(['share_image', 'canonical', 'noindex'])

type Scope = Record<string, unknown>

const isObject = (v: unknown): v is Scope =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** A share image as the public API returns it (`MediaRef`): only what the preview needs. */
type ImageRef = { url: string; variants?: { width: number; url: string }[] }

/** What the live site settings say about the page title, description and share image. */
type SiteView =
  | { template: string | null; name: string; description: string; image: ImageRef | null }
  | 'failed'
  | null

const isImageRef = (v: unknown): v is ImageRef => isObject(v) && str(v.url) !== ''

/** One entry whose title equals this one's, in the same language. */
type Duplicate = { id: string; title: string }

/**
 * What the search appearance of an entry needs from the server, shared by the "Search appearance"
 * section of each language and the preview column: the live site settings per language (loaded
 * once a language is first shown) and the duplicate titles of the language on screen.
 */
export type SeoData = {
  site: (locale: string) => SiteView
  duplicates: (locale: string) => Duplicate[]
}

/** The title a reader sees for an entry in a language: `seo.title`, else the title field. */
function titleOf(col: AdminCollection, fields: Scope): string {
  const seo = fields.seo
  const typed = isObject(seo) ? str(seo.title) : ''
  return typed || (col.titleField === null ? '' : str(fields[col.titleField]))
}

/** The entry's own title in a language (the title field, localized or shared). */
function entryTitleOf(col: AdminCollection, values: Values, locale: string): string {
  if (col.titleField === null) return ''
  const f = col.fields.find((x) => x.name === col.titleField)
  return str(f?.localized ? values.locales[locale]?.[col.titleField] : values.data[col.titleField])
}

/** The page title in a language: the typed `seo.title`, else the entry's title. */
function pageTitleOf(col: AdminCollection, values: Values, locale: string): string {
  const own = values.locales[locale]?.seo
  return (isObject(own) ? str(own.title) : '') || entryTitleOf(col, values, locale)
}

/**
 * Loads the site settings of `locale` (the language on screen) once, from the public live read of
 * the `site` singleton (readable by everyone, so an editor without `settings.manage` gets it too);
 * on any failure the preview shows the bare title. Looks for other entries whose title in `locale`
 * equals this one's: core's plain list searches drafts (`version=draft`) per language and returns
 * that language's values, so `seo.title` and the title field are compared as readers see them.
 * Debounced; the first 100 matches are checked. Nothing is asked while `enabled` is false.
 */
export function useSeoData(
  col: AdminCollection,
  entryId: string | null,
  values: Values,
  locale: string,
  enabled: boolean,
): SeoData {
  const [sites, setSites] = useState<Record<string, SiteView>>({})
  const loaded = sites[locale] !== undefined
  useEffect(() => {
    if (!enabled || loaded) return
    let current = true
    const keep = (view: SiteView) => {
      if (current) setSites((prev) => ({ ...prev, [locale]: view }))
    }
    get<{ fields?: Scope }>('/singletons/site', { locale }, { holdOn401: false })
      .then((page) => {
        const fields = page.fields ?? {}
        const template = str(fields.title_template)
        keep({
          template: template.includes('%s') ? template : null,
          name: str(fields.name) || (bootstrap.value?.site.name ?? ''),
          description: str(fields.description),
          image: isImageRef(fields.share_image) ? fields.share_image : null,
        })
      })
      .catch((error: { status?: number }) => {
        // A site never published has no live view: the default template applies.
        keep(
          error.status === 404
            ? {
                template: null,
                name: bootstrap.value?.site.name ?? '',
                description: '',
                image: null,
              }
            : 'failed',
        )
      })
    return () => {
      current = false
    }
  }, [locale, enabled, loaded])

  const title = pageTitleOf(col, values, locale)
  const [found, setFound] = useState<{ locale: string; hits: Duplicate[] }>({ locale, hits: [] })
  useEffect(() => {
    if (!enabled || !col.searchable || title === '') {
      setFound({ locale, hits: [] })
      return
    }
    let current = true
    const timer = setTimeout(() => {
      get<{ items: Listed[] }>(
        `/collections/${encodeURIComponent(col.name)}`,
        { locale, version: 'draft', q: title, limit: 100, count: false },
        { holdOn401: false },
      )
        .then((page) => {
          if (!current) return
          const same = foldText(title)
          const hits: Duplicate[] = []
          for (const e of page.items) {
            // A page shown through a language fallback is not a title in this language.
            if (e.id === entryId || e.locale !== locale) continue
            const other = titleOf(col, e.fields)
            if (other !== '' && foldText(other) === same) hits.push({ id: e.id, title: other })
          }
          setFound({ locale, hits })
        })
        .catch(() => {
          if (current) setFound({ locale, hits: [] })
        })
    }, DUPLICATE_DELAY)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [col.name, col.searchable, entryId, locale, title, enabled])

  return {
    site: (l) => sites[l] ?? null,
    duplicates: (l) => (found.locale === l ? found.hits : []),
  }
}

/** One entry of the plain per-language list (`fields` hold that language's values). */
type Listed = { id: string; locale: string; fields: Scope }

/** The plain text of a textarea or rich-text value; '' for anything else. */
function plainText(field: AdminField, value: unknown): string {
  if (field.kind === 'textarea') return typeof value === 'string' ? value : ''
  if (field.kind !== 'richText' || !isObject(value)) return ''
  try {
    return richTextToPlainText(value.doc as never)
  } catch {
    return ''
  }
}

/** The first non-empty textarea or rich-text field, summarized (the server's own fallback). */
function fallbackDescription(col: AdminCollection, values: Values, locale: string): string {
  for (const field of col.fields) {
    if (field.name === 'seo' || (field.kind !== 'textarea' && field.kind !== 'richText')) continue
    const scope = field.localized ? values.locales[locale] : values.data
    const text = summarize(plainText(field, scope?.[field.name]))
    if (text !== '') return text
  }
  return ''
}

/** Ids of image nodes in a rich-text value that carry their own alt text. */
function nodesWithAlt(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const child of node) nodesWithAlt(child, out)
    return
  }
  if (!isObject(node)) return
  if (node.type === 'image' && typeof node.mediaId === 'string' && str(node.alt) !== '') {
    out.add(node.mediaId)
  }
  for (const child of Object.values(node)) if (typeof child === 'object') nodesWithAlt(child, out)
}

function SeoText(props: {
  field: AdminField
  value: string
  onChange: (v: string) => void
  limit: number
  placeholder?: string | undefined
  hint?: string | undefined
  error: string | null
  disabled: boolean
  rows?: number
}): VNode {
  const { field, value, limit } = props
  const { shown, handlers } = useComposing(value, (raw) => props.onChange(nfc(raw)))
  const length = nfc(shown).length
  return (
    <Field
      label={labelOf(field)}
      hint={props.hint}
      error={props.error}
      counter={`${length} / ${limit}`}
      counterWarn={length > limit}
    >
      {({ id, describedBy, invalid }) =>
        props.rows === undefined ? (
          <input
            class="input"
            id={id}
            type="text"
            value={shown}
            placeholder={props.placeholder}
            disabled={props.disabled}
            aria-invalid={invalid ? 'true' : undefined}
            aria-describedby={describedBy}
            {...handlers}
          />
        ) : (
          <textarea
            class="textarea"
            id={id}
            rows={props.rows}
            value={shown}
            placeholder={props.placeholder}
            disabled={props.disabled}
            aria-invalid={invalid ? 'true' : undefined}
            aria-describedby={describedBy}
            {...handlers}
          />
        )
      }
    </Field>
  )
}

/** The smallest image variant at least 480px wide (else the largest), else the file itself. */
function previewSrc(image: ImageRef): string {
  const variants = [...(image.variants ?? [])].sort((a, b) => a.width - b.width)
  return (variants.find((v) => v.width >= 480) ?? variants.at(-1))?.url ?? image.url
}

/** Where the image of a shared link comes from, as the site's `og:image` resolves it. */
type ShareFrom = 'own' | 'photo' | 'site' | 'none'

type Warning =
  | { kind: 'long'; n: number }
  | { kind: 'none' }
  | { kind: 'dup'; items: Duplicate[] }
  | { kind: 'alt'; n: number }

/** Everything the search-result preview, its warnings and the share card show in a language. */
type SeoView = {
  siteName: string
  /** The `<title>`: the page title through the site's template. */
  shownTitle: string
  /** The page title before the template (`og:title`); '' when there is none. */
  pageTitle: string
  entryTitle: string
  titleHint: string | undefined
  typedDesc: string
  /** The description readers get: typed, else the first text field summarized. */
  shownDesc: string
  /** The description of a shared link: `shownDesc`, else the site's. */
  shareDesc: string
  address: string
  warnings: Warning[]
  share: { from: ShareFrom; src: string | null }
}

/** The first image of the entry's first `image`/`images` field that has one (core's order). */
function firstPhoto(col: AdminCollection, values: Values, locale: string): string | null {
  for (const field of col.fields) {
    if (field.kind !== 'image' && field.kind !== 'images') continue
    const value = (field.localized ? values.locales[locale] : values.data)?.[field.name]
    const first = field.kind === 'images' && Array.isArray(value) ? value[0] : value
    if (typeof first === 'string' && first !== '') return first
  }
  return null
}

/** The search appearance of an entry in a language, from its values and the loaded data. */
function seoView(
  col: AdminCollection,
  locale: string,
  values: Values,
  data: SeoData,
  known: Readonly<Record<string, MediaItem>>,
): SeoView {
  const own = values.locales[locale]?.seo
  const seo = isObject(own) ? own : {}
  const site = data.site(locale)
  const siteObj = site === null || site === 'failed' ? null : site
  const siteName = siteObj?.name ?? bootstrap.value?.site.name ?? ''

  const entryTitle = entryTitleOf(col, values, locale)
  const pageTitle = str(seo.title) || entryTitle
  const shownTitle =
    pageTitle === ''
      ? t('seo.untitled')
      : siteObj === null
        ? pageTitle
        : (siteObj.template ?? (siteName === '' ? '%s' : `%s · ${siteName}`)).replace(
            '%s',
            () => pageTitle,
          )
  // The suffix the template adds after a title ("“ · Site” is added after it").
  const template =
    siteObj === null ? null : (siteObj.template ?? (siteName === '' ? null : `%s · ${siteName}`))
  const suffix = template?.startsWith('%s') ? template.slice(2) : ''

  const typedDesc = typeof seo.description === 'string' ? seo.description : ''
  const shownDesc = summarize(
    typedDesc.trim() === '' ? fallbackDescription(col, values, locale) : typedDesc,
  )
  const siteDesc = siteObj?.description ?? ''

  const slugField = col.fields.find((f) => f.name === col.slugField)
  const slugScope = slugField?.localized ? values.locales[locale] : values.data
  const slug = str(slugScope?.[slugField?.name ?? ''])
  const pattern = col.itemPaths?.[locale]
  const segments =
    pattern === undefined
      ? []
      : pattern
          .replace(':slug', slug === '' ? '…' : slug)
          .split('/')
          .filter(Boolean)

  const withAlt = new Set<string>()
  nodesWithAlt(values.locales[locale], withAlt)
  const scan = col.fields.filter((f) => f.name !== 'seo')
  const noAlt = collectMediaIds(scan, [values.data, values.locales[locale] ?? {}]).filter((id) => {
    const item = known[id]
    return item?.kind === 'image' && (item.alt[locale] ?? '').trim() === '' && !withAlt.has(id)
  })

  const warnings: Warning[] = []
  if (typedDesc.length > DESCRIPTION_LIMIT) warnings.push({ kind: 'long', n: typedDesc.length })
  if (shownDesc === '' && siteDesc === '') warnings.push({ kind: 'none' })
  const duplicates = data.duplicates(locale)
  if (duplicates.length > 0) warnings.push({ kind: 'dup', items: duplicates })
  if (noAlt.length > 0) warnings.push({ kind: 'alt', n: noAlt.length })

  // og:image: the page's share image, else its first photo, else the site's share image.
  const chosen = str(seo.share_image)
  const photo = chosen === '' ? firstPhoto(col, values, locale) : null
  const item = known[chosen || photo || '']
  const share: SeoView['share'] =
    chosen !== ''
      ? { from: 'own', src: item === undefined ? null : previewSrc(item) }
      : photo !== null
        ? { from: 'photo', src: item === undefined ? null : previewSrc(item) }
        : siteObj?.image != null
          ? { from: 'site', src: previewSrc(siteObj.image) }
          : { from: 'none', src: null }

  return {
    siteName,
    shownTitle,
    pageTitle,
    entryTitle,
    titleHint: suffix === '' ? undefined : t('seo.title_hint', { suffix }),
    typedDesc,
    shownDesc,
    shareDesc: shownDesc || siteDesc,
    address: [window.location.host, ...segments].join(' › '),
    warnings,
    share,
  }
}

/** The view of the entry in a language, re-read when the media index learns an item. */
function useSeoView(col: AdminCollection, locale: string, values: Values, data: SeoData): SeoView {
  const known = useMediaIndex().items.value
  return seoView(col, locale, values, data, known)
}

function SeoChecks(props: { view: SeoView; col: AdminCollection; locale: string }): VNode {
  const { view, col } = props
  if (view.warnings.length === 0) {
    return (
      <ul class="seo-checks">
        <li class="ok">
          <Icon name="check" small />
          {t('seo.ok')}
        </li>
      </ul>
    )
  }
  const language = languageName(props.locale)
  const text = (w: Warning): VNode => {
    switch (w.kind) {
      case 'long':
        return (
          <>
            <b>{t('seo.too_long', { n: w.n })}</b> {t('seo.too_long_note')}
          </>
        )
      case 'none':
        return (
          <>
            <b>{t('seo.no_description')}</b> {t('seo.no_description_note')}
          </>
        )
      case 'dup':
        return (
          <>
            <b>{t('seo.duplicate')}</b>{' '}
            {w.items.slice(0, MAX_DUPLICATES).map((d, i) => (
              <span key={d.id}>
                {i > 0 && ', '}
                <Link to={`content/${col.name}/${d.id}`}>{d.title}</Link>
              </span>
            ))}
            . {t('seo.duplicate_note')}
          </>
        )
      case 'alt':
        return (
          <>
            <b>
              {w.n === 1 ? t('seo.alt_one', { language }) : t('seo.alt_many', { n: w.n, language })}
            </b>{' '}
            {t('seo.alt_note')} <Link to="media">{t('seo.alt_add')}</Link>
          </>
        )
    }
  }
  return (
    <ul class="seo-checks" aria-label={t('seo.warnings')}>
      {view.warnings.map((w) => (
        <li key={w.kind}>
          <Icon name="alert" small />
          <span>{text(w)}</span>
        </li>
      ))}
    </ul>
  )
}

/** The search-result preview and its warnings: in "Search appearance", or in the wide column. */
function SeoPreview(props: { view: SeoView; col: AdminCollection; locale: string }): VNode {
  const { view } = props
  return (
    <>
      <fieldset class="serp">
        <legend class="sr">{t('seo.preview')}</legend>
        <div class="serp__site">
          <span class="site-mark" aria-hidden="true">
            {initials(view.siteName)}
          </span>
          <div>
            {view.siteName}
            <div class="serp__url">{view.address}</div>
          </div>
        </div>
        <p class="serp__title">{view.shownTitle}</p>
        {view.shownDesc !== '' && <p class="serp__desc">{view.shownDesc}</p>}
      </fieldset>
      <SeoChecks view={view} col={props.col} locale={props.locale} />
    </>
  )
}

/** The id of the "Search appearance" section of a language (the column's link scrolls to it). */
export const seoSectionId = (locale: string) => `seo-${locale}`

export type SeoPanelProps = {
  col: AdminCollection
  /** The `seo` group field of the collection. */
  group: AdminField
  locale: string
  values: Values
  data: SeoData
  errors: Record<string, string>
  disabled: boolean
  /** False when the preview column shows the preview and warnings instead (wide screens). */
  preview: boolean
  onChange: (value: Scope) => void
}

/**
 * "Search appearance <language>": a search-result preview, length counters and warnings. Nothing
 * here blocks saving. On wide screens the preview and warnings move to `SeoColumn`.
 */
export function SeoPanel(props: SeoPanelProps): VNode {
  const { col, group, locale, values, errors, disabled } = props
  const own = values.locales[locale]?.seo
  const seo = isObject(own) ? own : {}
  // A change can emit twice in one tick: build each emit on the previous one.
  const latest = useRef(seo)
  latest.current = seo
  const emit = (name: string, value: unknown) => {
    latest.current = { ...latest.current, [name]: value }
    props.onChange(latest.current)
  }

  const inner: Record<string, string> = {}
  for (const [key, message] of Object.entries(errors)) {
    if (key.startsWith('seo.')) inner[key.slice(4)] = message
  }
  const fields = group.fields ?? []
  const named = (name: string) => fields.find((f) => f.name === name)
  const titleField = named('title')
  const descField = named('description')
  const hasPhotos = col.fields.some((f) => f.kind === 'image' || f.kind === 'images')
  const moreFields = fields
    .filter((f) => MORE.has(f.name))
    .map((f) => (f.name === 'share_image' && hasPhotos ? { ...f, help: t('seo.share_hint') } : f))

  const view = useSeoView(col, locale, values, props.data)
  const { typedDesc } = view

  const headingId = `seo-h-${locale}`
  return (
    <section
      class={props.preview ? 'seo seo--split' : 'seo'}
      id={seoSectionId(locale)}
      aria-labelledby={headingId}
    >
      <div class="sect__head">
        <h3 class="sect__title" id={headingId}>
          {t('seo.title')}
        </h3>
        <p class="sect__note">{languageName(locale)}</p>
      </div>
      {props.preview && (
        <div class="seo__preview">
          <SeoPreview view={view} col={col} locale={locale} />
        </div>
      )}
      <div class="seo__fields">
        {titleField !== undefined && (
          <SeoText
            field={titleField}
            value={typeof seo.title === 'string' ? seo.title : ''}
            onChange={(v) => emit('title', v)}
            limit={TITLE_LIMIT}
            placeholder={view.entryTitle === '' ? undefined : view.entryTitle}
            hint={view.titleHint ?? hintOf(titleField)}
            error={inner.title ?? null}
            disabled={disabled}
          />
        )}
        {descField !== undefined && (
          <SeoText
            field={descField}
            value={typedDesc}
            onChange={(v) => emit('description', v)}
            limit={DESCRIPTION_LIMIT}
            placeholder={t('seo.description_placeholder')}
            hint={typedDesc === '' ? t('seo.description_hint') : undefined}
            error={inner.description ?? null}
            disabled={disabled}
            rows={3}
          />
        )}
        {moreFields.length > 0 && (
          <details
            class="disclose seo-more"
            open={moreFields.some((f) => inner[f.name] !== undefined) || undefined}
          >
            <summary>
              {t('seo.more')} <span class="muted">{t('seo.more_note')}</span>
              <Icon name="chevron-down" />
            </summary>
            <div class="disclose__body">
              <FieldRenderer
                fields={moreFields}
                values={seo}
                errors={inner}
                locale={locale}
                disabled={disabled}
                onChange={emit}
              />
            </div>
          </details>
        )}
      </div>
    </section>
  )
}

/** Moves to the page title field of a language's "Search appearance" (else its description). */
export function focusSeoFields(locale: string): void {
  const section = document.getElementById(seoSectionId(locale))
  const control = section?.querySelector<HTMLElement>('.seo__fields input, .seo__fields textarea')
  if (control == null) return
  control.scrollIntoView({ block: 'center' })
  control.focus({ preventScroll: true })
}

/**
 * Wide screens (from 1800px), for collections with search appearance: the column between the
 * form and the status rail. It shows, for the language on screen, the search-result preview with
 * its warnings, a link to the fields, and how a shared link looks.
 */
export function SeoColumn(props: {
  col: AdminCollection
  locale: string
  values: Values
  data: SeoData
}): VNode {
  const { col, locale } = props
  const view = useSeoView(col, locale, props.values, props.data)
  const where = `${t('seo.title')} › ${t('seo.more')}`
  const note = {
    own: t('ctx.share_own', { where }),
    photo: t('ctx.share_photo', { where }),
    site: t('ctx.share_site', { where }),
    none: t('ctx.share_none', { where }),
  }[view.share.from]
  return (
    <aside class="editor__ctx" aria-label={t('ctx.label')}>
      <div class="ctx__in">
        <div class="rail-block">
          <h2 class="rail-title">{t('ctx.search', { code: locale.toUpperCase() })}</h2>
          <div lang={locale}>
            <SeoPreview view={view} col={col} locale={locale} />
          </div>
          <button type="button" class="linklike ctx-edit" onClick={() => focusSeoFields(locale)}>
            {t('ctx.edit')}
            <Icon name="chevron-down" small />
          </button>
        </div>
        <div class="rail-block">
          <h2 class="rail-title">{t('ctx.shared')}</h2>
          <div class="share-card" lang={locale}>
            {view.share.src !== null && (
              <div class="share-card__img">
                <img src={view.share.src} alt="" loading="lazy" />
              </div>
            )}
            <div class="share-card__body">
              <p class="share-card__site">{window.location.host}</p>
              <p class="share-card__title">
                {view.pageTitle || view.siteName || t('seo.untitled')}
              </p>
              {view.shareDesc !== '' && <p class="share-card__desc">{view.shareDesc}</p>}
            </div>
          </div>
          <p class="hint ctx-hint">{note}</p>
        </div>
      </div>
    </aside>
  )
}
