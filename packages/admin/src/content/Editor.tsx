import type { AdminCollection, AdminField } from '@nilpress/core/shared'
import type { ComponentChildren, VNode } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { FieldRenderer } from '../fields'
import { findField } from '../fields/errors'
import { clock, shortDate } from '../lib/format'
import { label, t } from '../lib/i18n'
import { languageName } from '../lib/language'
import { nameOf } from '../lib/people'
import { bootstrap } from '../lib/session'
import { useUnsavedChanges } from '../lib/unsaved'
import { MediaIndexProvider } from '../media/mediaIndex'
import { Button, EmptyState, Icon, PageLoading, statusClass, Tabs, useContextColumn } from '../ui'
import { ActionBar, type EditorAction, type PublishChoice } from './ActionBar'
import { EditorDialogs } from './EditorDialogs'
import { errorCount, localizedFields, sharedFields } from './editorModel'
import { SeoColumn, type SeoData, SeoPanel, useSeoData } from './SeoPanel'
import { StatusRail } from './StatusRail'
import { ThemeSample } from './ThemeSample'
import { type EditorModel, listOf, useEditor } from './useEditor'

const capitalize = (s: string) => s.charAt(0).toLocaleUpperCase() + s.slice(1)

/** The line under the title: unsaved changes, and the last save (or publish, for singletons). */
function headline(editor: EditorModel): string {
  const { doc, col } = editor
  let last: string
  if (doc === null) last = t('editor.not_saved')
  else if (col.singleton) {
    const lp = doc.lastPublish
    const name = lp?.by == null ? null : nameOf(lp.by).value
    last =
      lp === null
        ? t('editor.never_published')
        : name === null
          ? t('editor.last_published_anon', { when: shortDate(lp.at) })
          : t('editor.last_published', { when: shortDate(lp.at), name })
  } else {
    const name = doc.updatedBy === null ? null : nameOf(doc.updatedBy).value
    last =
      name === null
        ? t('editor.last_saved_anon', { when: clock(doc.updatedAt) })
        : t('editor.last_saved', { when: clock(doc.updatedAt), name })
  }
  return editor.dirty ? `${t('editor.unsaved')} · ${last}` : capitalize(last)
}

/** The slug field's address prefix in a language: the item path before `:slug`. */
function slugPrefix(col: AdminCollection, locale: string): string | undefined {
  const pattern = col.itemPaths?.[locale]
  if (pattern === undefined) return undefined
  const at = pattern.indexOf(':slug')
  return at === -1 ? undefined : pattern.slice(0, at)
}

/** Moves to the field named in the error summary (switching tab first). */
function focusField(editor: EditorModel, scope: string, field: AdminField | undefined) {
  if (scope !== 'data') editor.setTab(scope)
  requestAnimationFrame(() => {
    const root = document.getElementById(scope === 'data' ? 'shared-fields' : `lang-panel-${scope}`)
    if (root === null || field === undefined) return
    const name = label(field.label)
    const target = [...root.querySelectorAll<HTMLLabelElement>('label.label')].find(
      (l) => l.firstChild?.textContent === name,
    )
    const control = target?.htmlFor ? document.getElementById(target.htmlFor) : null
    ;(control ?? target)?.focus()
    ;(control ?? target)?.scrollIntoView({ block: 'center' })
  })
}

function ErrorSummary(props: { editor: EditorModel }): VNode | null {
  const { editor } = props
  const count = errorCount(editor.errors)
  if (count === 0) return null
  const items: { key: string; scope: string; field: AdminField | undefined; text: string }[] = []
  const scopes = ['data', ...editor.locales].filter((s) => editor.errors[s] !== undefined)
  for (const scope of scopes) {
    for (const [name, message] of Object.entries(editor.errors[scope] ?? {})) {
      const field = name === '' ? undefined : findField(editor.col.fields, name)
      const where = field === undefined ? '' : label(field.label)
      const prefix = scope !== 'data' && editor.tabs ? `${languageName(scope)} · ` : ''
      items.push({
        key: `${scope}:${name}`,
        scope,
        field,
        text: `${prefix}${where === '' ? '' : `${where} · `}${message}`,
      })
    }
  }
  return (
    <div class="callout callout--danger" role="alert">
      <Icon name="alert" />
      <div>
        <b>{count === 1 ? t('editor.errors_one') : t('editor.errors_many', { n: count })}</b>
        <ul>
          {items.map((item) => (
            <li key={item.key}>
              <button
                type="button"
                class="linklike"
                onClick={() => focusField(editor, item.scope, item.field)}
              >
                {item.text}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function TabLabel(props: { editor: EditorModel; locale: string }): VNode {
  const { editor, locale } = props
  const status = editor.doc?.status[locale] ?? 'empty'
  const hasErrors = editor.errors[locale] !== undefined
  return (
    <>
      <b>{locale.toUpperCase()}</b>
      <span class="lang">{languageName(locale)}</span>
      <span class={`st ${statusClass(status)}`}>{t(`status.${status}`)}</span>
      {hasErrors && (
        <>
          <Icon name="alert" small class="tab__err tab__err--on" />
          <span class="sr">{t('editor.has_errors')}</span>
        </>
      )}
    </>
  )
}

/** The `seo` group of an entry (collections with an item route): its own panel per language. */
const seoGroupOf = (fields: AdminField[]) =>
  fields.find((f) => f.name === 'seo' && f.kind === 'group')

/** One language's fields: shown for the current tab, kept (hidden) for the others. */
function LocalePanel(props: {
  editor: EditorModel
  locale: string
  fields: AdminField[]
  disabled: boolean
  seoData: SeoData
  /** The preview column shows the search preview (wide screens). */
  column: boolean
}) {
  const { editor, locale } = props
  const doc = editor.doc
  const changed = doc?.status[locale] === 'changed'
  const publishedAt = doc?.localeDates[locale]?.publishedAt ?? null
  // The `seo` group of an entry gets its own panel at the end of each language.
  const seo = seoGroupOf(props.fields)
  return (
    <section
      class="sect"
      id={`lang-panel-${locale}`}
      role={editor.tabs ? 'tabpanel' : undefined}
      aria-labelledby={editor.tabs ? `lang-tab-${locale}` : undefined}
      lang={locale}
      hidden={editor.tabs && locale !== editor.tab}
    >
      {editor.tabs && changed && publishedAt !== null && (
        <div class="callout">
          <Icon name="info" />
          <p>
            {t('editor.changed_note', {
              language: languageName(locale),
              date: shortDate(publishedAt),
            })}
          </p>
        </div>
      )}
      <FieldRenderer
        fields={seo === undefined ? props.fields : props.fields.filter((f) => f !== seo)}
        values={editor.values.locales[locale] ?? {}}
        stored={doc?.locales[locale] ?? {}}
        errors={editor.errors[locale] ?? {}}
        locale={locale}
        disabled={props.disabled}
        slugPrefix={slugPrefix(editor.col, locale)}
        onChange={(name, value) => editor.change(locale, name, value)}
      />
      {seo !== undefined && (
        <SeoPanel
          col={editor.col}
          group={seo}
          locale={locale}
          values={editor.values}
          data={props.seoData}
          errors={editor.errors[locale] ?? {}}
          disabled={props.disabled}
          preview={!props.column}
          onChange={(value) => editor.change(locale, 'seo', value)}
        />
      )}
    </section>
  )
}

function actionsOf(editor: EditorModel): EditorAction[] {
  const { doc, links, col } = editor
  const out: EditorAction[] = []
  if (doc === null) return out
  const origin = window.location.origin
  if (links?.path != null) {
    out.push({
      key: 'preview',
      label: t('editor.preview_draft'),
      icon: 'eye',
      href: `${origin}${links.path}`,
    })
  }
  if (links?.livePath != null) {
    out.push({
      key: 'live',
      label: t('editor.view_live'),
      icon: 'external',
      href: `${origin}${links.livePath}`,
    })
  }
  const statuses = Object.values(doc.status)
  const everLive = doc.lastPublish !== null
  if (
    col.drafts &&
    editor.canUpdate &&
    everLive &&
    (statuses.includes('changed') || doc.sharedChangedFields.length > 0)
  ) {
    out.push({
      key: 'discard',
      label: t('editor.discard'),
      icon: 'refresh',
      run: () => editor.setDialog({ kind: 'discard' }),
    })
  }
  // Site settings and theme options never go offline from the editor (site-wide values).
  if (
    editor.canPublish &&
    col.builtin === null &&
    statuses.some((s) => s === 'published' || s === 'changed')
  ) {
    out.push({
      key: 'unpublish',
      label: t('editor.unpublish'),
      icon: 'x',
      run: () => editor.setDialog({ kind: 'unpublish' }),
    })
  }
  if (editor.canDelete) {
    out.push({
      key: 'delete',
      label: t('editor.delete'),
      icon: 'trash',
      danger: true,
      run: () => editor.setDialog({ kind: 'delete' }),
    })
  }
  return out
}

function publishControls(editor: EditorModel): {
  publish: { label: string; disabled: boolean; run: () => void } | null
  choices: PublishChoice[] | null
} {
  if (!editor.canPublish) return { publish: null, choices: null }
  const { tab, tabs, isTheme } = editor
  if (!tabs) {
    return {
      publish: {
        label: t('editor.save_publish'),
        disabled: false,
        run: () => editor.publish('all'),
      },
      choices: null,
    }
  }
  const withContent = editor.contentLocales
  const all: PublishChoice = {
    label: t('editor.publish_all'),
    hint:
      withContent.length === 0
        ? t('editor.publish_all_none')
        : listOf(withContent.map(languageName)),
    disabled: withContent.length === 0,
    run: () => editor.publish('content'),
  }
  const only: PublishChoice = {
    label: t('editor.publish_only', { language: languageName(tab) }),
    hint: t('editor.publish_only_hint'),
    disabled: !editor.tabHasContent,
    run: () => editor.publish('tab'),
  }
  if (isTheme) {
    // Theme options go live everywhere at once: every language with content by default.
    return {
      publish: {
        label: t('editor.save_publish'),
        disabled: false,
        run: () => editor.publish('content'),
      },
      choices: [all, only],
    }
  }
  return {
    publish: {
      label: t('editor.save_publish_in', { code: tab.toUpperCase() }),
      disabled: !editor.tabHasContent,
      run: () => editor.publish('tab'),
    },
    choices: [only, all],
  }
}

export type EditorProps = {
  col: AdminCollection
  /** The entry id; `'_'` for a singleton; null for a new entry. */
  id: string | null
  /** The breadcrumb links before the title. */
  crumbs: ComponentChildren
  /** The page title when it is not the entry's own (singletons). */
  title?: string
}

/**
 * The entry and singleton editor: language tabs and localized fields first, shared fields after,
 * the actions in a sticky header (a bottom bar on phones) and a status rail.
 */
export function Editor(props: EditorProps): VNode {
  const editor = useEditor(props.col, props.id)
  useUnsavedChanges(editor.dirty)
  const { col, doc, values } = editor
  const shownLocale = editor.tabs ? editor.tab : editor.defaultLocale
  const hasSeo = seoGroupOf(localizedFields(col)) !== undefined
  // From 1800px the search preview moves from "Search appearance" into its own column.
  const column = useContextColumn() && hasSeo
  const seoData = useSeoData(
    col,
    doc?.id ?? null,
    values,
    shownLocale,
    hasSeo && editor.state === 'ready',
  )

  // The sticky header can wrap to a second line: the sticky rail and preview sit below it.
  const formRef = useRef<HTMLFormElement>(null)
  const ready = editor.state === 'ready'
  useEffect(() => {
    const form = formRef.current
    const top = form?.querySelector<HTMLElement>('.editor__top')
    if (
      form === null ||
      top === null ||
      top === undefined ||
      typeof ResizeObserver === 'undefined'
    ) {
      return
    }
    const measure = () => form.style.setProperty('--head-h', `${top.offsetHeight}px`)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(top)
    return () => observer.disconnect()
  }, [ready])

  if (editor.state === 'loading') return <PageLoading />
  if (editor.state === 'missing' || editor.state === 'failed') {
    return (
      <div class="content">
        <EmptyState
          icon="alert"
          title={editor.state === 'missing' ? t('editor.missing') : t('editor.load_failed')}
          action={
            editor.state === 'failed' ? (
              <Button onClick={() => void editor.load()}>{t('editor.retry')}</Button>
            ) : undefined
          }
        />
      </div>
    )
  }

  const shared = sharedFields(col)
  const localized = localizedFields(col)
  const titleField = col.titleField
  const titleIn = (l: string) => {
    if (titleField === null) return ''
    const field = col.fields.find((f) => f.name === titleField)
    const v = field?.localized === true ? values.locales[l]?.[titleField] : values.data[titleField]
    return typeof v === 'string' ? v : ''
  }
  const title =
    props.title ??
    (titleIn(editor.tab) ||
      titleIn(editor.defaultLocale) ||
      (editor.isNew ? t('editor.new') : t('list.untitled')))
  const { publish, choices } = publishControls(editor)
  const actions = actionsOf(editor)
  const canSave = editor.isNew ? editor.canCreate : editor.canUpdate
  const siteName = bootstrap.value?.site.name ?? ''
  const mediaIds = editor.media

  return (
    <MediaIndexProvider ids={[]} index={mediaIds}>
      <form
        ref={formRef}
        class={column ? 'editor editor--ctx' : 'editor'}
        onSubmit={(e) => {
          e.preventDefault()
        }}
        noValidate
      >
        <div class="editor__top">
          <header class="editor__head">
            <nav class="crumbs" aria-label={t('list.breadcrumb')}>
              {props.crumbs}
            </nav>
            <h1 class="page-title">{title}</h1>
            <p class="hint">{headline(editor)}</p>
          </header>
          <ActionBar
            drafts={col.drafts}
            canSave={canSave}
            dirty={editor.dirty}
            busy={editor.busy}
            save={() => void editor.saveDraft()}
            publish={publish}
            choices={choices}
            review={col.drafts && !editor.canPublish && canSave ? () => void editor.review() : null}
            preview={actions.find((a) => a.key === 'preview')?.href ?? null}
            more={actions}
          />
        </div>

        <div class="editor__form">
          <ErrorSummary editor={editor} />
          {editor.tabs && (
            <Tabs
              items={editor.locales.map((l) => ({
                id: l,
                label: <TabLabel editor={editor} locale={l} />,
              }))}
              value={editor.tab}
              onChange={editor.setTab}
              label={t('editor.languages')}
              idPrefix="lang"
            />
          )}
          {localized.length > 0 &&
            editor.locales.map((l) => (
              <LocalePanel
                key={l}
                editor={editor}
                locale={l}
                fields={localized}
                disabled={!canSave}
                seoData={seoData}
                column={column}
              />
            ))}
          {shared.length > 0 && (
            <section
              class={editor.tabs ? 'sect sect--shared' : 'sect'}
              id="shared-fields"
              aria-labelledby={editor.tabs ? 'shared-h' : undefined}
            >
              {editor.tabs && (
                <div class="sect__head">
                  <h2 class="sect__title" id="shared-h">
                    {editor.isTheme ? t('theme.shared') : t('editor.shared')}
                  </h2>
                  <p class="sect__note">{t('editor.shared_note')}</p>
                </div>
              )}
              <FieldRenderer
                fields={shared}
                values={values.data}
                stored={doc?.data ?? {}}
                errors={editor.errors.data ?? {}}
                locale={editor.tabs ? editor.tab : editor.defaultLocale}
                disabled={!canSave}
                slugPrefix={slugPrefix(col, editor.defaultLocale)}
                onChange={(name, value) => editor.change('data', name, value)}
              />
            </section>
          )}
        </div>

        {column && <SeoColumn col={col} locale={shownLocale} values={values} data={seoData} />}

        <StatusRail
          col={col}
          doc={doc}
          locales={editor.locales}
          canPublish={editor.canPublish}
          themeNote={editor.isTheme && editor.canPublish}
          actions={actions}
          sample={
            editor.isTheme ? (
              <ThemeSample
                fields={col.fields}
                values={values}
                locale={shownLocale}
                siteName={siteName}
              />
            ) : undefined
          }
        />
      </form>
      <EditorDialogs editor={editor} />
    </MediaIndexProvider>
  )
}
