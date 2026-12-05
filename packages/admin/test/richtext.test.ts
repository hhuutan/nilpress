import type { AdminField, RichTextDoc } from '@nilpress/core/shared'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { h } from 'preact'
import { wrapIn } from 'prosemirror-commands'
import { DOMSerializer } from 'prosemirror-model'
import { NodeSelection, Selection, TextSelection } from 'prosemirror-state'
import type { EditorView } from 'prosemirror-view'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RichTextField } from '../src/fields/RichTextField'
import type { WidgetContext } from '../src/fields/registry'
import { setLocale } from '../src/lib/i18n'
import { type MediaItem, sharedMediaIndex } from '../src/media/mediaIndex'
import { fromProseMirror, toProseMirror } from '../src/richtext/convert'
import { RichTextEditor } from '../src/richtext/Editor'
import { schema } from '../src/richtext/schema'
import { json, signIn } from './fixtures'

// ---- Builders (the same shapes as core's rich-text tests) ---------------------------------

const wrap = (...content: unknown[]) => ({ type: 'doc', content }) as RichTextDoc
const p = (...content: unknown[]) => ({ type: 'paragraph', content })
const t = (text: string) => ({ type: 'text', text })
const roundTrip = (doc: RichTextDoc) => fromProseMirror(toProseMirror(doc))

/** The first sample of core's `richtext.test.ts`. */
const coreDoc = wrap(
  { type: 'heading', level: 2, content: [t('A & B')] },
  p(
    { type: 'text', text: 'go', marks: ['bold'], href: 'https://x.test/?a=1&b=2' },
    { type: 'text', text: 'bad', href: 'javascript:alert(1)' },
    { type: 'break' },
    t('<script>'),
  ),
  { type: 'list', ordered: false, items: [[p(t('i'))]] },
  { type: 'image', mediaId: 'abc123def456', alt: 'x"y' },
)

describe('toProseMirror / fromProseMirror', () => {
  it('round-trips the canonical samples of core’s rich-text tests identically', () => {
    const nest = (n: number): unknown =>
      n === 0 ? p(t('x')) : { type: 'blockquote', content: [nest(n - 1)] }
    const samples = [
      wrap(),
      wrap(
        p({ type: 'text', text: 'x', marks: ['bold', 'italic', 'code'] }),
        { type: 'blockquote', content: [p(t('q'))] },
        { type: 'list', ordered: true, items: [[p(t('1'))], [p(t('2'))]] },
        { type: 'hr' },
        { type: 'image', mediaId: 'abc123def456' },
      ),
      ...['mailto:a@b.test', 'tel:+1', '/x', '/about?a=1', 'https://x.test/', '/a"b\'c'].map(
        (href) => wrap(p({ type: 'text', text: 'a', href })),
      ),
      wrap({ type: 'heading', level: 3, content: [] }),
      wrap({ type: 'heading', level: 4, content: [t('h'), { type: 'break' }, t('i')] }),
      wrap({ type: 'image', mediaId: 'abc123def456', alt: 'ok' }),
      wrap({ type: 'image', mediaId: 'abc123def456', alt: '' }),
      wrap(nest(6)),
      wrap(p(t('a'.repeat(1000)))),
    ]
    for (const doc of samples) expect(roundTrip(doc)).toEqual(doc)
  })

  it('round-trips core’s first sample, dropping only the unsafe href', () => {
    const expected = structuredClone(coreDoc) as { content: { content?: unknown[] }[] }
    ;(expected.content[1]?.content as unknown[])[1] = t('bad')
    expect(roundTrip(coreDoc)).toEqual(expected)
  })

  it('round-trips a nested-list doc and a doc with marks on links', () => {
    const nested = wrap({
      type: 'list',
      ordered: false,
      items: [
        [
          p(t('a')),
          {
            type: 'list',
            ordered: true,
            items: [
              [p(t('b'))],
              [p(t('c')), { type: 'blockquote', content: [p(t('q')), { type: 'hr' }] }],
            ],
          },
        ],
        [p(t('d')), { type: 'image', mediaId: 'abc123def456', alt: 'd' }],
      ],
    })
    const links = wrap(
      p(
        { type: 'text', text: 'go', marks: ['bold', 'italic'], href: 'https://x.test/' },
        { type: 'text', text: ' and ', href: 'https://x.test/' },
        { type: 'text', text: 'code', marks: ['code'], href: '/about' },
        t(' plain '),
        { type: 'text', text: 'next', href: '/other' },
        { type: 'text', text: 'door', href: '/different' },
      ),
    )
    expect(roundTrip(nested)).toEqual(nested)
    expect(roundTrip(links)).toEqual(links)
  })

  it('canonicalizes a non-canonical doc without losing text', () => {
    const doc = wrap(
      p(
        t(''),
        { type: 'text', text: 'ab', marks: ['bold'] },
        { type: 'text', text: 'cd', marks: ['bold'] },
        { type: 'text', text: 'e', marks: [] },
        { type: 'text', text: 'f', marks: ['code', 'bold'] },
      ),
      { type: 'list', ordered: false, items: [[], [p(t('x'))]] },
      { type: 'blockquote', content: [] },
    )
    expect(roundTrip(doc)).toEqual(
      wrap(
        p({ type: 'text', text: 'abcd', marks: ['bold'] }, t('e'), {
          type: 'text',
          text: 'f',
          marks: ['bold', 'code'],
        }),
        { type: 'list', ordered: false, items: [[p()], [p(t('x'))]] },
        { type: 'blockquote', content: [p()] },
      ),
    )
    // A doc that only holds an empty paragraph is the empty doc.
    expect(roundTrip(wrap(p()))).toEqual(wrap())
  })
})

// ---- The editor ---------------------------------------------------------------------------

const ctx: WidgetContext = {
  values: {},
  stored: {},
  slugPrefix: undefined,
  markManual: () => {},
  regenerate: () => {},
}

function field(over: Partial<AdminField> = {}): AdminField {
  return {
    name: 'story',
    kind: 'richText',
    label: 'Story',
    help: null,
    required: false,
    localized: true,
    constraints: {},
    ...over,
  }
}

/** Mounts the editor on `doc` and returns its view and the change spy. */
function mount(doc: RichTextDoc | undefined) {
  const onChange = vi.fn()
  const viewRef: { current: EditorView | null } = { current: null }
  render(
    h(RichTextEditor, {
      field: field(),
      value: doc === undefined ? undefined : { doc },
      onChange,
      error: null,
      disabled: false,
      locale: 'en',
      ctx,
      viewRef,
    }),
  )
  const view = viewRef.current
  if (view === null) throw new Error('no editor view')
  return { view, onChange }
}

/** The doc after pasting `html` into an empty editor. */
function paste(html: string): RichTextDoc {
  const { view } = mount(undefined)
  act(() => {
    view.pasteHTML(html)
  })
  return fromProseMirror(view.state.doc)
}

const PHOTO: MediaItem = {
  id: 'abc123def456',
  kind: 'image',
  mime: 'image/webp',
  filename: 'kitchen.webp',
  size: 214_000,
  width: 1920,
  height: 1280,
  alt: { en: 'Oak cabinets', vi: '' },
  createdAt: '2026-11-12T10:00:00Z',
  updatedAt: '2026-11-12T10:00:00Z',
  url: '/media/abc123def456/w1920.webp',
  variants: [
    { width: 480, height: 320, url: '/media/abc123def456/w480.webp', size: 20_000 },
    { width: 960, height: 640, url: '/media/abc123def456/w960.webp', size: 90_000 },
  ],
}

beforeEach(async () => {
  await setLocale('en')
  signIn(['media.read'])
  // The media API: one photo.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => json(200, { items: [PHOTO], next: null })),
  )
})
afterEach(() => {
  cleanup()
  sharedMediaIndex.reset()
  vi.unstubAllGlobals()
})

describe('dirty state', () => {
  it('does not emit for a loaded doc nor for a selection change; emits a doc on typing', () => {
    const { view, onChange } = mount(coreDoc)
    act(() => {
      view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)))
    })
    expect(onChange).not.toHaveBeenCalled()
    act(() => view.dispatch(view.state.tr.insertText('Z', 1)))
    expect(onChange).toHaveBeenCalledTimes(1)
    const emitted = onChange.mock.calls[0]?.[0] as { doc: RichTextDoc }
    expect(emitted.doc.content[0]).toEqual({ type: 'heading', level: 2, content: [t('ZA & B')] })
  })
})

describe('links', () => {
  it('keeps the text of a stored javascript: or data: href but renders no link', () => {
    const { view } = mount(
      wrap(
        p({ type: 'text', text: 'bad', href: 'javascript:alert(1)' }),
        p({ type: 'text', text: 'data', href: 'data:text/html,x' }),
      ),
    )
    expect(view.dom.textContent).toContain('bad')
    expect(view.dom.textContent).toContain('data')
    expect(view.dom.querySelector('a')).toBeNull()
  })

  it('drops a pasted javascript: link and keeps its text', () => {
    const doc = paste('<p>see <a href="javascript:alert(1)">here</a></p>')
    expect(doc).toEqual(wrap(p(t('see here'))))
  })

  it('never renders an unsafe href and adds rel to every link', () => {
    const serializer = DOMSerializer.fromSchema(schema)
    const render = (href: string) => {
      const mark = schema.marks.link.create({ href })
      const node = schema.text('x', [mark])
      const frag = serializer.serializeFragment(schema.nodes.paragraph.create(null, node).content)
      const div = document.createElement('div')
      div.append(frag)
      return div.querySelector('a') as HTMLAnchorElement
    }
    const bad = render('javascript:alert(1)')
    expect(bad.hasAttribute('href')).toBe(false)
    expect(bad.getAttribute('rel')).toBe('noopener noreferrer')
    const good = render('https://x.test/')
    expect(good.getAttribute('href')).toBe('https://x.test/')
    expect(good.getAttribute('rel')).toBe('noopener noreferrer')
  })
})

/** Types `text` at the caret the way the browser's input does (input rules run). */
function type(view: EditorView, text: string) {
  act(() => {
    for (const ch of text) {
      const { from, to } = view.state.selection
      const handled = view.someProp('handleTextInput', (f) =>
        f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)),
      )
      if (handled !== true) view.dispatch(view.state.tr.insertText(ch, from, to))
    }
  })
}

describe('toolbar, shortcuts and input rules', () => {
  it('turns ## , - , 1. and > into a heading, lists and a quote', () => {
    for (const [typed, expected] of [
      ['## A', { type: 'heading', level: 2, content: [t('A')] }],
      ['#### A', { type: 'heading', level: 4, content: [t('A')] }],
      ['- A', { type: 'list', ordered: false, items: [[p(t('A'))]] }],
      ['1. A', { type: 'list', ordered: true, items: [[p(t('A'))]] }],
      ['> A', { type: 'blockquote', content: [p(t('A'))] }],
    ] as const) {
      const { view } = mount(undefined)
      type(view, typed)
      expect(fromProseMirror(view.state.doc)).toEqual(wrap(expected))
      cleanup()
    }
  })

  it('bolds with Mod-b and the toolbar button reflects it', () => {
    const { view } = mount(wrap(p(t('word'))))
    act(() => {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 5)))
    })
    fireEvent.keyDown(view.dom, { key: 'b', ctrlKey: true })
    expect(fromProseMirror(view.state.doc)).toEqual(
      wrap(p({ type: 'text', text: 'word', marks: ['bold'] })),
    )
    const bold = screen.getByRole('button', { name: /^Bold/ })
    expect(bold.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: /^Undo/ }))
    expect(fromProseMirror(view.state.doc)).toEqual(wrap(p(t('word'))))
  })

  it('refuses an unsafe address in the link dialog and links a safe one', () => {
    const { view, onChange } = mount(wrap(p(t('pine floorboards'))))
    act(() => {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 17)))
    })
    fireEvent.click(screen.getByRole('button', { name: /^Link/ }))
    const dialog = screen.getByRole('dialog', { name: 'Add link' })
    expect((screen.getByLabelText('Text') as HTMLInputElement).value).toBe('pine floorboards')
    const address = screen.getByLabelText('Address')
    fireEvent.input(address, { target: { value: 'javascript:alert(1)' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add link' }))
    expect(
      screen.getByText(
        'This kind of address isn’t allowed. Use a page on this site (/…), https://, mailto: or tel:.',
      ),
    ).toBeTruthy()
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.input(address, { target: { value: '/projects/heritage' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add link' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(fromProseMirror(view.state.doc)).toEqual(
      wrap(p({ type: 'text', text: 'pine floorboards', href: '/projects/heritage' })),
    )
    expect(view.dom.querySelector('a')?.getAttribute('rel')).toBe('noopener noreferrer')
  })

  it('offers no link for a selected image: the button is disabled and Mod-k does nothing', () => {
    const doc = wrap(p(t('a')), { type: 'image', mediaId: 'abc123def456', alt: 'x' })
    const { view, onChange } = mount(doc)
    act(() => {
      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 3)))
    })
    const link = screen.getByRole('button', { name: /^Link/ }) as HTMLButtonElement
    expect(link.disabled).toBe(true)
    fireEvent.keyDown(view.dom, { key: 'k', ctrlKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
    expect(fromProseMirror(view.state.doc)).toEqual(doc)
  })

  /** Selects `from..to`, opens the link dialog and adds `href`; the dialog offers no text. */
  function linkSelection(view: EditorView, from: number, to: number, href: string) {
    act(() => {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)))
    })
    fireEvent.click(screen.getByRole('button', { name: /^Link/ }))
    const dialog = screen.getByRole('dialog', { name: 'Add link' })
    expect(within(dialog).queryByLabelText('Text')).toBeNull()
    fireEvent.input(within(dialog).getByLabelText('Address'), { target: { value: href } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add link' }))
  }

  it('links a two-paragraph selection without merging the paragraphs', () => {
    const { view } = mount(wrap(p(t('one')), p(t('two'))))
    linkSelection(view, 1, 9, '/about')
    expect(fromProseMirror(view.state.doc)).toEqual(
      wrap(
        p({ type: 'text', text: 'one', href: '/about' }),
        p({ type: 'text', text: 'two', href: '/about' }),
      ),
    )
  })

  it('keeps a line break inside a linked range', () => {
    const { view } = mount(wrap(p(t('a'), { type: 'break' }, t('b'))))
    linkSelection(view, 1, 4, '/about')
    expect(fromProseMirror(view.state.doc)).toEqual(
      wrap(
        p(
          { type: 'text', text: 'a', href: '/about' },
          { type: 'break' },
          { type: 'text', text: 'b', href: '/about' },
        ),
      ),
    )
  })

  it('inserts an image from the media picker with its alt text', async () => {
    const { view, onChange } = mount(wrap(p(t('a'))))
    fireEvent.click(screen.getByRole('button', { name: 'Insert image' }))
    const radios = await screen.findAllByRole('radio')
    fireEvent.click(radios[0] as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: 'Choose' }))
    expect(fromProseMirror(view.state.doc).content).toContainEqual({
      type: 'image',
      mediaId: 'abc123def456',
      alt: 'Oak cabinets',
    })
    expect(onChange).toHaveBeenCalled()
    await waitFor(() => expect(view.dom.querySelector('img.rt-img__pic')).not.toBeNull())
    expect(view.dom.querySelector('figcaption')?.textContent).toContain('Oak cabinets')
  })
})

describe('paste', () => {
  it('maps headings, keeps bold, unwraps unknown elements and drops scripts', () => {
    expect(
      paste('<h1>A</h1><p><b>x</b><span style="color:red">y</span><script>z</script></p>'),
    ).toEqual(
      wrap(
        { type: 'heading', level: 2, content: [t('A')] },
        p({ type: 'text', text: 'x', marks: ['bold'] }, t('y')),
      ),
    )
    expect(paste('<h5>five</h5><h6>six</h6>')).toEqual(
      wrap(
        { type: 'heading', level: 4, content: [t('five')] },
        { type: 'heading', level: 4, content: [t('six')] },
      ),
    )
  })

  it('drops outside images', () => {
    expect(paste('<p>a</p><img src="https://elsewhere.test/x.png" alt="x"><p>b</p>')).toEqual(
      wrap(p(t('a')), p(t('b'))),
    )
  })

  it('adds no bold for the Google Docs wrapper', () => {
    const html =
      '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1a2b3c">' +
      '<p dir="ltr" style="line-height:1.38;margin-top:0pt;margin-bottom:0pt;">' +
      '<span style="font-size:11pt;font-family:Arial,sans-serif;color:#000000;font-weight:400;font-style:normal;">Opening hours</span>' +
      '</p></b>'
    expect(paste(html)).toEqual(wrap(p(t('Opening hours'))))
  })

  it('turns a Word list into a bullet list', () => {
    const item = (cls: string, text: string) =>
      `<p class=${cls} style='text-indent:-.25in;mso-list:l0 level1 lfo1'><![if !supportLists]>` +
      `<span style='font-family:Symbol'><span style='mso-list:Ignore'>·<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; </span></span></span>` +
      `<![endif]>${text}<o:p></o:p></p>`
    const html =
      '<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><style>p.MsoNormal{margin:0}</style></head>' +
      '<body lang=EN-US><!--StartFragment-->' +
      '<p class=MsoNormal>Before<o:p></o:p></p>' +
      item('MsoListParagraphCxSpFirst', 'Oak cabinetry') +
      item('MsoListParagraphCxSpMiddle', 'Terrazzo worktop') +
      item('MsoListParagraphCxSpLast', 'Skylight') +
      '<!--EndFragment--></body></html>'
    expect(paste(html)).toEqual(
      wrap(p(t('Before')), {
        type: 'list',
        ordered: false,
        items: [[p(t('Oak cabinetry'))], [p(t('Terrazzo worktop'))], [p(t('Skylight'))]],
      }),
    )
  })
})

describe('limits', () => {
  it('caps list and quote nesting at core’s depth', () => {
    const nest = (n: number): unknown =>
      n === 0 ? p(t('x')) : { type: 'blockquote', content: [nest(n - 1)] }
    const { view, onChange } = mount(wrap(nest(6)))
    // The caret is in the innermost paragraph: one more quote would exceed core's depth.
    act(() => {
      view.focus()
      wrapIn(schema.nodes.blockquote)(view.state, view.dispatch)
    })
    expect(onChange).not.toHaveBeenCalled()
    expect(fromProseMirror(view.state.doc)).toEqual(wrap(nest(6)))
  })

  it('shows a message when the doc is over core’s text limit', () => {
    const { view } = mount(wrap(p(t('a'.repeat(200000)))))
    expect(screen.queryByText(/Shorten it/)).toBeNull()
    act(() => view.dispatch(view.state.tr.insertText('b', 1)))
    expect(screen.getByText(/200,001 characters\. Shorten it to 200,000 or fewer\./)).toBeTruthy()
  })
})

describe('RichTextField', () => {
  it('shows a skeleton while the editor chunk loads, then the editor', async () => {
    const onChange = vi.fn()
    render(
      h(RichTextField, {
        field: field(),
        value: { doc: wrap(p(t('Hello'))) },
        onChange,
        error: null,
        disabled: false,
        locale: 'en',
        ctx,
      }),
    )
    expect(document.querySelector('.rt[aria-busy="true"]')).not.toBeNull()
    await waitFor(() => expect(document.querySelector('.ProseMirror')).not.toBeNull())
    expect(screen.getByRole('toolbar', { name: 'Formatting' })).toBeTruthy()
    expect(screen.getByText('Hello')).toBeTruthy()
    expect(onChange).not.toHaveBeenCalled()
  })
})
