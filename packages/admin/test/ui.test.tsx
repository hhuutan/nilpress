import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { useState } from 'preact/hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../src/lib/i18n'
import {
  Dialog,
  Drawer,
  EmptyState,
  Field,
  Icon,
  IconSprite,
  Pagination,
  StatusMarker,
  showToast,
  Table,
  Tabs,
  Toast,
} from '../src/ui'

function stubViewport(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: /max-width:\s*(\d+)px/.test(query)
      ? width <= Number(/(\d+)px/.exec(query)?.[1])
      : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
}

afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  await setLocale('en')
})

describe('Dialog', () => {
  it('is a labelled modal, closes on Escape and restores focus', () => {
    stubViewport(1280)
    const onClose = vi.fn()
    function Host() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open
          </button>
          {open && (
            <Dialog
              title="Edit link"
              onClose={() => {
                onClose()
                setOpen(false)
              }}
            >
              <input aria-label="Address" />
              <button type="button">Save</button>
            </Dialog>
          )}
        </>
      )
    }
    render(<Host />)
    const opener = screen.getByRole('button', { name: 'Open' })
    opener.focus()
    fireEvent.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Edit link' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.className).not.toContain('sheet')
    expect(dialog.contains(document.activeElement)).toBe(true)

    // Tab from the last control wraps to the first, Shift+Tab the other way.
    const close = within(dialog).getByRole('button', { name: 'Close' })
    const save = within(dialog).getByRole('button', { name: 'Save' })
    save.focus()
    fireEvent.keyDown(save, { key: 'Tab' })
    expect(document.activeElement).toBe(close)
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(save)

    fireEvent.keyDown(save, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('lets only the topmost of nested modals handle Escape and Tab', () => {
    stubViewport(1280)
    const lower = vi.fn()
    const upper = vi.fn()
    render(
      <>
        <Dialog title="Publish" onClose={lower}>
          <button type="button">Lower action</button>
        </Dialog>
        <Dialog title="Sign in again" onClose={upper}>
          <button type="button">Upper action</button>
        </Dialog>
      </>,
    )
    const top = screen.getByRole('dialog', { name: 'Sign in again' })
    const bottom = screen.getByRole('dialog', { name: 'Publish' })
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(upper).toHaveBeenCalledTimes(1)
    expect(lower).not.toHaveBeenCalled()

    const last = within(top).getByRole('button', { name: 'Upper action' })
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(top.contains(document.activeElement)).toBe(true)
    expect(bottom.contains(document.activeElement)).toBe(false)
  })

  it('becomes a bottom sheet at 360px', () => {
    stubViewport(360)
    render(
      <Dialog title="Delete" onClose={() => undefined}>
        Sure?
      </Dialog>,
    )
    expect(screen.getByRole('dialog').classList.contains('sheet')).toBe(true)
  })
})

describe('Table', () => {
  const columns = [
    { key: 'title', header: 'Title', render: (r: { t: string; u: string }) => r.t },
    { key: 'updated', header: 'Updated', render: (r: { t: string; u: string }) => r.u },
  ]
  const rows = [{ t: 'Kitchen', u: '2 hours ago' }]

  it('renders a table on desktop', () => {
    stubViewport(1280)
    render(<Table columns={columns} rows={rows} rowKey={(r) => r.t} />)
    expect(screen.getByRole('table')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Updated' })).toBeTruthy()
  })

  it('renders list items at 360px', () => {
    stubViewport(360)
    render(<Table columns={columns} rows={rows} rowKey={(r) => r.t} />)
    expect(screen.queryByRole('table')).toBeNull()
    const item = screen.getByRole('listitem')
    expect(item.textContent).toContain('Kitchen')
    expect(item.textContent).toContain('Updated')
  })
})

describe('Toast', () => {
  it('announces politely and can be dismissed', async () => {
    render(<Toast />)
    showToast({ kind: 'success', message: 'Draft saved.' })
    const region = (await screen.findByText('Draft saved.')).closest('[aria-live]')
    expect(region?.getAttribute('aria-live')).toBe('polite')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByText('Draft saved.')).toBeNull())
  })

  it('runs an action on an error toast', async () => {
    render(<Toast />)
    const run = vi.fn()
    showToast({ kind: 'error', message: 'Couldn’t save.', action: { label: 'Retry', run } })
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(run).toHaveBeenCalled()
  })
})

describe('StatusMarker', () => {
  it('shows the code and a word, in both languages', async () => {
    const { container } = render(<StatusMarker locale="vi" status="changed" />)
    expect(container.textContent).toBe('VIChanged')
    cleanup()
    await setLocale('vi')
    const vi2 = render(<StatusMarker locale="vi" status="empty" />)
    expect(vi2.container.textContent).toBe('VITrống')
    expect(vi2.container.firstElementChild?.className).toContain('st--empty')
  })
})

describe('Field, Tabs, Pagination, EmptyState, Icon', () => {
  it('wires the label, hint and error to the control', () => {
    render(
      <Field label="Title" hint="Shown in lists" error="Required">
        {({ id, describedBy, invalid }) => (
          <input id={id} aria-describedby={describedBy} aria-invalid={invalid} />
        )}
      </Field>,
    )
    const input = screen.getByLabelText('Title')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const described = (input.getAttribute('aria-describedby') ?? '').split(' ')
    expect(described).toHaveLength(2)
    expect(document.getElementById(described[1] as string)?.textContent).toBe('Required')
  })

  it('moves between tabs with the arrow keys', () => {
    const onChange = vi.fn()
    render(
      <Tabs
        label="Language"
        value="en"
        onChange={onChange}
        items={[
          { id: 'en', label: 'EN' },
          { id: 'vi', label: 'VI' },
        ]}
      />,
    )
    expect(screen.getByRole('tab', { name: 'EN' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' })
    expect(onChange).toHaveBeenCalledWith('vi')
  })

  it('disables Previous on the first page', () => {
    const onNext = vi.fn()
    render(
      <Pagination
        from={1}
        to={20}
        total={24}
        hasPrev={false}
        hasNext
        onPrev={() => undefined}
        onNext={onNext}
      />,
    )
    expect(screen.getByText('1–20 of 24')).toBeTruthy()
    expect((screen.getByRole('button', { name: /Previous/ }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(onNext).toHaveBeenCalled()
  })

  it('renders an empty state and an icon from the sprite', () => {
    const { container } = render(
      <>
        <IconSprite />
        <EmptyState icon="folder" title="No projects yet">
          Add the first one.
        </EmptyState>
        <Icon name="check" />
      </>,
    )
    expect(screen.getByRole('heading', { name: 'No projects yet' })).toBeTruthy()
    expect(container.querySelector('symbol#i-check')).not.toBeNull()
    expect(container.querySelector('use[href="#i-check"]')).not.toBeNull()
  })
})

describe('Drawer docked mode', () => {
  function stubWidth(width: number) {
    vi.stubGlobal('matchMedia', (query: string) => {
      const min = /min-width:\s*(\d+)px/.exec(query)
      const max = /max-width:\s*(\d+)px/.exec(query)
      return {
        matches: min ? width >= Number(min[1]) : max ? width <= Number(max[1]) : false,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }
    })
  }
  function Host(props: { onClose: () => void }) {
    return (
      <>
        <button type="button">Outside</button>
        <Drawer dock title="Details" onClose={props.onClose}>
          <button type="button">Inside</button>
        </Drawer>
      </>
    )
  }

  it('at 1600px is a named region without scrim, modal flag or focus trap, and Escape closes', () => {
    stubWidth(1600)
    const onClose = vi.fn()
    const { container } = render(<Host onClose={onClose} />)
    const region = screen.getByRole('region', { name: 'Details' })
    expect(region.getAttribute('aria-modal')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(container.querySelector('.scrim')).toBeNull()
    expect(container.querySelector('.layer--dock')).not.toBeNull()
    // No trap: Tab from the last control inside is left to the browser, and outside focus stays.
    const inside = screen.getByRole('button', { name: 'Inside' })
    inside.focus()
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    inside.dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(false)
    const outside = screen.getByRole('button', { name: 'Outside' })
    outside.focus()
    expect(document.activeElement).toBe(outside)
    fireEvent.keyDown(outside, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    inside.focus()
    fireEvent.keyDown(inside, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('moves focus into the region on open, and Escape only closes from inside it', () => {
    stubWidth(1700)
    const onClose = vi.fn()
    function Page() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Row
          </button>
          <input aria-label="Search" />
          {open && (
            <Drawer
              dock
              title="Details"
              onClose={() => {
                onClose()
                setOpen(false)
              }}
            >
              <button type="button">Inside</button>
            </Drawer>
          )}
        </>
      )
    }
    render(<Page />)
    const row = screen.getByRole('button', { name: 'Row' })
    row.focus()
    fireEvent.click(row)
    const region = screen.getByRole('region', { name: 'Details' })
    expect(region.contains(document.activeElement)).toBe(true)
    const search = screen.getByRole('textbox', { name: 'Search' })
    search.focus()
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    screen.getByRole('button', { name: 'Inside' }).focus()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(row)
  })

  it('below 1600px stays the modal overlay', () => {
    stubWidth(1599)
    const { container } = render(<Host onClose={() => undefined} />)
    const dialog = screen.getByRole('dialog', { name: 'Details' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(container.querySelector('.scrim')).not.toBeNull()
    expect(screen.queryByRole('region')).toBeNull()
  })
})
