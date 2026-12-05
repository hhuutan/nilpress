import type { LocaleStatus } from '@nilpress/core/shared'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/app'
import { EntryEditor } from '../src/content/EntryEditor'
import { patchOf } from '../src/content/editorModel'
import { SingletonEditor } from '../src/content/SingletonEditor'
import { setLocale } from '../src/lib/i18n'
import { navigate } from '../src/lib/router'
import { bootstrap, expired, me, schema } from '../src/lib/session'
import { SessionDialog } from '../src/shell/SessionDialog'
import { reviewCount } from '../src/shell/store'
import { IconSprite } from '../src/ui/Icon'
import { clearToasts, Toast } from '../src/ui/Toast'
import { collection, json, signIn } from './fixtures'
import { doc, editorSchema, FakeApi, field, kitchen, T0, twoLanguages } from './fixtures/editor'

let api: FakeApi

beforeEach(async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
  await setLocale('en')
  api = new FakeApi()
  vi.stubGlobal('fetch', api.fetch)
  signIn(['*'], editorSchema())
  twoLanguages()
})
afterEach(async () => {
  // Let a test's pending batched requests (media, people) go out before the next test's fetch.
  await new Promise((r) => setTimeout(r, 5))
  cleanup()
  vi.unstubAllGlobals()
  me.value = null
  schema.value = null
  bootstrap.value = null
  reviewCount.value = null
  expired.value = false
  clearToasts()
  navigate('', { replace: true })
})

/** An editor who can update projects but not publish them. */
function asEditor() {
  signIn(['projects.update', 'projects.read'], editorSchema(), 'editor')
  twoLanguages()
}

function renderEntry(id: string, collection = 'projects') {
  return render(
    <>
      <IconSprite />
      <EntryEditor params={{ collection, id }} />
      <SessionDialog />
      <Toast />
    </>,
  )
}

function renderTheme() {
  return render(
    <>
      <IconSprite />
      <SingletonEditor params={{}} builtin="theme" />
      <Toast />
    </>,
  )
}

const panel = (locale: string) => document.getElementById(`lang-panel-${locale}`) as HTMLElement
const tab = (locale: string) =>
  screen.getByRole('tab', { name: new RegExp(`^${locale.toUpperCase()}`) })
const rail = () => screen.getByRole('complementary')
const input = (scope: HTMLElement, label: RegExp) => within(scope).getByLabelText(label)
const type = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } })
const loaded = () => screen.findByRole('tab', { name: /^EN/ })

const WORD: Record<LocaleStatus | 'empty', string> = {
  published: 'Published',
  changed: 'Changed',
  draft: 'Draft',
  empty: 'Empty',
}

/** The tab and rail markers show the server's `status`, language by language. */
function expectMarkers(status: Record<string, LocaleStatus>) {
  for (const l of ['en', 'vi']) {
    const want = WORD[status[l] ?? 'empty']
    expect(tab(l).querySelector('.st')?.textContent, `tab ${l}`).toBe(want)
    const item = within(rail())
      .getAllByText(l.toUpperCase())
      .map((b) => b.closest('.st'))
      .find((s) => s !== null)
    expect(item?.textContent, `rail ${l}`).toBe(`${l.toUpperCase()}${want}`)
  }
}

describe('changes since load', () => {
  const col = collection('things', {
    fields: [
      field({ name: 'accent', kind: 'color' }),
      field({ name: 'extra', kind: 'json' }),
      field({ name: 'note', kind: 'text' }),
      field({ name: 'body', kind: 'richText', localized: true }),
    ],
  })
  const body = { type: 'doc', content: [{ type: 'paragraph' }] }

  it('leaves out values a widget re-emitted without a real change', () => {
    const base = {
      data: { accent: '#C2410C', extra: { a: 1, b: [1, 2] }, note: null },
      locales: { en: { body: { doc: body, html: '<p></p>' } } },
    }
    const now = {
      data: { accent: '#c2410c', extra: { b: [1, 2], a: 1 }, note: '' },
      locales: { en: { body: { doc: structuredClone(body) } } },
    }
    expect(patchOf(col, base, now)).toEqual({})
  })

  it('keeps real changes, field by field and language by language', () => {
    const base = { data: { accent: '#c2410c', note: 'a' }, locales: { en: {}, vi: {} } }
    const now = {
      data: { accent: '#1f4fd8', note: 'a' },
      locales: { en: {}, vi: { body: { doc: body } } },
    }
    expect(patchOf(col, base, now)).toEqual({
      data: { accent: '#1f4fd8' },
      locales: { vi: { body: { doc: body } } },
    })
  })

  it('does not mark the form changed when a stored color is only lower-cased', async () => {
    api.add(
      doc({
        collection: 'theme',
        id: '_',
        data: { accent: '#C2410C' },
        locales: { en: { tagline: 'Built to last' } },
        status: { en: 'published' },
      }),
    )
    renderTheme()
    await loaded()
    const accent = screen.getByLabelText(/^Accent color/)
    fireEvent.focus(accent)
    fireEvent.blur(accent)
    expect((screen.getByRole('button', { name: 'Save draft' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })
})

describe('rail details', () => {
  it('writes the dates like the quick view and calls the signed-in user "you"', async () => {
    const now = new Date().toISOString()
    api.add({ ...kitchen(), createdAt: now, updatedAt: now })
    renderEntry('p1')
    await loaded()
    const details = within(rail()).getByRole('heading', { name: 'Details' }).parentElement
    const text = details?.textContent?.replace(/\s+/g, ' ') ?? ''
    expect(text).toMatch(/Createdtoday, .* by you/)
    expect(text).toMatch(/Updatedtoday, .* by you/)
  })
})

describe('saving', () => {
  it('sends only the changed field and the version it was read at', async () => {
    api.add(kitchen())
    renderEntry('p1')
    await loaded()
    fireEvent.click(tab('vi'))
    type(input(panel('vi'), /^Title/), 'Cải tạo bếp mới')
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await screen.findByText('Draft saved.')
    const patches = api.calls.filter((c) => c.method === 'PATCH')
    expect(patches).toHaveLength(1)
    expect(patches[0]?.body).toEqual({
      locales: { vi: { title: 'Cải tạo bếp mới' } },
      expectedUpdatedAt: T0,
    })
    // The response's updatedAt is the next save's version.
    const saved = api.get('projects', 'p1').updatedAt
    type(input(panel('vi'), /^Title/), 'Cải tạo bếp')
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(api.calls.filter((c) => c.method === 'PATCH')).toHaveLength(2))
    expect(api.last('PATCH')?.body).toEqual({
      locales: { vi: { title: 'Cải tạo bếp' } },
      expectedUpdatedAt: saved,
    })
  })

  it('asks for every media id of the entry in one request', async () => {
    api.add(kitchen())
    renderEntry('p1')
    await loaded()
    await waitFor(() => expect(api.calls.some((c) => c.path === '/media')).toBe(true))
    await new Promise((r) => setTimeout(r, 20))
    const media = api.calls.filter((c) => c.path === '/media')
    expect(media).toHaveLength(1)
    expect(media[0]?.query.get('ids')?.split(',').sort()).toEqual([
      'm_cover00000',
      'm_en00000000',
      'm_vi00000000',
    ])
  })

  it('without drafts offers one Save', async () => {
    api.add(doc({ collection: 'notes', id: 'n1', data: { title: 'Note' }, locales: { en: {} } }))
    renderEntry('n1', 'notes')
    await screen.findByRole('button', { name: 'Save' })
    expect(screen.queryByRole('button', { name: /Save & publish|Save draft/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Submit for review' })).toBeNull()
  })
})

describe('markers after each action', () => {
  it('publishes the language being edited and shows the returned status', async () => {
    api.add(kitchen())
    renderEntry('p1')
    await loaded()
    fireEvent.click(tab('vi'))
    type(input(panel('vi'), /^Summary/), 'Mở thông bếp.')
    fireEvent.click(screen.getByRole('button', { name: 'Save & publish VI' }))
    await waitFor(() => expect(api.last('POST', '/publish')).toBeDefined())
    expect(api.last('POST', '/publish')?.body).toMatchObject({ locales: ['vi'] })
    await waitFor(() => expectMarkers(api.get('projects', 'p1').status))
    expect(api.get('projects', 'p1').status).toEqual({ en: 'published', vi: 'published' })
    // Publishing refreshes the review count.
    expect(api.calls.some((c) => c.path === '/admin/dashboard')).toBe(true)
  })

  it('publishes only the languages with content, not an empty row', async () => {
    const d = kitchen()
    d.locales.vi = { title: null, slug: null, summary: null, story: null }
    d.status = { en: 'changed', vi: 'draft' }
    api.add(d)
    renderEntry('p1')
    await loaded()
    fireEvent.click(screen.getByLabelText('More publish options'))
    fireEvent.click(screen.getByRole('menuitem', { name: /All languages with content/ }))
    await waitFor(() => expect(api.last('POST', '/publish')).toBeDefined())
    expect(api.last('POST', '/publish')?.body).toMatchObject({ locales: ['en'] })
    await waitFor(() => expectMarkers(api.get('projects', 'p1').status))
    // The Empty tab cannot be published.
    fireEvent.click(tab('vi'))
    expect(
      (screen.getByRole('button', { name: 'Save & publish VI' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('follows the server through unpublish, discard and review', async () => {
    api.add(kitchen())
    renderEntry('p1')
    await loaded()
    expectMarkers(kitchen().status)

    fireEvent.click(within(rail()).getByRole('button', { name: 'Unpublish…' }))
    const unpublish = await screen.findByRole('dialog', { name: /Unpublish/ })
    fireEvent.click(within(unpublish).getByLabelText('Every language'))
    fireEvent.click(within(unpublish).getByRole('button', { name: 'Unpublish' }))
    await waitFor(() =>
      expect(api.last('POST', '/unpublish')?.body).toMatchObject({ locales: 'all' }),
    )
    await waitFor(() => expectMarkers(api.get('projects', 'p1').status))
    expect(api.get('projects', 'p1').status).toEqual({ en: 'draft', vi: 'draft' })
    cleanup()

    api = new FakeApi()
    vi.stubGlobal('fetch', api.fetch)
    api.add(kitchen())
    renderEntry('p1')
    await loaded()
    fireEvent.click(within(rail()).getByRole('button', { name: 'Discard draft…' }))
    const discard = await screen.findByRole('dialog', { name: /Discard/ })
    fireEvent.click(within(discard).getByRole('button', { name: 'Discard draft' }))
    await waitFor(() => expect(api.last('POST', '/discard-draft')).toBeDefined())
    expect(api.last('POST', '/discard-draft')?.body).toEqual({ expectedUpdatedAt: T0 })
    await waitFor(() => expectMarkers({ en: 'published', vi: 'published' }))
    cleanup()

    asEditor()
    api = new FakeApi()
    vi.stubGlobal('fetch', api.fetch)
    api.add(kitchen())
    renderEntry('p1')
    await loaded()
    fireEvent.click(tab('vi'))
    type(input(panel('vi'), /^Summary/), 'Tóm tắt')
    fireEvent.click(screen.getByRole('button', { name: 'Submit for review' }))
    await waitFor(() => expect(api.last('POST', '/review')).toBeDefined())
    const order = api.writes().map((c) => `${c.method} ${c.path}`)
    expect(order).toEqual([
      'PATCH /collections/projects/p1',
      'POST /collections/projects/p1/review',
    ])
    await waitFor(() => expectMarkers(api.get('projects', 'p1').status))
    expect(await within(rail()).findByText(/Sent for review/)).toBeTruthy()
  })
})

describe('unsaved edits survive actions that send no values', () => {
  it('keeps an unsaved edit through Unpublish, still unsaved', async () => {
    api.add(kitchen())
    renderEntry('p1')
    await loaded()
    fireEvent.click(tab('vi'))
    type(input(panel('vi'), /^Summary/), 'Bản sửa chưa lưu')
    fireEvent.click(within(rail()).getByRole('button', { name: 'Unpublish…' }))
    const unpublish = await screen.findByRole('dialog', { name: /Unpublish/ })
    fireEvent.click(within(unpublish).getByLabelText('Every language'))
    fireEvent.click(within(unpublish).getByRole('button', { name: 'Unpublish' }))
    await waitFor(() => expectMarkers({ en: 'draft', vi: 'draft' }))
    expect(api.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0)
    expect((input(panel('vi'), /^Summary/) as HTMLTextAreaElement).value).toBe('Bản sửa chưa lưu')
    expect((screen.getByRole('button', { name: 'Save draft' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it('keeps text typed during Save & publish after the publish response', async () => {
    api.add(kitchen())
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => {
      release = r
    })
    api.on('PATCH', '/collections/projects/p1', async (call) => {
      await gate
      return api.answer(call)
    })
    renderEntry('p1')
    await loaded()
    type(input(panel('en'), /^Summary/), 'Opened up.')
    fireEvent.click(screen.getByRole('button', { name: 'Save & publish EN' }))
    await waitFor(() => expect(api.last('PATCH')).toBeDefined())
    type(input(panel('en'), /^Title/), 'Kitchen remodel')
    release()
    await waitFor(() => expect(api.last('POST', '/publish')).toBeDefined())
    await screen.findByText(/Published in English/)
    expect((input(panel('en'), /^Title/) as HTMLInputElement).value).toBe('Kitchen remodel')
    expect((input(panel('en'), /^Summary/) as HTMLTextAreaElement).value).toBe('Opened up.')
    expect((screen.getByRole('button', { name: 'Save draft' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it('keeps text typed during Submit for review after the review response', async () => {
    asEditor()
    api.add(kitchen())
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => {
      release = r
    })
    api.on('PATCH', '/collections/projects/p1', async (call) => {
      await gate
      return api.answer(call)
    })
    renderEntry('p1')
    await loaded()
    type(input(panel('en'), /^Summary/), 'Opened up.')
    fireEvent.click(screen.getByRole('button', { name: 'Submit for review' }))
    await waitFor(() => expect(api.last('PATCH')).toBeDefined())
    type(input(panel('en'), /^Title/), 'Kitchen remodel')
    release()
    await waitFor(() => expect(api.last('POST', '/review')).toBeDefined())
    await screen.findByText(/Sent for review\./)
    expect((input(panel('en'), /^Title/) as HTMLInputElement).value).toBe('Kitchen remodel')
  })
})

describe('expiry and conflicts', () => {
  it('keeps what was typed through a sign-in and then saves it', async () => {
    api.add(kitchen())
    api.on('PATCH', '/collections/projects/p1', () =>
      json(401, { error: { code: 'unauthorized', message: 'x' } }),
    )
    renderEntry('p1')
    await loaded()
    fireEvent.click(tab('vi'))
    type(input(panel('vi'), /^Title/), 'Bếp mới')
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    const dialog = await screen.findByRole('dialog', { name: 'Sign in again' })
    expect((input(panel('vi'), /^Title/) as HTMLInputElement).value).toBe('Bếp mới')
    type(within(dialog).getByLabelText(/Password/), 'correct horse battery')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign in' }))
    await screen.findByText('Draft saved.')
    const patches = api.calls.filter((c) => c.method === 'PATCH')
    expect(patches).toHaveLength(2)
    expect(patches[1]?.body).toEqual({
      locales: { vi: { title: 'Bếp mới' } },
      expectedUpdatedAt: T0,
    })
    expect((input(panel('vi'), /^Title/) as HTMLInputElement).value).toBe('Bếp mới')
  })

  function someoneElseSaves(): string {
    const theirs = api.get('projects', 'p1')
    theirs.locales.vi = { ...theirs.locales.vi, title: 'Bếp của Sam' }
    theirs.updatedAt = '2026-11-28T10:42:00.000Z'
    theirs.updatedBy = 'u2'
    return theirs.updatedAt
  }

  it('names the other user and can save these changes on top', async () => {
    api.add(kitchen())
    renderEntry('p1')
    await loaded()
    const theirs = someoneElseSaves()
    fireEvent.click(tab('vi'))
    type(input(panel('vi'), /^Title/), 'Bếp của tôi')
    type(input(panel('vi'), /^Summary/), 'Tóm tắt của tôi')
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    const dialog = await screen.findByRole('dialog', { name: /Someone else saved/ })
    await within(dialog).findByText(/Sam saved changes at/)
    // Mine: title and summary; Sam's save changed the title too.
    const title = within(dialog)
      .getByText(/Tiếng Việt · Title/)
      .closest('li') as HTMLElement
    await waitFor(() => expect(title.textContent).toMatch(/Sam changed this too/))
    const summary = within(dialog)
      .getByText(/Tiếng Việt · Summary/)
      .closest('li') as HTMLElement
    expect(summary.textContent).not.toMatch(/changed this too/)

    const first = api.last('PATCH')?.body as Record<string, unknown>
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save my changes on top' }))
    await waitFor(() => expect(api.calls.filter((c) => c.method === 'PATCH')).toHaveLength(2))
    expect(api.last('PATCH')?.body).toEqual({ ...first, expectedUpdatedAt: theirs })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect((input(panel('vi'), /^Title/) as HTMLInputElement).value).toBe('Bếp của tôi')
  })

  it('keeps the typed value with Keep editing', async () => {
    api.add(kitchen())
    renderEntry('p1')
    await loaded()
    someoneElseSaves()
    fireEvent.click(tab('vi'))
    type(input(panel('vi'), /^Title/), 'Bếp của tôi')
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    const dialog = await screen.findByRole('dialog', { name: /Someone else saved/ })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect((input(panel('vi'), /^Title/) as HTMLInputElement).value).toBe('Bếp của tôi')
  })

  it('says the entry was deleted, and offers no save on top, when a delete won', async () => {
    api.add(kitchen())
    api.on('PATCH', '/collections/projects/p1', () =>
      json(409, {
        error: {
          code: 'conflict',
          message: 'x',
          details: { reason: 'stale_entry', updatedAt: '', updatedBy: null },
        },
      }),
    )
    renderEntry('p1')
    await loaded()
    type(input(panel('en'), /^Title/), 'Kitchen')
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    const dialog = await screen.findByRole('dialog', { name: 'Someone else deleted this entry' })
    within(dialog).getByText(
      'This entry was deleted after you opened this page. Nothing of yours was saved.',
    )
    expect(dialog.textContent).not.toMatch(/saved changes at/)
    expect(within(dialog).queryByRole('button', { name: 'Save my changes on top' })).toBeNull()
    expect(dialog.textContent).not.toMatch(/on top/)
    within(dialog).getByRole('button', { name: 'Reload and discard my edits' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect((input(panel('en'), /^Title/) as HTMLInputElement).value).toBe('Kitchen')
  })

  it('never opens the conflict dialog for another 409 reason', async () => {
    api.add(kitchen())
    api.on('PATCH', '/collections/projects/p1', () =>
      json(409, { error: { code: 'conflict', message: 'x', details: { reason: 'email_taken' } } }),
    )
    renderEntry('p1')
    await loaded()
    type(input(panel('en'), /^Title/), 'Kitchen')
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await screen.findByText(/Couldn’t save/)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect((input(panel('en'), /^Title/) as HTMLInputElement).value).toBe('Kitchen')
  })

  it('puts a taken slug on the slug field with the other entry’s title', async () => {
    api.add(kitchen())
    api.add(doc({ collection: 'projects', id: 'p2', locales: { en: { title: 'Elm Road' } } }))
    api.on('PATCH', '/collections/projects/p1', () =>
      json(409, {
        error: {
          code: 'slug_taken',
          message: 'x',
          details: { locale: 'en', entryId: 'p2' },
        },
      }),
    )
    renderEntry('p1')
    await loaded()
    type(input(panel('en'), /^Slug/), 'elm-road')
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await within(panel('en')).findByText(/“Elm Road” already uses this slug/)).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('publish failures', () => {
  it('says the draft was saved when the publish is refused', async () => {
    api.add(kitchen())
    api.on('POST', '/collections/projects/p1/publish', () =>
      json(422, {
        error: {
          code: 'validation_failed',
          message: 'x',
          details: [{ path: 'locales.vi.title', code: 'required' }],
        },
      }),
    )
    renderEntry('p1')
    await loaded()
    type(input(panel('en'), /^Summary/), 'Opened up.')
    fireEvent.click(screen.getByRole('button', { name: 'Save & publish EN' }))
    await screen.findByText('Saved as draft, not published.')
    expect(api.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1)
    // The error moves to the Vietnamese tab and the summary lists it.
    await waitFor(() => expect(tab('vi').getAttribute('aria-selected')).toBe('true'))
    expect(within(panel('vi')).getByText('This is required.')).toBeTruthy()
    expect(
      screen
        .getAllByRole('alert')
        .map((a) => a.textContent)
        .join(' '),
    ).toMatch(/1 field needs attention/)
  })
})

describe('unsaved changes', () => {
  it('asks before leaving with unsaved changes, and not after saving', async () => {
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    api.add(kitchen())
    navigate('content/projects/p1', { replace: true })
    render(<App />)
    await loaded()
    type(input(panel('en'), /^Summary/), 'Changed.')
    expect(navigate('')).toBe(false)
    expect(confirm).toHaveBeenCalledTimes(1)
    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await screen.findByText('Draft saved.')
    expect(navigate('')).toBe(true)
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('does not ask when a new entry moves to its own address after the first save', async () => {
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    navigate('content/projects/new', { replace: true })
    render(<App />)
    await loaded()
    type(input(panel('en'), /^Title/), 'Loft conversion')
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(window.location.pathname).toBe('/admin/content/projects/new1'))
    expect(confirm).not.toHaveBeenCalled()
    expect(api.last('POST')?.body).toEqual({
      locales: { en: { title: 'Loft conversion', slug: 'loft-conversion' } },
    })
    // Same editor: the new entry is not loaded again and the form keeps its values.
    expect(
      api.calls.some((c) => c.method === 'GET' && c.path === '/collections/projects/new1'),
    ).toBe(false)
    expect((input(panel('en'), /^Title/) as HTMLInputElement).value).toBe('Loft conversion')
  })
})

describe('permissions and shapes', () => {
  it('offers Submit for review instead of Save & publish without publish', async () => {
    asEditor()
    api.add(kitchen())
    renderEntry('p1')
    await loaded()
    expect(screen.getByRole('button', { name: 'Submit for review' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Save & publish/ })).toBeNull()
    expect(within(rail()).queryByRole('button', { name: 'Unpublish…' })).toBeNull()
  })

  it('never offers Unpublish on theme options', async () => {
    api.add(
      doc({
        collection: 'theme',
        id: '_',
        data: { accent: '#c2410c' },
        locales: { en: { tagline: 'Built to last' }, vi: { tagline: 'Bền vững' } },
        status: { en: 'changed', vi: 'published' },
        sharedChangedFields: ['accent'],
      }),
    )
    renderTheme()
    await loaded()
    expect(within(rail()).getByRole('button', { name: 'Discard draft…' })).toBeTruthy()
    expect(within(rail()).queryByRole('button', { name: 'Unpublish…' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Unpublish…' })).toBeNull()
  })

  it('links Preview with ?preview=1 for a saved theme, and has nothing to preview before the first save', async () => {
    renderTheme()
    await loaded()
    // Never saved: there is no draft to show yet.
    expect(screen.queryByRole('link', { name: 'Preview' })).toBeNull()
    cleanup()
    api.add(
      doc({
        collection: 'theme',
        id: '_',
        data: { accent: '#c2410c' },
        locales: { en: { tagline: 'Built to last' } },
        status: { en: 'published' },
      }),
    )
    api.previews.set('theme/_/en', { path: '/?preview=1', livePath: '/' })
    renderTheme()
    await loaded()
    const link = await screen.findByRole('link', { name: 'Preview' })
    expect(link.getAttribute('href')).toMatch(/\/\?preview=1$/)
  })

  it('saves a never-saved singleton without a version', async () => {
    renderTheme()
    await loaded()
    type(input(panel('en'), /^Tagline/), 'Built to last')
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await screen.findByText('Draft saved.')
    const body = api.last('PATCH', '/singletons/theme')?.body
    expect(body).toEqual({ locales: { en: { tagline: 'Built to last' } } })
  })

  it('shows no tabs and publishes every language without localized fields', async () => {
    api.add(
      doc({
        collection: 'tags',
        id: 't1',
        data: { name: 'Oak' },
        locales: { en: {} },
        status: { en: 'published' },
      }),
    )
    renderEntry('t1', 'tags')
    const name = await screen.findByLabelText(/^Name/)
    expect(screen.queryByRole('tablist')).toBeNull()
    type(name, 'Oak wood')
    fireEvent.click(screen.getByRole('button', { name: 'Save & publish' }))
    await waitFor(() => expect(api.last('POST', '/publish')).toBeDefined())
    expect(api.last('POST', '/publish')?.body).toMatchObject({ locales: 'all' })
    expect(api.last('PATCH')?.body).toMatchObject({ data: { name: 'Oak wood' } })
  })

  it('shows the editor rail with one ALL line on a single-language site', async () => {
    bootstrap.value = {
      ...(bootstrap.value as NonNullable<typeof bootstrap.value>),
      locales: { default: 'en', available: ['en'], homePaths: { en: '/' } },
    }
    api.add(kitchen())
    renderEntry('p1')
    await screen.findByLabelText(/^Title/)
    const lines = [...rail().querySelectorAll('.loc-status li')].map((li) =>
      li.textContent?.replace(/\s+/g, ' ').trim(),
    )
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^ALL/)
    expect(lines[0]).not.toContain('EN')
  })

  it('shows no language tabs and a plain Save & publish on a single-language site', async () => {
    bootstrap.value = {
      ...(bootstrap.value as NonNullable<typeof bootstrap.value>),
      locales: { default: 'en', available: ['en'], homePaths: { en: '/' } },
    }
    api.add(kitchen())
    renderEntry('p1')
    await screen.findByLabelText(/^Title/)
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save & publish' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Save & publish EN/ })).toBeNull()
    expect(screen.queryByLabelText(/publish options/i)).toBeNull()
  })

  it('shows one ALL status line, with dates and no language, without localized fields', async () => {
    const tag = (status: 'published' | 'draft' | 'changed', sharedChangedFields: string[] = []) =>
      doc({
        collection: 'tags',
        id: 't1',
        data: { name: 'Oak' },
        locales: { en: {} },
        status: { en: status },
        sharedChangedFields,
        localeDates: {
          en: {
            publishedAt: status === 'draft' ? null : '2026-11-20T09:00:00.000Z',
            draftUpdatedAt: '2026-11-21T09:00:00.000Z',
          },
        },
      })
    const lines = () =>
      [...rail().querySelectorAll('.loc-status li')].map((li) =>
        li.textContent?.replace(/\s+/g, ' ').trim(),
      )
    api.add(tag('published'))
    renderEntry('t1', 'tags')
    await screen.findByLabelText(/^Name/)
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).toMatch(/^ALLPublished/)
    expect(lines()[0]).toMatch(/Live since/)
    expect(lines()[0]).not.toContain('EN')
    cleanup()
    api.add(tag('draft'))
    renderEntry('t1', 'tags')
    await screen.findByLabelText(/^Name/)
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).toMatch(/^ALLDraft/)
    cleanup()
    api.add(tag('changed', ['name']))
    renderEntry('t1', 'tags')
    await screen.findByLabelText(/^Name/)
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).toMatch(/^ALLShared/)
    expect(lines()[0]).toMatch(/Live since/)
    expect(lines()[0]).not.toContain('EN')
  })

  it('shows the old and new address before publishing a changed slug', async () => {
    api.add(kitchen())
    api.previews.set('projects/p1/en', {
      path: '/projects/kitchen-renovation?preview=1',
      livePath: '/projects/kitchen-renovation',
    })
    renderEntry('p1')
    await loaded()
    const slug = input(panel('en'), /^Slug/)
    type(slug, 'kitchen-remodel')
    fireEvent.blur(slug)
    fireEvent.click(screen.getByRole('button', { name: 'Save & publish EN' }))
    const notice = await screen.findByRole('dialog', { name: /address changes/ })
    expect(notice.textContent).toContain('/projects/kitchen-renovation')
    expect(notice.textContent).toContain('/projects/kitchen-remodel')
    expect(notice.textContent).toMatch(/redirect is added automatically/)
    expect(api.last('POST', '/publish')).toBeUndefined()
    fireEvent.click(within(notice).getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(api.last('POST', '/publish')).toBeDefined())
  })

  it('draws the theme sample in the accent and keeps the last valid color', async () => {
    renderTheme()
    await loaded()
    const sample = document.querySelector('.sample') as HTMLElement
    const accent = screen.getByLabelText(/^Accent color/)
    type(accent, '#C2410C')
    fireEvent.blur(accent)
    await waitFor(() => expect(sample.style.getPropertyValue('--sample-accent')).toBe('#c2410c'))
    type(accent, 'red')
    fireEvent.blur(accent)
    await screen.findByText('Showing the last valid color.')
    expect(sample.style.getPropertyValue('--sample-accent')).toBe('#c2410c')
    expect(sample.textContent).toContain('Riverside Renovations')
    expect(screen.getByText(/Publishing updates/)).toBeTruthy()
  })
  it('puts a slug taken at publish on the slug field with the other entry’s title', async () => {
    api.add(kitchen())
    api.add(doc({ collection: 'projects', id: 'p2', locales: { en: { title: 'Elm Road' } } }))
    api.on('POST', '/collections/projects/p1/publish', () =>
      json(409, {
        error: { code: 'slug_taken', message: 'x', details: { locale: 'en', entryId: 'p2' } },
      }),
    )
    renderEntry('p1')
    await loaded()
    type(input(panel('en'), /^Summary/), 'Opened up.')
    fireEvent.click(screen.getByRole('button', { name: 'Save & publish EN' }))
    expect(await within(panel('en')).findByText(/“Elm Road” already uses this slug/)).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('uses the generic wording when the publish fails for another reason', async () => {
    api.add(kitchen())
    api.on('POST', '/collections/projects/p1/publish', () =>
      json(500, { error: { code: 'internal', message: 'x' } }),
    )
    renderEntry('p1')
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Save & publish EN' }))
    await screen.findByText('That didn’t work. Nothing was changed.')
    expect(screen.queryByText(/Check the fields/)).toBeNull()
  })

  it('says the draft was saved when the publish then fails with a server error', async () => {
    api.add(kitchen())
    api.on('POST', '/collections/projects/p1/publish', () =>
      json(500, { error: { code: 'internal', message: 'x' } }),
    )
    renderEntry('p1')
    await loaded()
    type(input(panel('en'), /^Summary/), 'Opened up.')
    fireEvent.click(screen.getByRole('button', { name: 'Save & publish EN' }))
    await screen.findByText('Saved as draft, not published.')
    expect(screen.queryByText(/Nothing was changed/)).toBeNull()
    expect(api.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1)
  })

  it('says the draft was saved when the publish then fails on the network', async () => {
    api.add(kitchen())
    api.on('POST', '/collections/projects/p1/publish', () => {
      throw new TypeError('Failed to fetch')
    })
    renderEntry('p1')
    await loaded()
    type(input(panel('en'), /^Summary/), 'Opened up.')
    fireEvent.click(screen.getByRole('button', { name: 'Save & publish EN' }))
    await screen.findByText('Saved as draft, not published.')
    expect(screen.queryByText(/Nothing was changed/)).toBeNull()
  })

  it('keeps the generic failure when nothing was saved before the publish failed', async () => {
    api.add(kitchen())
    api.on('POST', '/collections/projects/p1/publish', () =>
      json(500, { error: { code: 'internal', message: 'x' } }),
    )
    renderEntry('p1')
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: 'Save & publish EN' }))
    await screen.findByText('That didn’t work. Nothing was changed.')
    expect(screen.queryByText('Saved as draft, not published.')).toBeNull()
    expect(api.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0)
  })
})
