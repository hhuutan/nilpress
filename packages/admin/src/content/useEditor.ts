import type {
  AdminCollection,
  EntryDocument,
  EntrySummary,
  FieldError,
} from '@nilpress/core/shared'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { slugTakenErrors } from '../fields'
import { ApiFailure, del, get, patch, post } from '../lib/api'
import { locale as adminLocale, label, t } from '../lib/i18n'
import { languageName } from '../lib/language'
import { can } from '../lib/perms'
import { bootstrap } from '../lib/session'
import { navigateQuietly } from '../lib/unsaved'
import { collectMediaIds, createMediaIndex, type MediaIndex } from '../media/mediaIndex'
import { refreshReviewCount } from '../shell/store'
import { showToast } from '../ui'
import {
  EMPTY_VALUES,
  type ErrorMap,
  errorMapOf,
  hasContent,
  isEmptyPatch,
  localesWithContent,
  localizedFields,
  mergeSaved,
  type Patch,
  patchOf,
  theirChanges,
  type Values,
  valuesOf,
  withValue,
} from './editorModel'
import { perLanguage } from './entries'

/** A PATCH or POST body: the changed fields and the version they were read at. */
export type WriteBody = Patch & { expectedUpdatedAt?: string }

export type SlugNotice = { locale: string; from: string; to: string }

export type EditorDialog =
  | {
      kind: 'conflict'
      updatedAt: string
      updatedBy: string | null
      /** The save that failed, to send again on top; null when another action failed. */
      retry: { body: WriteBody; sent: Values } | null
      /** `<scope>:<field>` changed by the other save; null until the document is fetched. */
      theirs: Set<string> | null
    }
  | { kind: 'discard' }
  | { kind: 'unpublish' }
  | { kind: 'delete' }
  | { kind: 'slug'; notices: SlugNotice[]; resolve: (go: boolean) => void }

/** What Save & publish publishes: this tab, every language with content, or `'all'`. */
export type PublishChoice = 'tab' | 'content' | 'all'

export type Links = { path: string | null; livePath: string | null }

const enc = encodeURIComponent

/** The API path of an entry or a singleton. */
export function pathOf(col: AdminCollection, id: string): string {
  return col.singleton ? `/singletons/${enc(col.name)}` : `/collections/${enc(col.name)}/${enc(id)}`
}

/** "English and Tiếng Việt", in the admin language. */
export function listOf(items: string[]): string {
  try {
    return new Intl.ListFormat(adminLocale.value, { type: 'conjunction' }).format(items)
  } catch {
    return items.join(', ')
  }
}

/** A 409 because the entry changed since it was read (`expectedUpdatedAt`). */
export const stale = (e: unknown): e is ApiFailure =>
  e instanceof ApiFailure && e.status === 409 && e.reason === 'stale_entry'

/**
 * The state and actions of one editor (an entry, or a singleton with `id` `'_'`; `null` is a new
 * entry). The form keeps what the user typed through every failure: a 401 holds the request until
 * the user signs in again, and a conflict only opens a dialog.
 */
export function useEditor(col: AdminCollection, id: string | null) {
  const site = bootstrap.value?.locales
  const available = site?.available ?? ['en']
  const defaultLocale = site?.default ?? available[0] ?? 'en'
  const localized = localizedFields(col).length > 0
  const tabs = perLanguage(col)
  const locales = localized ? available : [defaultLocale]
  const isTheme = col.builtin === 'theme'

  const [doc, setDocState] = useState<EntryDocument | null>(null)
  const docRef = useRef<EntryDocument | null>(null)
  const [values, setValuesState] = useState<Values>(EMPTY_VALUES)
  const valuesRef = useRef<Values>(EMPTY_VALUES)
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'failed'>(
    id === null ? 'ready' : 'loading',
  )
  const [errors, setErrors] = useState<ErrorMap>({})
  const [tab, setTab] = useState(defaultLocale)
  const [busy, setBusyState] = useState(false)
  const busyRef = useRef(false)
  const [dialog, setDialog] = useState<EditorDialog | null>(null)
  const [links, setLinks] = useState<Links | null>(null)
  const [media] = useState<MediaIndex>(createMediaIndex)
  const generation = useRef(0)

  const setDoc = (next: EntryDocument | null) => {
    docRef.current = next
    setDocState(next)
  }
  const setValues = (next: Values) => {
    valuesRef.current = next
    setValuesState(next)
  }
  const setBusy = (b: boolean) => {
    busyRef.current = b
    setBusyState(b)
  }

  const canUpdate = can(col.access.update)
  const canPublish = col.drafts && can(col.access.publish)
  const canDelete = !col.singleton && can(col.access.delete)
  const canCreate = can(col.access.create)

  const apiPath = () => pathOf(col, docRef.current?.id ?? id ?? '_')

  const load = async (quiet = false) => {
    const run = ++generation.current
    if (!quiet) setState('loading')
    try {
      const loaded = await get<EntryDocument>(pathOf(col, id ?? docRef.current?.id ?? '_'), {
        version: 'draft',
      })
      if (run !== generation.current) return
      // One request for every media item of the entry, in every language.
      media.ensure(collectMediaIds(col.fields, [loaded.data, ...Object.values(loaded.locales)]))
      setDoc(loaded)
      setValues(valuesOf(loaded))
      setErrors({})
      setState('ready')
    } catch (e) {
      if (run !== generation.current) return
      if (quiet) throw e
      setState(e instanceof ApiFailure && e.status === 404 ? 'missing' : 'failed')
    }
  }

  // A new address loads the entry, except the one this editor just created.
  useEffect(() => {
    if (id === null) {
      generation.current++
      setDoc(null)
      setValues(EMPTY_VALUES)
      setErrors({})
      setState('ready')
      return
    }
    const current = docRef.current
    if (current !== null && current.collection === col.name && current.id === id) return
    void load()
  }, [col.name, id])

  // The preview and live paths of the language on screen.
  const linkLocale = tabs ? tab : defaultLocale
  const savedAt = doc?.updatedAt ?? ''
  useEffect(() => {
    const current = docRef.current
    if (current === null || current.updatedAt === '') {
      setLinks(null)
      return
    }
    let live = true
    get<Links>(`${pathOf(col, current.id)}/preview-url`, { locale: linkLocale }).then(
      (l) => live && setLinks(l),
      () => live && setLinks(null),
    )
    return () => {
      live = false
    }
  }, [col.name, doc?.id, savedAt, linkLocale])

  const base = valuesOf(doc)
  const pending = useMemo(() => patchOf(col, base, values), [col, doc, values])
  const isNew = doc === null && id === null
  const dirty = !isEmptyPatch(pending)

  /** One field changed: applied to the latest values, so two changes in one tick both land. */
  const change = (scope: string, name: string, value: unknown) => {
    setValues(withValue(valuesRef.current, scope, name, value))
    // The field's own error (and its group's fields' errors) goes once it is edited.
    setErrors((prev) => {
      const mine = prev[scope]
      if (mine === undefined) return prev
      const gone = Object.keys(mine).filter((k) => k === name || k.startsWith(`${name}.`))
      if (gone.length === 0) return prev
      const rest = { ...mine }
      for (const k of gone) delete rest[k]
      const next = { ...prev }
      if (Object.keys(rest).length === 0) delete next[scope]
      else next[scope] = rest
      return next
    })
  }

  /** The form after a write: the server's document, keeping fields edited in the meantime. */
  const applyDoc = (next: EntryDocument, sent: Values) => {
    setValues(mergeSaved(sent, valuesRef.current, valuesOf(next)))
    setDoc(next)
  }

  const showErrors = (map: ErrorMap) => {
    setErrors(map)
    if (!tabs || map[tab] !== undefined) return
    const first = locales.find((l) => map[l] !== undefined)
    if (first !== undefined) setTab(first)
  }

  const versionOf = (d: EntryDocument | null): { expectedUpdatedAt?: string } =>
    d === null || d.updatedAt === '' ? {} : { expectedUpdatedAt: d.updatedAt }

  const openConflict = async (e: ApiFailure, retry: { body: WriteBody; sent: Values } | null) => {
    const details = (e.details ?? {}) as { updatedAt?: string; updatedBy?: string | null }
    setDialog({
      kind: 'conflict',
      updatedAt: details.updatedAt ?? '',
      updatedBy: details.updatedBy ?? null,
      retry,
      theirs: null,
    })
    try {
      const fetched = await get<EntryDocument>(apiPath(), { version: 'draft' })
      const theirs = theirChanges(col, valuesOf(docRef.current), valuesOf(fetched))
      setDialog((d) => (d?.kind === 'conflict' ? { ...d, theirs } : d))
    } catch {
      // The dialog still works without the list of their fields.
    }
  }

  const slugTaken = async (e: ApiFailure) => {
    const owner = e.details as { locale: string | null; entryId?: string } | undefined
    let title: string | null = null
    if (owner?.entryId !== undefined) {
      try {
        const page = await get<{ items: EntrySummary[] }>(`/collections/${enc(col.name)}`, {
          locale: '*',
          version: 'draft',
          ids: owner.entryId,
        })
        title = page.items[0]?.title ?? null
      } catch {
        // Name no title; the message still says the slug is taken.
      }
    }
    const at = owner?.locale ?? null
    const scope = at === null ? 'data' : `locales.${at}`
    const errs = slugTakenErrors(owner, scope, col.slugField ?? 'slug', title)
    showErrors({ [at ?? 'data']: errs })
  }

  /** The toast for a failed write; the form is never touched. */
  const failed = (e: unknown, what: 'save' | 'action', retry?: () => void) => {
    let message: string
    if (e instanceof ApiFailure && e.status === 0) message = t(`editor.${what}_offline`)
    else if (e instanceof ApiFailure && e.status === 401) message = t(`editor.${what}_signed_out`)
    else if (e instanceof ApiFailure && e.status === 403) message = t('error.forbidden')
    else message = t(`editor.${what}_failed`)
    showToast({
      kind: 'error',
      message,
      ...(retry === undefined ? {} : { action: { label: t('editor.retry'), run: retry } }),
    })
  }

  /** A failed save: a conflict, a taken slug or invalid values show where they belong. */
  const saveFailed = async (e: unknown, body: WriteBody, sent: Values, retry: () => void) => {
    if (stale(e)) return openConflict(e, { body, sent })
    if (e instanceof ApiFailure && e.code === 'slug_taken') return slugTaken(e)
    if (e instanceof ApiFailure && e.code === 'validation_failed' && Array.isArray(e.details)) {
      showErrors(errorMapOf(col, e.details as FieldError[], locales))
      return
    }
    failed(e, 'save', retry)
  }

  /**
   * Saves what changed (creating a new entry). Returns the saved document, or null when the save
   * failed (already shown to the user).
   */
  const persist = async (retry: () => void): Promise<EntryDocument | null> => {
    const before = docRef.current
    const sent = valuesRef.current
    const changes = patchOf(col, valuesOf(before), sent)
    if (before !== null && isEmptyPatch(changes)) return before
    const body: WriteBody = { ...changes, ...versionOf(before) }
    try {
      const next =
        before === null
          ? await post<EntryDocument>(`/collections/${enc(col.name)}`, body)
          : await patch<EntryDocument>(apiPath(), body)
      setErrors({})
      applyDoc(next, sent)
      if (before === null) {
        navigateQuietly(`content/${col.name}/${enc(next.id)}`, { replace: true })
      }
      return next
    } catch (e) {
      await saveFailed(e, body, sent, retry)
      return null
    }
  }

  /** Runs one action at a time. */
  const run = async (action: () => Promise<void>) => {
    if (busyRef.current) return
    setBusy(true)
    try {
      await action()
    } finally {
      setBusy(false)
    }
  }

  const saveDraft = () =>
    run(async () => {
      const saved = await persist(saveDraft)
      if (saved !== null) {
        showToast({
          kind: 'success',
          message: col.drafts ? t('editor.draft_saved') : t('editor.saved'),
        })
      }
    })

  /** The published locales whose address changes with this publish: old and new path. */
  const slugNotices = async (targets: readonly string[]): Promise<SlugNotice[]> => {
    const current = docRef.current
    const slug = col.slugField
    if (current === null || slug === null || col.itemPaths === null || col.singleton) return []
    const slugLocalized = col.fields.find((f) => f.name === slug)?.localized === true
    const out: SlugNotice[] = []
    for (const l of targets) {
      const status = current.status[l]
      if (status !== 'published' && status !== 'changed') continue
      const now = valuesRef.current
      const value = slugLocalized ? now.locales[l]?.[slug] : now.data[slug]
      const stored = slugLocalized ? current.locales[l]?.[slug] : current.data[slug]
      const pattern = col.itemPaths[l]
      if (typeof value !== 'string' || value === '' || pattern === undefined) continue
      // Published without a draft and unchanged here: the live slug is this one.
      if (status === 'published' && value === stored) continue
      try {
        const { livePath } = await get<Links>(`${pathOf(col, current.id)}/preview-url`, {
          locale: l,
        })
        const to = pattern.replace(':slug', value)
        if (livePath !== null && livePath !== to) out.push({ locale: l, from: livePath, to })
      } catch {
        // Without the live path there is nothing to compare.
      }
    }
    return out
  }

  const confirmSlug = (notices: SlugNotice[]) =>
    new Promise<boolean>((resolve) => setDialog({ kind: 'slug', notices, resolve }))

  const publishedMessage = (targets: string[] | 'all', next: EntryDocument): string => {
    if (isTheme) return t('theme.published')
    if (!tabs) return t('editor.published')
    const codes = targets === 'all' ? Object.keys(next.status) : targets
    return t('editor.published_in', { languages: listOf(codes.map(languageName)) })
  }

  const publish = (choice: PublishChoice) =>
    run(async () => {
      const withContent = localesWithContent(col, valuesRef.current, locales)
      // Shared-only content (theme options without text) still has its language rows.
      const targets: string[] | 'all' =
        choice === 'all' || (choice === 'content' && withContent.length === 0)
          ? 'all'
          : choice === 'tab'
            ? [tab]
            : withContent
      const notices = await slugNotices(targets === 'all' ? locales : targets)
      if (notices.length > 0 && !(await confirmSlug(notices))) return
      const before = docRef.current
      const hadChanges =
        before === null || !isEmptyPatch(patchOf(col, valuesOf(before), valuesRef.current))
      const saved = await persist(() => publish(choice))
      if (saved === null) return
      // Sends no values: edits made since the save (or during this request) stay on top.
      const sent = valuesOf(saved)
      try {
        const next = await post<EntryDocument>(`${pathOf(col, saved.id)}/publish`, {
          locales: targets,
          expectedUpdatedAt: saved.updatedAt,
        })
        applyDoc(next, sent)
        void refreshReviewCount()
        let live: string | null = null
        if (!col.singleton) {
          const first = targets === 'all' ? defaultLocale : (targets[0] ?? defaultLocale)
          try {
            live = (await get<Links>(`${pathOf(col, next.id)}/preview-url`, { locale: first }))
              .livePath
          } catch {
            live = null
          }
        }
        showToast({
          kind: 'success',
          message: publishedMessage(targets, next),
          ...(live === null
            ? {}
            : {
                action: {
                  label: t('editor.view_page'),
                  run: () => window.open(`${location.origin}${live}`, '_blank', 'noopener'),
                },
              }),
        })
      } catch (e) {
        const invalid =
          e instanceof ApiFailure && e.code === 'validation_failed' && Array.isArray(e.details)
        const taken = e instanceof ApiFailure && e.code === 'slug_taken'
        if (invalid) showErrors(errorMapOf(col, e.details as FieldError[], locales))
        if (taken) await slugTaken(e)
        if (invalid || taken || stale(e)) {
          showToast({
            kind: 'error',
            message: hadChanges ? t('editor.saved_not_published') : t('editor.not_published'),
          })
        } else if (hadChanges) {
          // The draft is stored; only the publish failed (network, 5xx, …).
          showToast({ kind: 'error', message: t('editor.saved_not_published') })
        } else failed(e, 'action')
        if (stale(e)) await openConflict(e, null)
      }
    })

  const review = () =>
    run(async () => {
      const before = docRef.current
      const hadChanges =
        before === null || !isEmptyPatch(patchOf(col, valuesOf(before), valuesRef.current))
      const saved = await persist(review)
      if (saved === null) return
      // Sends no values: edits made since the save (or during this request) stay on top.
      const sent = valuesOf(saved)
      try {
        const next = await post<EntryDocument>(`${pathOf(col, saved.id)}/review`)
        applyDoc(next, sent)
        void refreshReviewCount()
        showToast({ kind: 'success', message: t('editor.review_sent') })
      } catch (e) {
        if (hadChanges) showToast({ kind: 'error', message: t('editor.saved_not_sent') })
        else failed(e, 'action', review)
      }
    })

  /** Discard, unpublish and delete: confirmed in a dialog, sent with the version read. */
  const act = (name: 'discard' | 'unpublish', send: () => Promise<EntryDocument>, done: string) =>
    run(async () => {
      setDialog(null)
      // The values as last saved: unsaved edits differ from them and stay on top of the result.
      const sent = valuesOf(docRef.current)
      try {
        const next = await send()
        if (name === 'discard') {
          setErrors({})
          setValues(valuesOf(next))
          setDoc(next)
        } else applyDoc(next, sent)
        void refreshReviewCount()
        showToast({ kind: 'success', message: done })
      } catch (e) {
        if (stale(e)) await openConflict(e, null)
        else failed(e, 'action')
      }
    })

  const discard = () =>
    act(
      'discard',
      () => post(`${apiPath()}/discard-draft`, versionOf(docRef.current)),
      t('editor.discarded'),
    )

  const unpublish = (scope: 'tab' | 'all') =>
    act(
      'unpublish',
      () =>
        post(`${apiPath()}/unpublish`, {
          locales: scope === 'all' || !tabs ? 'all' : [tab],
          ...versionOf(docRef.current),
        }),
      t('editor.unpublished'),
    )

  const remove = () =>
    run(async () => {
      setDialog(null)
      try {
        await del(apiPath(), versionOf(docRef.current))
        navigateQuietly(`content/${col.name}`)
        showToast({ kind: 'success', message: t('editor.deleted') })
      } catch (e) {
        if (stale(e)) await openConflict(e, null)
        else failed(e, 'action')
      }
    })

  const saveOnTop = () =>
    run(async () => {
      const d = dialog
      if (d?.kind !== 'conflict' || d.retry === null) return
      const { body, sent } = d.retry
      setDialog(null)
      const again: WriteBody = { ...body, expectedUpdatedAt: d.updatedAt }
      try {
        const next = await patch<EntryDocument>(apiPath(), again)
        setErrors({})
        applyDoc(next, sent)
        showToast({ kind: 'success', message: t('editor.saved') })
      } catch (e) {
        await saveFailed(e, again, sent, saveDraft)
      }
    })

  const reload = () =>
    run(async () => {
      setDialog(null)
      try {
        await load(true)
      } catch (e) {
        failed(e, 'action')
      }
    })

  const tabHasContent = hasContent(col, values.locales[tab])
  const contentLocales = localesWithContent(col, values, locales)

  return {
    col,
    doc,
    values,
    base,
    pending,
    errors,
    setErrors,
    tab,
    setTab,
    tabs,
    locales,
    defaultLocale,
    isTheme,
    isNew,
    dirty,
    busy,
    state,
    dialog,
    setDialog,
    links,
    media,
    canUpdate,
    canPublish,
    canDelete,
    canCreate,
    tabHasContent,
    contentLocales,
    change,
    load,
    saveDraft,
    publish,
    review,
    discard,
    unpublish,
    remove,
    saveOnTop,
    reload,
    label: () => label(col.label),
  }
}

export type EditorModel = ReturnType<typeof useEditor>
