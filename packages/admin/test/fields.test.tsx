import type { AdminField, FieldError } from '@nilpress/core/shared'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { useState } from 'preact/hooks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  contrastWithWhite,
  errorsFromDetails,
  FieldRenderer,
  RichTextField,
  slugTakenErrors,
} from '../src/fields'
import { useComposing } from '../src/fields/common'
import { registerWidget } from '../src/fields/registry'
import { setLocale } from '../src/lib/i18n'
import { schema } from '../src/lib/session'
import { collection, json, signIn } from './fixtures'

function field(over: Partial<AdminField> & { name: string; kind: AdminField['kind'] }): AdminField {
  return {
    label: over.name.charAt(0).toUpperCase() + over.name.slice(1),
    help: null,
    required: false,
    localized: false,
    constraints: {},
    ...over,
  }
}

type FormProps = {
  fields: AdminField[]
  initial?: Record<string, unknown>
  stored?: Record<string, unknown>
  errors?: Record<string, string>
  emit?: (name: string, value: unknown) => void
}

function Form(props: FormProps) {
  const [values, setValues] = useState<Record<string, unknown>>(props.initial ?? {})
  return (
    <FieldRenderer
      fields={props.fields}
      values={values}
      stored={props.stored}
      errors={props.errors ?? {}}
      locale="en"
      disabled={false}
      onChange={(name, value) => {
        props.emit?.(name, value)
        setValues((v) => ({ ...v, [name]: value }))
      }}
    />
  )
}

beforeEach(async () => {
  await setLocale('en')
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  schema.value = null
})

describe('field kinds', () => {
  it('shows the label, required mark, help and a counter that turns amber over the limit', () => {
    const f = field({
      name: 'title',
      kind: 'text',
      required: true,
      help: 'Shown in lists',
      constraints: { maxLength: 5 },
    })
    render(<Form fields={[f]} initial={{ title: 'abcdefg' }} />)
    const input = screen.getByLabelText(/^Title/)
    expect(input.getAttribute('aria-describedby')).toBeTruthy()
    expect(screen.getByText('Shown in lists')).toBeTruthy()
    const count = screen.getByText('7 / 5')
    expect(count.className).toContain('count--warn')
  })

  it('emits a number, and null for an empty number', () => {
    const emit = vi.fn()
    render(<Form fields={[field({ name: 'qty', kind: 'number' })]} emit={emit} />)
    const input = screen.getByLabelText(/^Qty/) as HTMLInputElement
    fireEvent.input(input, { target: { value: '12.5' } })
    expect(emit).toHaveBeenLastCalledWith('qty', 12.5)
    fireEvent.input(input, { target: { value: '' } })
    expect(emit).toHaveBeenLastCalledWith('qty', null)
  })

  it('uses an integer step for integer numbers', () => {
    render(
      <Form fields={[field({ name: 'qty', kind: 'number', constraints: { integer: true } })]} />,
    )
    expect(screen.getByLabelText(/^Qty/).getAttribute('step')).toBe('1')
  })

  it('emits a boolean from the switch', () => {
    const emit = vi.fn()
    render(<Form fields={[field({ name: 'featured', kind: 'boolean' })]} emit={emit} />)
    const sw = screen.getByRole('switch', { name: /Featured/ })
    fireEvent.click(sw)
    expect(emit).toHaveBeenLastCalledWith('featured', true)
    fireEvent.click(sw)
    expect(emit).toHaveBeenLastCalledWith('featured', false)
  })

  it('emits a date string, and a datetime as ISO with an offset', () => {
    const emit = vi.fn()
    render(
      <Form
        fields={[field({ name: 'day', kind: 'date' }), field({ name: 'at', kind: 'datetime' })]}
        emit={emit}
      />,
    )
    fireEvent.input(screen.getByLabelText(/^Day/), { target: { value: '2026-10-18' } })
    expect(emit).toHaveBeenLastCalledWith('day', '2026-10-18')
    fireEvent.input(screen.getByLabelText(/^At/), { target: { value: '2026-10-18T09:30' } })
    const [, value] = emit.mock.lastCall as [string, string]
    expect(value).toMatch(/^2026-10-18T09:30:00[+-]\d\d:\d\d$/)
    expect(new Date(value).getTime()).toBe(new Date('2026-10-18T09:30').getTime())
    fireEvent.input(screen.getByLabelText(/^At/), { target: { value: '' } })
    expect(emit).toHaveBeenLastCalledWith('at', null)
  })

  it('shows a stored datetime in local time', () => {
    const iso = new Date('2026-10-18T09:30').toISOString()
    render(<Form fields={[field({ name: 'at', kind: 'datetime' })]} initial={{ at: iso }} />)
    expect((screen.getByLabelText(/^At/) as HTMLInputElement).value).toBe('2026-10-18T09:30')
  })

  it('labels select options from options', () => {
    const emit = vi.fn()
    render(
      <Form
        fields={[
          field({
            name: 'cat',
            kind: 'select',
            options: [
              { value: 'k', label: { en: 'Kitchens', vi: 'Bếp' } },
              { value: 'b', label: 'Bathrooms' },
            ],
          }),
        ]}
        emit={emit}
      />,
    )
    expect(screen.getByRole('option', { name: 'Kitchens' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText(/^Cat/), { target: { value: 'b' } })
    expect(emit).toHaveBeenLastCalledWith('cat', 'b')
  })

  it('edits a string list: add, remove and reorder rows, emitting string[]', () => {
    const emit = vi.fn()
    render(
      <Form
        fields={[field({ name: 'tags', kind: 'text', widget: 'string-list' })]}
        initial={{ tags: ['a', 'b'] }}
        emit={emit}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const rows = screen.getAllByRole('textbox')
    expect(rows).toHaveLength(3)
    fireEvent.input(rows[2] as HTMLElement, { target: { value: 'c' } })
    expect(emit).toHaveBeenLastCalledWith('tags', ['a', 'b', 'c'])
    fireEvent.click(screen.getAllByRole('button', { name: /^Move down/ })[0] as HTMLElement)
    expect(emit).toHaveBeenLastCalledWith('tags', ['b', 'a', 'c'])
    fireEvent.click(screen.getAllByRole('button', { name: /^Remove/ })[1] as HTMLElement)
    expect(emit).toHaveBeenLastCalledWith('tags', ['b', 'c'])
  })

  it('does not render hidden widgets and attachments', () => {
    render(
      <Form
        fields={[
          field({ name: 'secret', kind: 'text', widget: 'hidden' }),
          field({ name: 'files', kind: 'attachments' }),
        ]}
      />,
    )
    expect(screen.queryByLabelText(/Secret/)).toBeNull()
    expect(screen.queryByText('Files')).toBeNull()
  })

  it('renders groups as a fieldset with nested fields and nested values', () => {
    const emit = vi.fn()
    render(
      <Form
        fields={[
          field({
            name: 'address',
            kind: 'group',
            fields: [field({ name: 'city', kind: 'text' })],
          }),
        ]}
        initial={{ address: { street: 'x' } }}
        emit={emit}
      />,
    )
    const set = screen.getByRole('group', { name: 'Address' })
    fireEvent.input(within(set).getByLabelText(/^City/), { target: { value: 'Hue' } })
    expect(emit).toHaveBeenLastCalledWith('address', { street: 'x', city: 'Hue' })
  })

  it('keeps both values when a group field and its following slug change in one tick', () => {
    const emit = vi.fn()
    render(
      <Form
        fields={[
          field({
            name: 'card',
            kind: 'group',
            fields: [
              field({ name: 'heading', kind: 'text' }),
              field({ name: 'anchor', kind: 'slug', from: 'heading' }),
            ],
          }),
        ]}
        initial={{ card: { note: 'n' } }}
        emit={emit}
      />,
    )
    const set = screen.getByRole('group', { name: 'Card' })
    fireEvent.input(within(set).getByLabelText(/^Heading/), { target: { value: 'Hello World' } })
    expect(emit).toHaveBeenLastCalledWith('card', {
      note: 'n',
      heading: 'Hello World',
      anchor: 'hello-world',
    })
  })

  it('lets a registration replace a widget, and renders nothing for a kind with none', () => {
    registerWidget('richText', undefined)
    const { container, unmount } = render(
      <Form fields={[field({ name: 'story', kind: 'richText' })]} />,
    )
    expect(container.textContent).toBe('')
    unmount()
    registerWidget('richText', (p) => <p>custom {p.field.name}</p>)
    render(<Form fields={[field({ name: 'story', kind: 'richText' })]} />)
    expect(screen.getByText('custom story')).toBeTruthy()
    registerWidget('richText', RichTextField)
  })

  it('registers the rich-text widget, which shows a skeleton while the editor loads', () => {
    render(<Form fields={[field({ name: 'story', kind: 'richText' })]} />)
    expect(screen.getByText('Story')).toBeTruthy()
    expect(document.querySelector('.rt[aria-busy="true"]')).not.toBeNull()
  })
})

describe('slug', () => {
  const fields = [
    field({ name: 'title', kind: 'text' }),
    field({ name: 'slug', kind: 'slug', from: 'title' }),
  ]

  it('follows the title of a new entry', () => {
    const emit = vi.fn()
    render(<Form fields={fields} emit={emit} />)
    fireEvent.input(screen.getByLabelText(/^Title/), { target: { value: 'Đèn LED Phố Châu' } })
    expect(emit).toHaveBeenLastCalledWith('slug', 'den-led-pho-chau')
    expect((screen.getByLabelText(/^Slug/) as HTMLInputElement).value).toBe('den-led-pho-chau')
  })

  it('does not follow once the entry has a stored slug', () => {
    const emit = vi.fn()
    render(
      <Form
        fields={fields}
        initial={{ title: 'Old', slug: 'old' }}
        stored={{ title: 'Old', slug: 'old' }}
        emit={emit}
      />,
    )
    fireEvent.input(screen.getByLabelText(/^Title/), { target: { value: 'New title' } })
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenLastCalledWith('title', 'New title')
  })

  it('stops following after a manual edit; Regenerate rebuilds it from the source', () => {
    const emit = vi.fn()
    render(<Form fields={fields} emit={emit} />)
    fireEvent.input(screen.getByLabelText(/^Title/), { target: { value: 'One' } })
    const slug = screen.getByLabelText(/^Slug/)
    fireEvent.input(slug, { target: { value: 'mine' } })
    fireEvent.input(screen.getByLabelText(/^Title/), { target: { value: 'Two' } })
    expect((slug as HTMLInputElement).value).toBe('mine')
    fireEvent.click(screen.getByRole('button', { name: /Regenerate/ }))
    expect(emit).toHaveBeenLastCalledWith('slug', 'two')
  })

  it('sanitizes on blur, not on input', () => {
    render(<Form fields={fields} initial={{ slug: '' }} />)
    const slug = screen.getByLabelText(/^Slug/) as HTMLInputElement
    fireEvent.input(slug, { target: { value: 'Hello World ' } })
    expect(slug.value).toBe('Hello World ')
    fireEvent.blur(slug)
    expect(slug.value).toBe('hello-world')
  })

  it('waits for compositionend before the title emits and the slug follows', () => {
    const emit = vi.fn()
    render(<Form fields={fields} emit={emit} />)
    const title = screen.getByLabelText(/^Title/) as HTMLInputElement
    fireEvent.compositionStart(title)
    for (const text of ['Đ', 'Đè', 'Đèn']) {
      fireEvent.input(title, { target: { value: text }, isComposing: true })
    }
    expect(emit).not.toHaveBeenCalled()
    expect(title.value).toBe('Đèn')
    expect((screen.getByLabelText(/^Slug/) as HTMLInputElement).value).toBe('')
    fireEvent.compositionEnd(title)
    expect(emit).toHaveBeenCalledWith('title', 'Đèn')
    expect(emit).toHaveBeenLastCalledWith('slug', 'den')
    expect(title.value).toBe('Đèn')
  })

  it('names the composition handlers by the lowercase DOM property', () => {
    // Preact binds `onCompositionEnd` to a listener named "CompositionEnd" unless the element has
    // an `oncompositionend` property. Chrome has none, so only the lowercase prop name reaches a
    // browser's `compositionend` (happy-dom has the property, so this can't be seen by firing).
    let handlers: Record<string, unknown> = {}
    function Probe() {
      handlers = useComposing('', () => {}).handlers
      return null
    }
    render(<Probe />)
    expect(Object.keys(handlers).sort()).toEqual([
      'oncompositionend',
      'oncompositionstart',
      'oninput',
    ])
  })

  it('sanitizes a typed slug on compositionend', () => {
    render(<Form fields={fields} initial={{ slug: '' }} />)
    const slug = screen.getByLabelText(/^Slug/) as HTMLInputElement
    fireEvent.compositionStart(slug)
    fireEvent.input(slug, { target: { value: 'Đèn Đỏ' }, isComposing: true })
    expect(slug.value).toBe('Đèn Đỏ')
    fireEvent.compositionEnd(slug)
    expect(slug.value).toBe('den-do')
  })

  it('shows the item path prefix', () => {
    render(
      <FieldRenderer
        fields={fields}
        values={{}}
        errors={{}}
        locale="en"
        disabled={false}
        slugPrefix="/projects/"
        onChange={() => {}}
      />,
    )
    expect(screen.getByText('/projects/')).toBeTruthy()
  })
})

describe('text normalization', () => {
  it('emits NFC for pasted NFD text and counts it as 9', () => {
    const emit = vi.fn()
    const f = field({ name: 'title', kind: 'text', constraints: { maxLength: 60 } })
    render(<Form fields={[f]} emit={emit} />)
    fireEvent.input(screen.getByLabelText(/^Title/), {
      target: { value: 'Tu\u0309 be\u0302\u0301p go\u0302\u0303' },
    })
    const [, value] = emit.mock.lastCall as [string, string]
    expect(value).toBe('Tủ bếp gỗ'.normalize('NFC'))
    expect(value.normalize('NFC')).toBe(value)
    expect(screen.getByText('9 / 60')).toBeTruthy()
  })
})

describe('color', () => {
  const accent = field({
    name: 'accent',
    kind: 'color',
    default: '#1f4fd8',
    help: 'Use a hex color such as #C2410C.',
  })

  it('shows the default and emits nothing while untouched', () => {
    const emit = vi.fn()
    render(<Form fields={[accent]} emit={emit} />)
    expect(screen.getByText(/Not set/).textContent).toContain('#1f4fd8')
    const text = screen.getByLabelText(/^Accent/) as HTMLInputElement
    fireEvent.focus(text)
    fireEvent.blur(text)
    expect(emit).not.toHaveBeenCalled()
    expect((screen.getByLabelText('Pick accent') as HTMLInputElement).value).not.toBe('#000000')
  })

  it('lower-cases a typed value on blur', () => {
    const emit = vi.fn()
    render(<Form fields={[accent]} emit={emit} />)
    const text = screen.getByLabelText(/^Accent/) as HTMLInputElement
    fireEvent.input(text, { target: { value: '#C2410C' } })
    fireEvent.blur(text)
    expect(emit).toHaveBeenLastCalledWith('accent', '#c2410c')
    expect(text.value).toBe('#c2410c')
  })

  it('emits a lower-cased pick from the color input', () => {
    const emit = vi.fn()
    render(<Form fields={[accent]} emit={emit} />)
    fireEvent.input(screen.getByLabelText('Pick accent'), { target: { value: '#AABBCC' } })
    expect(emit).toHaveBeenLastCalledWith('accent', '#aabbcc')
  })

  it('shows the contrast of white text', () => {
    render(<Form fields={[accent]} initial={{ accent: '#c2410c' }} />)
    expect(screen.getByText('White text on this color: 5.2 : 1, readable')).toBeTruthy()
    expect(contrastWithWhite('#c2410c')).toBeCloseTo(5.18, 1)
    expect(contrastWithWhite('#ffff00')).toBeLessThan(1.5)
    cleanup()
    render(<Form fields={[accent]} initial={{ accent: '#ffff00' }} />)
    expect(screen.getByText(/hard to read/)).toBeTruthy()
  })

  it('reports red as a pattern error with the help text', () => {
    render(<Form fields={[accent]} />)
    const text = screen.getByLabelText(/^Accent/) as HTMLInputElement
    fireEvent.input(text, { target: { value: 'red' } })
    fireEvent.blur(text)
    expect(text.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText(/Use a hex color: # followed by 6 characters/).textContent).toContain(
      'Use a hex color such as #C2410C.',
    )
  })
})

describe('json', () => {
  it('shows an inline error for invalid JSON and does not emit', () => {
    const emit = vi.fn()
    render(<Form fields={[field({ name: 'meta', kind: 'json' })]} emit={emit} />)
    const area = screen.getByLabelText(/^Meta/)
    fireEvent.input(area, { target: { value: '{"a":' } })
    fireEvent.blur(area)
    expect(emit).not.toHaveBeenCalled()
    expect(area.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText('This is not valid JSON.')).toBeTruthy()
    fireEvent.input(area, { target: { value: '{"a":1}' } })
    fireEvent.blur(area)
    expect(emit).toHaveBeenLastCalledWith('meta', { a: 1 })
  })
})

describe('errors', () => {
  const fields = [
    field({ name: 'title', kind: 'text', constraints: { maxLength: 10 } }),
    field({ name: 'qty', kind: 'number', constraints: { min: 1, max: 5 } }),
    field({ name: 'code', kind: 'text', help: 'Letters only', constraints: {} }),
    field({ name: 'address', kind: 'group', fields: [field({ name: 'city', kind: 'text' })] }),
  ]
  const details: FieldError[] = [
    { path: 'data.title', code: 'max_length' },
    { path: 'locales.vi.title', code: 'required' },
    { path: 'data.qty', code: 'range' },
    { path: 'data.code', code: 'pattern' },
    { path: 'data.address.city', code: 'required' },
    { path: 'locales.en', code: 'unknown_locale' },
    { path: 'data.x', code: 'unknown_field' },
  ]

  it('maps locales.vi.title only in the vi scope', () => {
    const vi_ = errorsFromDetails(details, 'locales.vi', fields)
    expect(Object.keys(vi_)).toEqual(['title'])
    expect(vi_.title).toBe('This is required.')
    const data = errorsFromDetails(details, 'data', fields)
    expect(data.title).toBe('Use at most 10 characters.')
    expect(data.qty).toBe('Use a number from 1 to 5.')
    expect(data.code).toBe('Doesn’t match the expected format. Letters only')
    expect(data['address.city']).toBe('This is required.')
    expect(data.x).toBeTruthy()
  })

  it('has one message for every code', () => {
    const codes: FieldError['code'][] = [
      'required',
      'type',
      'enum',
      'pattern',
      'max_length',
      'range',
      'too_many',
      'too_large',
      'invalid_character',
      'unknown_field',
      'unknown_locale',
      'rejected',
    ]
    for (const code of codes) {
      const out = errorsFromDetails([{ path: 'data.title', code }], 'data', fields)
      expect(out.title).toBeTruthy()
      expect(out.title).not.toMatch(/^(error|field\.err)\./)
    }
  })

  it('maps slug_taken to the slug in details.locale, shared when null', () => {
    const owner = { locale: 'vi', entryId: 'e2' }
    expect(slugTakenErrors(owner, 'locales.vi', 'slug', 'Kitchen')).toEqual({
      slug: expect.stringContaining('Kitchen'),
    })
    expect(slugTakenErrors(owner, 'data', 'slug', 'Kitchen')).toEqual({})
    expect(
      Object.keys(slugTakenErrors({ locale: null, entryId: 'e2' }, 'data', 'slug', null)),
    ).toEqual(['slug'])
  })

  it('wires an error to aria-invalid and aria-describedby', () => {
    render(<Form fields={[fields[0] as AdminField]} errors={{ title: 'Nope' }} />)
    const input = screen.getByLabelText(/^Title/)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const id = input.getAttribute('aria-describedby') ?? ''
    expect(document.getElementById(id.split(' ').pop() as string)?.textContent).toBe('Nope')
  })
})

describe('relation picker', () => {
  const rel = field({ name: 'category', kind: 'relation', to: 'categories' })
  const many = field({ name: 'related', kind: 'relation', to: 'categories', many: true })
  let fetchMock: ReturnType<typeof vi.fn>

  function setup(target: Parameters<typeof collection>[1], perms: string[]) {
    signIn(perms, { collections: [collection('categories', target)] })
    fetchMock = vi.fn(async (url: string) => {
      const u = new URL(url, 'https://x.test')
      const ids = u.searchParams.get('ids')
      if (ids !== null) {
        return json(200, {
          items: ids
            .split(',')
            .map((id) => ({ id, locale: 'en', fields: { title: `Title ${id}` } })),
          total: null,
        })
      }
      return json(200, {
        items: [
          { id: 'k1', locale: 'en', fields: { title: 'Kitchens' } },
          { id: 'b1', locale: 'en', fields: { title: 'Bathrooms' } },
        ],
        total: null,
      })
    })
    vi.stubGlobal('fetch', fetchMock)
  }
  const urls = () => fetchMock.mock.calls.map((c) => new URL(c[0] as string, 'https://x.test'))

  it('debounces search 300 ms, sends q for a searchable target and reads drafts with edit rights', async () => {
    setup({ searchable: true }, ['categories.update'])
    // Only the test moves the clock: real time, however slow the runner, must not count.
    vi.useFakeTimers()
    const emit = vi.fn()
    render(<Form fields={[rel]} emit={emit} />)
    const box = screen.getByRole('combobox')
    fireEvent.focus(box)
    await vi.advanceTimersByTimeAsync(350)
    const first = urls().find((u) => u.pathname === '/api/v1/collections/categories')
    expect(first?.searchParams.get('version')).toBe('draft')
    expect(first?.searchParams.has('q')).toBe(false)
    fetchMock.mockClear()
    fireEvent.input(box, { target: { value: 'k' } })
    fireEvent.input(box, { target: { value: 'ki' } })
    await vi.advanceTimersByTimeAsync(299)
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(urls()[0]?.searchParams.get('q')).toBe('ki')
  })

  it('selects with the keyboard', async () => {
    setup({ searchable: true }, ['categories.update'])
    const emit = vi.fn()
    render(<Form fields={[rel]} emit={emit} />)
    const box = screen.getByRole('combobox')
    fireEvent.focus(box)
    await screen.findByRole('option', { name: 'Bathrooms' })
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    expect(box.getAttribute('aria-activedescendant')).toBe(
      screen.getByRole('option', { name: 'Bathrooms' }).id,
    )
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(emit).toHaveBeenLastCalledWith('category', 'b1')
    await screen.findByText('Bathrooms', { selector: '.list-edit__text' })
    expect(urls().some((u) => u.searchParams.has('ids'))).toBe(false)
  })

  it('sends no q for a non-searchable target and reads live without edit rights', async () => {
    setup({ searchable: false }, ['categories.read'])
    render(<Form fields={[rel]} />)
    const box = screen.getByRole('combobox')
    fireEvent.focus(box)
    await screen.findByRole('option', { name: 'Kitchens' })
    fireEvent.input(box, { target: { value: 'k' } })
    await new Promise((r) => setTimeout(r, 400))
    for (const u of urls()) {
      expect(u.searchParams.has('q')).toBe(false)
      expect(u.searchParams.get('version')).not.toBe('draft')
    }
  })

  it('loads the titles of selected ids in one ids request and orders a many-relation', async () => {
    setup({ searchable: true }, ['categories.update'])
    const emit = vi.fn()
    render(<Form fields={[many]} initial={{ related: ['a', 'b', 'c'] }} emit={emit} />)
    await screen.findByText('Title a')
    const idCalls = urls().filter((u) => u.searchParams.has('ids'))
    expect(idCalls).toHaveLength(1)
    expect(idCalls[0]?.searchParams.get('ids')).toBe('a,b,c')
    fireEvent.click(screen.getAllByRole('button', { name: /^Move down/ })[0] as HTMLElement)
    expect(emit).toHaveBeenLastCalledWith('related', ['b', 'a', 'c'])
    fireEvent.click(screen.getAllByRole('button', { name: /^Remove/ })[2] as HTMLElement)
    expect(emit).toHaveBeenLastCalledWith('related', ['b', 'a'])
  })

  it('clears a single relation to null', async () => {
    setup({ searchable: true }, ['categories.update'])
    const emit = vi.fn()
    render(<Form fields={[rel]} initial={{ category: 'k1' }} emit={emit} />)
    await screen.findByText('Title k1')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remove Title k1' }))
    })
    expect(emit).toHaveBeenLastCalledWith('category', null)
    await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy())
  })

  it('labels a selected single relation and names its remove button with the title', async () => {
    setup({ searchable: true }, ['categories.update'])
    render(<Form fields={[rel]} initial={{ category: 'k1' }} errors={{ category: 'Nope' }} />)
    await screen.findByText('Title k1')
    const label = document.querySelector('label.label') as HTMLLabelElement
    const target = document.getElementById(label.htmlFor)
    expect(target).toBeTruthy()
    expect(target?.getAttribute('aria-describedby')).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Category' })).toBe(target)
    expect(screen.getByRole('button', { name: /Remove Title k1/ })).toBeTruthy()
  })

  it('reaches Load more with the keyboard and loads the next page on Enter', async () => {
    signIn(['categories.read'], { collections: [collection('categories', { searchable: false })] })
    const page = (from: number, n: number) => ({
      items: Array.from({ length: n }, (_, i) => ({
        id: `i${from + i}`,
        locale: 'en',
        fields: { title: `Item ${from + i}` },
      })),
      total: null,
    })
    fetchMock = vi.fn(async (url: string) => {
      const u = new URL(url, 'https://x.test')
      return json(200, u.searchParams.get('offset') === '20' ? page(20, 3) : page(0, 20))
    })
    vi.stubGlobal('fetch', fetchMock)
    const emit = vi.fn()
    render(<Form fields={[rel]} emit={emit} />)
    const box = screen.getByRole('combobox')
    fireEvent.focus(box)
    await screen.findByRole('option', { name: 'Item 19' })
    for (let i = 0; i < 25; i++) fireEvent.keyDown(box, { key: 'ArrowDown' })
    const more = screen.getByRole('option', { name: 'Load more' })
    expect(box.getAttribute('aria-activedescendant')).toBe(more.id)
    fireEvent.keyDown(box, { key: 'Enter' })
    await screen.findByRole('option', { name: 'Item 22' })
    expect(urls().some((u) => u.searchParams.get('offset') === '20')).toBe(true)
    expect(emit).not.toHaveBeenCalled()
  })
})
