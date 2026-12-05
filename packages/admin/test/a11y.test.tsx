import type { AdminField } from '@nilpress/core/shared'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact'
import { useState } from 'preact/hooks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Redirects } from '../src/admin/Redirects'
import { App } from '../src/app'
import { FieldRenderer } from '../src/fields'
import { setLocale } from '../src/lib/i18n'
import { navigate } from '../src/lib/router'
import { bootstrap, expired, me, schema } from '../src/lib/session'
import { Dialog, Drawer } from '../src/ui'
import { clearToasts, showToast, Toast } from '../src/ui/Toast'
import { collection, json, signIn } from './fixtures'
import { quietDashboard } from './fixtures/dashboard'

function viewport(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: /max-width:\s*(\d+)px/.test(query)
      ? width <= Number(/(\d+)px/.exec(query)?.[1])
      : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
}

beforeEach(async () => {
  viewport(1280)
  await setLocale('en')
})
afterEach(() => {
  cleanup()
  clearToasts()
  vi.unstubAllGlobals()
  me.value = null
  schema.value = null
  bootstrap.value = null
  expired.value = false
  navigate('', { replace: true })
})

const tab = (shift = false) =>
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab', shiftKey: shift })

/** The focusable elements inside a layer, in order. */
const focusables = (root: HTMLElement) => [
  ...root.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input, select, textarea'),
]

describe.each([
  ['Dialog', Dialog],
  ['Drawer', Drawer],
])('%s', (_name, Layer) => {
  function Host() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Open
        </button>
        {open && (
          <Layer title="Layer" onClose={() => setOpen(false)}>
            <input aria-label="First" />
            <button type="button">Last</button>
          </Layer>
        )}
      </>
    )
  }

  it('cycles Tab inside, closes on Escape and returns focus to the opener', async () => {
    render(<Host />)
    const opener = screen.getByRole('button', { name: 'Open' })
    opener.focus()
    fireEvent.click(opener)
    const layer = await screen.findByRole('dialog', { name: 'Layer' })
    expect(layer.contains(document.activeElement)).toBe(true)
    const list = focusables(layer)
    const last = list[list.length - 1] as HTMLElement
    last.focus()
    tab()
    expect(document.activeElement).toBe(list[0])
    tab(true)
    expect(document.activeElement).toBe(last)
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(opener)
  })
})

describe('nested modals', () => {
  it('does not steal focus from the upper modal when the lower one unmounts first', async () => {
    function Host() {
      const [lower, setLower] = useState(true)
      const [upper, setUpper] = useState(true)
      return (
        <>
          <button type="button">Page</button>
          {lower && (
            <Dialog title="Lower" onClose={() => setLower(false)}>
              <button type="button">In lower</button>
            </Dialog>
          )}
          {upper && (
            <Dialog title="Upper" onClose={() => setUpper(false)}>
              <button type="button" data-testid="in-upper">
                In upper
              </button>
            </Dialog>
          )}
          <button type="button" onClick={() => setLower(false)}>
            Drop lower
          </button>
        </>
      )
    }
    render(<Host />)
    const inUpper = screen.getByTestId('in-upper')
    inUpper.focus()
    // Closing the lower one from outside (as when its owner unmounts) must leave focus alone.
    fireEvent.click(screen.getByRole('button', { name: 'Drop lower', hidden: true }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Lower' })).toBeNull())
    expect(document.activeElement).toBe(inUpper)
  })
})

describe('toasts', () => {
  it('announces errors assertively and everything else politely', async () => {
    render(<Toast />)
    showToast({ kind: 'success', message: 'Saved' })
    showToast({ kind: 'error', message: 'Could not save' })
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Could not save')
    expect(alert.textContent).not.toContain('Saved')
    expect((await screen.findByRole('status')).textContent).toContain('Saved')
  })
})

const quiet = () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.startsWith('/api/v1/admin/dashboard')
        ? json(200, quietDashboard)
        : json(404, { error: { code: 'not_found', message: 'x' } }),
    ),
  )
}

describe('app shell', () => {
  it('opens the phone navigation as a modal drawer: focus in, trapped, restored', async () => {
    viewport(360)
    quiet()
    signIn(['*'], { collections: [collection('projects')] })
    render(<App />)
    const opener = screen.getByRole('button', { name: 'Open menu' })
    opener.focus()
    fireEvent.click(opener)
    const drawer = await screen.findByRole('dialog', { name: 'Menu' })
    expect(drawer.getAttribute('aria-modal')).toBe('true')
    await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true))
    const list = focusables(drawer)
    ;(list[list.length - 1] as HTMLElement).focus()
    tab()
    expect(document.activeElement).toBe(list[0])
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Menu' })).toBeNull())
    expect(document.activeElement).toBe(opener)
  })

  it('keeps the desktop sidebar a plain navigation landmark', () => {
    quiet()
    signIn(['*'], { collections: [collection('projects')] })
    render(<App />)
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('gives the account menu a menu role and returns focus to its summary on Escape', async () => {
    quiet()
    signIn(['*'], { collections: [collection('projects')] })
    render(<App />)
    const summary = document.querySelector('details.me > summary') as HTMLElement
    summary.focus()
    ;(summary.parentElement as HTMLDetailsElement).setAttribute('open', '')
    const menu = document.querySelector('details.me .menu') as HTMLElement
    expect(menu.getAttribute('role')).toBe('menu')
    const radios = screen.getAllByRole('menuitemradio')
    expect(radios).toHaveLength(2)
    for (const r of radios) expect(menu.contains(r)).toBe(true)
    ;(radios[0] as HTMLElement).focus()
    fireEvent.keyDown(radios[0] as HTMLElement, { key: 'Escape' })
    expect((summary.parentElement as HTMLDetailsElement).hasAttribute('open')).toBe(false)
    expect(document.activeElement).toBe(summary)
  })
})

describe('repeated row buttons', () => {
  it('names string-list row buttons with their row', () => {
    const f: AdminField = {
      name: 'tags',
      kind: 'text',
      label: 'Tags',
      help: null,
      required: false,
      localized: false,
      constraints: {},
      widget: 'string-list',
    }
    render(
      <FieldRenderer
        fields={[f]}
        values={{ tags: ['a', 'b'] }}
        errors={{}}
        locale="en"
        disabled={false}
        onChange={() => undefined}
      />,
    )
    expect(screen.getByRole('button', { name: 'Move down: Tags 1' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Move up: Tags 2' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Remove Tags 2' })).toBeTruthy()
  })

  it('names the redirect Edit and Change buttons with their path', async () => {
    const row = (from: string, to: string | null, code: number) => ({
      from,
      to,
      code,
      source: 'manual',
      createdAt: '2026-01-01T00:00:00Z',
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, [row('/gone', null, 410), row('/old', '/new', 301)])),
    )
    signIn(['*'], undefined)
    render(<Redirects params={{}} />)
    await screen.findByText('/gone')
    expect(screen.getByRole('button', { name: 'Edit /old' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Change to redirect: /gone' })).toBeTruthy()
  })
})

// ---- Every input FieldRenderer produces has an accessible name -----------------------------

const base = {
  help: null,
  required: false,
  localized: false,
  constraints: {},
} as const
const f = (
  name: string,
  kind: AdminField['kind'],
  extra: Partial<AdminField> = {},
): AdminField => ({
  ...base,
  name,
  kind,
  label: name.charAt(0).toUpperCase() + name.slice(1),
  ...extra,
})

/** The accessible name of a form control, by the rules a browser applies (the subset in use). */
function nameOf(el: Element): string {
  const aria = el.getAttribute('aria-label')
  if (aria !== null && aria.trim() !== '') return aria.trim()
  const by = el.getAttribute('aria-labelledby')
  if (by !== null) {
    const text = by
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
      .trim()
    if (text !== '') return text
  }
  const labels = (el as HTMLInputElement).labels
  if (labels !== undefined && labels !== null && labels.length > 0) {
    const text = [...labels]
      .map((l) => l.textContent ?? '')
      .join(' ')
      .trim()
    if (text !== '') return text
  }
  if (el.tagName === 'BUTTON' || el.tagName === 'A') return (el.textContent ?? '').trim()
  return ''
}

describe('FieldRenderer accessibility', () => {
  it('gives every control of every field kind an accessible name', async () => {
    signIn(['*'], { collections: [collection('categories')] })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, { items: [], total: null })),
    )
    const fields: AdminField[] = [
      f('title', 'text'),
      f('body', 'textarea'),
      f('count', 'number'),
      f('flag', 'boolean'),
      f('day', 'date'),
      f('moment', 'datetime'),
      f('mood', 'select', { options: [{ value: 'a', label: 'A' }] }),
      f('slug', 'slug', { from: 'title' }),
      f('raw', 'json'),
      f('tint', 'color'),
      f('tags', 'text', { widget: 'string-list' }),
      f('cat', 'relation', { to: 'categories' }),
      f('cats', 'relation', { to: 'categories', many: true }),
      f('cover', 'image'),
      f('gallery', 'images'),
      f('doc', 'file'),
      f('box', 'group', { fields: [f('inner', 'text')] }),
    ]
    function Form() {
      const [values, setValues] = useState<Record<string, unknown>>({
        tags: ['x', 'y'],
        cats: ['k1', 'k2'],
        gallery: ['m1', 'm2'],
        cover: 'm1',
      })
      return (
        <FieldRenderer
          fields={fields}
          values={values}
          errors={{}}
          locale="en"
          disabled={false}
          onChange={(name, value) => setValues((v) => ({ ...v, [name]: value }))}
        />
      )
    }
    const { container } = render(<Form />)
    await waitFor(() => expect(container.querySelector('input, select, textarea')).not.toBeNull())
    const controls = [
      ...container.querySelectorAll('input:not([type="hidden"]), select, textarea, button'),
    ]
    expect(controls.length).toBeGreaterThan(20)
    const unnamed = controls.filter((c) => nameOf(c) === '').map((c) => c.outerHTML.slice(0, 120))
    expect(unnamed).toEqual([])
    // Let the lookups of selected relations and photos finish before the stub goes away.
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
})

describe('i18n completeness', () => {
  it('has the same placeholders in en and vi for every key', async () => {
    const en = (await import('../src/i18n/en.json')).default as Record<string, string>
    const vi_ = (await import('../src/i18n/vi.json')).default as Record<string, string>
    expect(Object.keys(vi_).sort()).toEqual(Object.keys(en).sort())
    const holes = (s: string) => [...new Set(s.match(/\{\w+\}/g) ?? [])].sort().join(',')
    const wrong = Object.keys(en).filter((k) => holes(en[k] as string) !== holes(vi_[k] as string))
    expect(wrong).toEqual([])
    const empty = Object.keys(vi_).filter((k) => (vi_[k] as string).trim() === '')
    expect(empty).toEqual([])
  })
})

describe('dialogs and drawers', () => {
  it('are all built from Dialog and Drawer, never hand-rolled', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs')
    const { join } = await import('node:path')
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name)
        return statSync(path).isDirectory() ? walk(path) : [path]
      })
    const own = ['ui/Dialog.tsx', 'ui/Drawer.tsx', 'shell/Layout.tsx']
    const offenders = walk(join(__dirname, '..', 'src'))
      .filter((p) => p.endsWith('.tsx'))
      .filter((p) => !own.some((o) => p.endsWith(o)))
      .filter((p) => /role=["']dialog["']|aria-modal/.test(readFileSync(p, 'utf8')))
    expect(offenders).toEqual([])
  })
})
